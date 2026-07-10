import { describe, expect, it } from "vitest";
import type { DbClient } from "../src/client.js";
import { createConsentRepo } from "../src/repos/consent.js";

// Tests de createConsentRepo con un fake DbClient que CAPTURA los filtros de la
// consulta (para verificar el contrato del by-channel accept loop, Model B). Datos
// SINTETICOS sin PII.

const REGISTRANT_CHAN = "e0000000-0000-4000-8000-000000000001";
const SEARCHER_CHAN = "e0000000-0000-4000-8000-00000000000a";
const CONSENT_ID = "d0000000-0000-4000-8000-000000000001";

interface EqCall {
  column: string;
  value: unknown;
}

/**
 * Fake DbClient que registra cada .eq() y devuelve `row` en .maybeSingle(). Soporta
 * la cadena select().eq()...eq().order().limit().maybeSingle() de las lecturas.
 */
function makeCapturingClient(row: unknown, eqCalls: EqCall[]): DbClient {
  const builder = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      eqCalls.push({ column, value });
      return builder;
    },
    order: () => builder,
    limit: () => builder,
    maybeSingle: () => Promise.resolve({ data: row, error: null }),
  };
  return { from: () => builder } as unknown as DbClient;
}

interface OrderCall {
  column: string;
  ascending: boolean | undefined;
}

/**
 * Fake DbClient para lecturas que devuelven una LISTA (sin .maybeSingle()): la cadena
 * select().eq()...eq().order() se AWAITA directamente (el builder es thenable) y resuelve
 * { data: rows, error }. Captura los .eq() y el .order() (columna + direccion) para
 * verificar los filtros y el orden asc.
 */
function makeListClient(
  rows: unknown[],
  eqCalls: EqCall[],
  orderCalls: OrderCall[] = [],
): DbClient {
  const builder = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      eqCalls.push({ column, value });
      return builder;
    },
    order: (column: string, opts?: { ascending?: boolean }) => {
      orderCalls.push({ column, ascending: opts?.ascending });
      return builder;
    },
    then: (resolve: (v: { data: unknown[]; error: null }) => unknown) =>
      resolve({ data: rows, error: null }),
  };
  return { from: () => builder } as unknown as DbClient;
}

describe("ConsentRepo.findPendingByRegistrantChannel (Model B owner-accept loop)", () => {
  it("filtra por registrant_channel_id + state='pending' + registrant_accepted=false y devuelve el consentId", async () => {
    const eqCalls: EqCall[] = [];
    const repo = createConsentRepo(makeCapturingClient({ id: CONSENT_ID }, eqCalls));

    const result = await repo.findPendingByRegistrantChannel(REGISTRANT_CHAN);

    expect(result).toEqual({ consentId: CONSENT_ID });

    // El canal que llama debe ser el REGISTRANTE de la sesion.
    const chanEq = eqCalls.find((c) => c.column === "registrant_channel_id");
    expect(chanEq?.value).toBe(REGISTRANT_CHAN);
    // Solo sesiones AUN pendientes (no terminales).
    const stateEq = eqCalls.find((c) => c.column === "state");
    expect(stateEq?.value).toBe("pending");
    // Y donde el registrante AUN no acepto (evita re-procesar un si ya emitido).
    const acceptedEq = eqCalls.find((c) => c.column === "registrant_accepted");
    expect(acceptedEq?.value).toBe(false);
  });

  it("devuelve null cuando no hay una sesion pendiente para ese canal registrante", async () => {
    const repo = createConsentRepo(makeCapturingClient(null, []));
    const result = await repo.findPendingByRegistrantChannel(REGISTRANT_CHAN);
    expect(result).toBeNull();
  });
});

describe("ConsentRepo.findAllPendingByRegistrantChannel (LOW-2: owner elige cuál)", () => {
  const ID_A = "d0000000-0000-4000-8000-00000000000a";
  const ID_B = "d0000000-0000-4000-8000-00000000000b";
  const CREATED_A = "2026-07-10T10:00:00.000Z";
  const CREATED_B = "2026-07-10T11:00:00.000Z";

  it("devuelve TODAS las pendientes del dueño (consentId + createdAt), no solo la más nueva", async () => {
    const eqCalls: EqCall[] = [];
    const orderCalls: OrderCall[] = [];
    const repo = createConsentRepo(
      makeListClient(
        [
          { id: ID_A, created_at: CREATED_A },
          { id: ID_B, created_at: CREATED_B },
        ],
        eqCalls,
        orderCalls,
      ),
    );

    const result = await repo.findAllPendingByRegistrantChannel(REGISTRANT_CHAN);

    // Espeja findPendingByRegistrantChannel pero SIN colapsar a una: devuelve la lista.
    expect(result).toEqual([
      { consentId: ID_A, createdAt: CREATED_A },
      { consentId: ID_B, createdAt: CREATED_B },
    ]);

    // Mismos filtros: canal registrante + pending + registrant_accepted=false.
    expect(eqCalls.find((c) => c.column === "registrant_channel_id")?.value).toBe(
      REGISTRANT_CHAN,
    );
    expect(eqCalls.find((c) => c.column === "state")?.value).toBe("pending");
    expect(eqCalls.find((c) => c.column === "registrant_accepted")?.value).toBe(false);
    // Orden ASC (más antigua primero) para un label estable "Solicitud 1, 2, ...".
    const order = orderCalls.find((c) => c.column === "created_at");
    expect(order?.ascending).toBe(true);
  });

  it("con una sola pendiente devuelve una lista de un elemento", async () => {
    const repo = createConsentRepo(
      makeListClient([{ id: ID_A, created_at: CREATED_A }], []),
    );
    const result = await repo.findAllPendingByRegistrantChannel(REGISTRANT_CHAN);
    expect(result).toEqual([{ consentId: ID_A, createdAt: CREATED_A }]);
  });

  it("devuelve lista vacía cuando el dueño no tiene ninguna pendiente", async () => {
    const repo = createConsentRepo(makeListClient([], []));
    const result = await repo.findAllPendingByRegistrantChannel(REGISTRANT_CHAN);
    expect(result).toEqual([]);
  });
});

describe("ConsentRepo.findPendingBetween (anti-spam de connectFoundPet)", () => {
  it("filtra por searcher_channel_id + registrant_channel_id + state='pending' y devuelve el consentId", async () => {
    const eqCalls: EqCall[] = [];
    const repo = createConsentRepo(makeCapturingClient({ id: CONSENT_ID }, eqCalls));

    const result = await repo.findPendingBetween(SEARCHER_CHAN, REGISTRANT_CHAN);

    expect(result).toEqual({ consentId: CONSENT_ID });

    const searcherEq = eqCalls.find((c) => c.column === "searcher_channel_id");
    expect(searcherEq?.value).toBe(SEARCHER_CHAN);
    const registrantEq = eqCalls.find((c) => c.column === "registrant_channel_id");
    expect(registrantEq?.value).toBe(REGISTRANT_CHAN);
    const stateEq = eqCalls.find((c) => c.column === "state");
    expect(stateEq?.value).toBe("pending");
  });

  it("devuelve null cuando no hay una sesion pendiente entre ese par de canales", async () => {
    const repo = createConsentRepo(makeCapturingClient(null, []));
    const result = await repo.findPendingBetween(SEARCHER_CHAN, REGISTRANT_CHAN);
    expect(result).toBeNull();
  });
});

describe("ConsentRepo.findDeclinedBetween (protección del 'no' bilateral)", () => {
  it("filtra por searcher_channel_id + registrant_channel_id + state='declined' y devuelve el consentId", async () => {
    const eqCalls: EqCall[] = [];
    const repo = createConsentRepo(makeCapturingClient({ id: CONSENT_ID }, eqCalls));

    const result = await repo.findDeclinedBetween(SEARCHER_CHAN, REGISTRANT_CHAN);

    expect(result).toEqual({ consentId: CONSENT_ID });

    // Mismo orden de columnas que findPendingBetween: searcher primero, registrante despues.
    const searcherEq = eqCalls.find((c) => c.column === "searcher_channel_id");
    expect(searcherEq?.value).toBe(SEARCHER_CHAN);
    const registrantEq = eqCalls.find((c) => c.column === "registrant_channel_id");
    expect(registrantEq?.value).toBe(REGISTRANT_CHAN);
    // La diferencia clave con findPendingBetween: filtra por 'declined' (el "no" firme).
    const stateEq = eqCalls.find((c) => c.column === "state");
    expect(stateEq?.value).toBe("declined");
  });

  it("devuelve null cuando no hay sesión declined entre ese par de canales", async () => {
    const repo = createConsentRepo(makeCapturingClient(null, []));
    const result = await repo.findDeclinedBetween(SEARCHER_CHAN, REGISTRANT_CHAN);
    expect(result).toBeNull();
  });
});
