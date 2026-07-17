import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Test de INTEGRACIÓN REAL (Postgres en proceso vía pglite) para la función plpgsql
// accept_consent_and_open_relay. A diferencia del resto de la suite de db (que fakea
// el cliente supabase), esto ejecuta el SQL/plpgsql REAL: es la red que faltaba y que
// dejó pasar el bug #2 (el relay nunca se abría). Ver migración 0016.
//
// Reproduce el esquema mínimo que toca la función (consent_sessions + relay_sessions,
// con las columnas, NOT NULL, UNIQUE y CHECK relevantes de 0008) y aplica la función
// tal cual vive en la migración 0016, sin drift.

const migration0016Sql = readFileSync(
  fileURLToPath(
    new URL(
      "../../../migrations/0016_fix_accept_consent_relay_found.sql",
      import.meta.url,
    ),
  ),
  "utf8",
);

// La versión ROTA de 0008 (SQL dinámico): tras `EXECUTE ... INTO` sobre un
// UPDATE...RETURNING dinámico, FOUND queda en false aunque la fila se actualice, así
// que `if not found then return 'no_op'` cortaba antes del insert del relay. Se embebe
// SOLO para probar que este test discrimina el bug (el relay no se abre con ella).
const BROKEN_0008_FN = `
create or replace function public.accept_consent_and_open_relay(p_consent_id uuid, p_party text)
returns text language plpgsql security definer set search_path = '' as $$
declare v_col_accepted text; v_col_other text; v_state text; v_searcher_ch uuid; v_registrant_ch uuid;
begin
  if p_party not in ('searcher','registrant') then
    raise exception 'p_party invalido';
  end if;
  v_col_accepted := case p_party when 'searcher' then 'searcher_accepted' else 'registrant_accepted' end;
  v_col_other := case p_party when 'searcher' then 'registrant_accepted' else 'searcher_accepted' end;
  execute format(
    'update public.consent_sessions set %I = true,
       state = case when %I = true then ''both_accepted'' else state end
     where id = $1 and state = ''pending'' and expires_at > now()
     returning state, searcher_channel_id, registrant_channel_id',
    v_col_accepted, v_col_other
  ) using p_consent_id into v_state, v_searcher_ch, v_registrant_ch;
  if not found then return 'no_op'; end if;
  if v_state = 'both_accepted' then
    insert into public.relay_sessions (consent_session_id, party_a_channel_id, party_b_channel_id, state)
    values (p_consent_id, v_searcher_ch, v_registrant_ch, 'active')
    on conflict (consent_session_id) do nothing;
    return 'both_accepted';
  end if;
  return 'accepted_one';
end $$;`;

const SCHEMA_SQL = `
create table consent_sessions (
  id uuid primary key default gen_random_uuid(),
  searcher_channel_id uuid,
  registrant_channel_id uuid,
  searcher_accepted boolean not null default false,
  registrant_accepted boolean not null default false,
  state text not null default 'pending'
    check (state in ('pending','both_accepted','declined','expired','failed_verification')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create table relay_sessions (
  id uuid primary key default gen_random_uuid(),
  consent_session_id uuid not null unique,
  party_a_channel_id uuid not null,
  party_b_channel_id uuid not null,
  state text not null default 'active' check (state in ('active','closed','contact_revealed')),
  created_at timestamptz not null default now(),
  constraint relay_sessions_different_parties_check
    check (party_a_channel_id <> party_b_channel_id)
);`;

const SEARCHER_CH = "22222222-2222-4222-8222-222222222222";
const REGISTRANT_CH = "33333333-3333-4333-8333-333333333333";

async function makeDb(functionSql: string): Promise<PGlite> {
  const db = await PGlite.create();
  await db.exec(SCHEMA_SQL);
  await db.exec(functionSql);
  return db;
}

/** Inserta una consent_session pendiente y devuelve su id. */
async function insertPending(
  db: PGlite,
  opts: { expired?: boolean } = {},
): Promise<string> {
  const expiresExpr = opts.expired
    ? "now() - interval '1 hour'"
    : "now() + interval '3 days'";
  const res = await db.query<{ id: string }>(
    `insert into consent_sessions (searcher_channel_id, registrant_channel_id, expires_at)
     values ($1, $2, ${expiresExpr}) returning id`,
    [SEARCHER_CH, REGISTRANT_CH],
  );
  return res.rows[0]!.id;
}

async function accept(
  db: PGlite,
  consentId: string,
  party: "searcher" | "registrant",
): Promise<string> {
  const res = await db.query<{ r: string }>(
    "select public.accept_consent_and_open_relay($1, $2) as r",
    [consentId, party],
  );
  return res.rows[0]!.r;
}

async function relayCount(db: PGlite): Promise<number> {
  const res = await db.query<{ n: number }>(
    "select count(*)::int as n from relay_sessions",
  );
  return res.rows[0]!.n;
}

describe("accept_consent_and_open_relay (migración 0016, Postgres real)", () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await makeDb(migration0016Sql);
  });

  afterEach(async () => {
    await db.close();
  });

  it("pre-accept del searcher devuelve 'accepted_one' y NO abre relay", async () => {
    const id = await insertPending(db);

    expect(await accept(db, id, "searcher")).toBe("accepted_one");

    const row = await db.query<{ state: string; searcher_accepted: boolean }>(
      "select state, searcher_accepted from consent_sessions where id = $1",
      [id],
    );
    expect(row.rows[0]!.state).toBe("pending");
    expect(row.rows[0]!.searcher_accepted).toBe(true);
    expect(await relayCount(db)).toBe(0);
  });

  it("accept del registrante tras el searcher devuelve 'both_accepted' y ABRE el relay con los canales correctos", async () => {
    const id = await insertPending(db);
    await accept(db, id, "searcher");

    expect(await accept(db, id, "registrant")).toBe("both_accepted");

    const session = await db.query<{ state: string }>(
      "select state from consent_sessions where id = $1",
      [id],
    );
    expect(session.rows[0]!.state).toBe("both_accepted");

    const relay = await db.query<{
      consent_session_id: string;
      party_a_channel_id: string;
      party_b_channel_id: string;
      state: string;
    }>("select consent_session_id, party_a_channel_id, party_b_channel_id, state from relay_sessions");
    expect(relay.rows).toHaveLength(1);
    expect(relay.rows[0]).toMatchObject({
      consent_session_id: id,
      party_a_channel_id: SEARCHER_CH,
      party_b_channel_id: REGISTRANT_CH,
      state: "active",
    });
  });

  it("segundo accept del registrante (ya both_accepted) es idempotente: 'no_op' y sigue habiendo un solo relay", async () => {
    const id = await insertPending(db);
    await accept(db, id, "searcher");
    await accept(db, id, "registrant");

    expect(await accept(db, id, "registrant")).toBe("no_op");
    expect(await relayCount(db)).toBe(1);
  });

  it("accept sobre sesión EXPIRADA devuelve 'no_op' y no abre relay", async () => {
    const id = await insertPending(db, { expired: true });

    expect(await accept(db, id, "searcher")).toBe("no_op");
    expect(await relayCount(db)).toBe(0);
  });

  it("party inválida lanza excepción", async () => {
    const id = await insertPending(db);
    await expect(accept(db, id, "owner" as "searcher")).rejects.toThrow();
  });

  it("regresión: la versión vieja (SQL dinámico de 0008) NO abría el relay — este test lo detecta", async () => {
    const broken = await makeDb(BROKEN_0008_FN);
    const id = await insertPending(broken);
    await accept(broken, id, "searcher");
    await accept(broken, id, "registrant");

    // Bug #2 reproducido: el estado llega a both_accepted pero el relay nunca se crea.
    const session = await broken.query<{ state: string }>(
      "select state from consent_sessions where id = $1",
      [id],
    );
    expect(session.rows[0]!.state).toBe("both_accepted");
    expect(await relayCount(broken)).toBe(0);
    await broken.close();
  });
});
