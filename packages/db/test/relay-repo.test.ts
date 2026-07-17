import { describe, expect, it } from "vitest";
import type { DbClient } from "../src/client.js";
import { createRelayRepo } from "../src/repos/relay.js";

// Tests de createRelayRepo.findActiveRelayBetween con un fake DbClient que CAPTURA los
// filtros de la consulta (guard de par ya conectado, LOW-1). Espeja el estilo de
// consent-repo.test.ts. Datos SINTETICOS sin PII.

const CHAN_A = "e0000000-0000-4000-8000-00000000000a";
const CHAN_B = "e0000000-0000-4000-8000-00000000000b";
const RELAY_ID = "f0000000-0000-4000-8000-000000000001";

interface Captured {
  eqCalls: Array<{ column: string; value: unknown }>;
  orFilter: string | null;
}

/**
 * Fake DbClient que registra .eq()/.or() y devuelve `row` en .maybeSingle(). Soporta la
 * cadena select().eq().or().limit().maybeSingle() de la lectura del relay.
 */
function makeCapturingClient(row: unknown, captured: Captured): DbClient {
  const builder = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      captured.eqCalls.push({ column, value });
      return builder;
    },
    or: (filter: string) => {
      captured.orFilter = filter;
      return builder;
    },
    limit: () => builder,
    maybeSingle: () => Promise.resolve({ data: row, error: null }),
  };
  return { from: () => builder } as unknown as DbClient;
}

describe("RelayRepo.findActiveRelayBetween (guard de par ya conectado, LOW-1)", () => {
  it("filtra por state='active' y por el PAR en AMBOS ordenes (relacion simetrica A<->B)", async () => {
    const captured: Captured = { eqCalls: [], orFilter: null };
    const repo = createRelayRepo(makeCapturingClient({ id: RELAY_ID }, captured));

    const result = await repo.findActiveRelayBetween(CHAN_A, CHAN_B);

    expect(result).toEqual({ relayId: RELAY_ID });

    // Solo relays ACTIVOS.
    const stateEq = captured.eqCalls.find((c) => c.column === "state");
    expect(stateEq?.value).toBe("active");

    // La clausula OR cubre el par en LOS DOS ordenes: (a=A,b=B) O (a=B,b=A). Asi el guard
    // detecta la conexion sin importar quien quedo como party_a/party_b al abrir el relay.
    expect(captured.orFilter).not.toBeNull();
    const or = captured.orFilter as string;
    expect(or).toContain(`and(party_a_channel_id.eq.${CHAN_A},party_b_channel_id.eq.${CHAN_B})`);
    expect(or).toContain(`and(party_a_channel_id.eq.${CHAN_B},party_b_channel_id.eq.${CHAN_A})`);
  });

  it("devuelve null cuando no hay relay activo entre ese par de canales", async () => {
    const captured: Captured = { eqCalls: [], orFilter: null };
    const repo = createRelayRepo(makeCapturingClient(null, captured));

    const result = await repo.findActiveRelayBetween(CHAN_A, CHAN_B);

    expect(result).toBeNull();
  });
});
