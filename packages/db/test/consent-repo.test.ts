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
