import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { AppDeps } from "../src/deps.js";

// Tests de integration de la ruta POST /consent/:id/respond.
// Usa repos falsos y buildApp — no toca Supabase.
// Verifica: validacion de entrada, delegacion al servicio, respuesta HTTP.

const CONSENT_ID = "c5000001-0000-4000-8000-000000000001";
const SEARCHER_CHAN = "c0000001-0000-4000-8000-000000000001";
const REGISTRANT_CHAN = "c0000002-0000-4000-8000-000000000002";
// Canal del buscador (plataforma + chatId) que resuelve a SEARCHER_CHAN.
const SEARCHER_CHANNEL = { plataforma: "telegram", chatId: "tg-searcher" } as const;
// Secreto compartido bot<->backend (Modelo B). El test lo inyecta en deps y lo
// envia en el header x-bot-secret de las requests que deben llegar al handler.
const BOT_SECRET = "test-bot-secret";
const BOT_HEADERS = { "x-bot-secret": BOT_SECRET };

function makeDeps(): AppDeps {
  return {
    // core repos (stubs no usados en esta ruta)
    personRepo: {} as AppDeps["personRepo"],
    searchRepo: { isMinorByContactId: vi.fn().mockResolvedValue(false) } as unknown as AppDeps["searchRepo"],
    petRepo: {} as AppDeps["petRepo"],
    petSearchRepo: {} as AppDeps["petSearchRepo"],
    zoneRepo: {} as AppDeps["zoneRepo"],
    needRepo: {} as AppDeps["needRepo"],
    channelLinkRepo: {
      // Por defecto, el canal que llama resuelve al canal del buscador de la sesión.
      findChannelIdByChannel: vi.fn().mockResolvedValue(SEARCHER_CHAN),
      findContactByChannel: vi.fn().mockResolvedValue(null),
      ensureChannel: vi.fn(),
    } as unknown as AppDeps["channelLinkRepo"],
    channelRepo: {} as AppDeps["channelRepo"],
    notificationRepo: {
      create: vi.fn().mockResolvedValue({ id: "n-1" }),
      listPending: vi.fn(),
      markSent: vi.fn(),
      markFailed: vi.fn(),
    } as unknown as AppDeps["notificationRepo"],
    matchRepo: {} as AppDeps["matchRepo"],
    secureDeleteRepo: {} as AppDeps["secureDeleteRepo"],
    personStateAuditRepo: {} as AppDeps["personStateAuditRepo"],
    relayRepo: {
      getActiveRelay: vi.fn().mockResolvedValue(null),
      closeRelay: vi.fn(),
    } as unknown as AppDeps["relayRepo"],
    auditRepo: {
      writeRouteDecision: vi.fn().mockResolvedValue(undefined),
      writeConsentStateChange: vi.fn().mockResolvedValue(undefined),
    } as unknown as AppDeps["auditRepo"],
    consentRepo: {
      acceptConsent: vi.fn().mockResolvedValue("accepted_one"),
      openConsentSession: vi.fn(),
      closeRelaysAndDeleteContact: vi.fn(),
      anonymizeAuditContact: vi.fn(),
      getExpiredPendingConsents: vi.fn().mockResolvedValue([]),
      markConsentExpired: vi.fn().mockResolvedValue(undefined),
      // Default: la fila SÍ estaba 'pending' → decline real (regresión legítima).
      declineConsent: vi.fn().mockResolvedValue("declined"),
      // La sesión tiene a SEARCHER_CHAN y REGISTRANT_CHAN como partes.
      getConsentParties: vi.fn().mockResolvedValue({
        searcherChannelId: SEARCHER_CHAN,
        registrantChannelId: REGISTRANT_CHAN,
      }),
      // Por defecto NO hay sesión Model B pendiente para el canal (el bot cae al Model A).
      findPendingByRegistrantChannel: vi.fn().mockResolvedValue(null),
      // LOW-2: por defecto el dueño no tiene ninguna pendiente (lista vacía → 'none').
      findAllPendingByRegistrantChannel: vi.fn().mockResolvedValue([]),
    } as unknown as AppDeps["consentRepo"],
    autoMatchThreshold: 0.85,
    serviceToken: "test-token",
    botSecret: BOT_SECRET,
  };
}

const EXPIRED_SESSION = {
  id: "c5000099-0000-4000-8000-000000000099",
  searcherChannelId: SEARCHER_CHAN,
  registrantChannelId: REGISTRANT_CHAN,
};

describe("POST /consent/:id/respond — contrato by-channel (B5)", () => {
  it("401 si falta el header x-bot-secret (Modelo B, fail-closed)", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      payload: { channel: SEARCHER_CHANNEL, decision: "aceptado" },
      // sin header x-bot-secret
    });
    expect(res.statusCode).toBe(401);
    // No debe ejecutar ningun efecto del flujo de consentimiento.
    expect(
      (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> }).acceptConsent,
    ).not.toHaveBeenCalled();
  });

  it("400 si falta channel", async () => {
    const app = await buildApp(makeDeps());
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      payload: {
        decision: "aceptado",
        // channel omitido
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("400 si decision no es aceptado ni rechazado", async () => {
    const app = await buildApp(makeDeps());
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      payload: {
        channel: SEARCHER_CHANNEL,
        decision: "quizas", // invalido
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("400 si se envía el contrato viejo (party/action/searcherChannelId) — rechazado por .strict()", async () => {
    const app = await buildApp(makeDeps());
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      payload: {
        party: "searcher",
        action: "accept",
        searcherChannelId: SEARCHER_CHAN,
        registrantChannelId: REGISTRANT_CHAN,
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("200 en aceptado válido (decision 'aceptado' → action 'accept')", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      headers: BOT_HEADERS,
      payload: {
        channel: SEARCHER_CHANNEL,
        decision: "aceptado",
      },
    });
    expect(res.statusCode).toBe(200);
    // Derivado server-side: el canal es el searcher → acepta como 'searcher'.
    expect(
      (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> }).acceptConsent,
    ).toHaveBeenCalledWith(CONSENT_ID, "searcher");
  });

  it("200 accept devuelve el outcome del servicio (LOW-2: el botón por id muestra el mensaje correcto)", async () => {
    const deps = makeDeps();
    // accepted_one → una sola parte aceptó: falta la otra ('waiting').
    (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> })
      .acceptConsent.mockResolvedValue("accepted_one");
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      headers: BOT_HEADERS,
      payload: { channel: SEARCHER_CHANNEL, decision: "aceptado" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, outcome: "waiting" });
  });

  it("200 accept sobre una sesión ya resuelta/declinada (no_op) → outcome 'noop' (idempotente, no reabre)", async () => {
    const deps = makeDeps();
    // La RPC trata un accept sobre una sesión declinada/resuelta como no-op: NO reabre (#28).
    (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> })
      .acceptConsent.mockResolvedValue("no_op");
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      headers: BOT_HEADERS,
      payload: { channel: SEARCHER_CHANNEL, decision: "aceptado" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, outcome: "noop" });
  });

  it("200 en rechazado válido (decision 'rechazado' → action 'decline')", async () => {
    const deps = makeDeps();
    // El canal que responde resuelve al REGISTRANTE.
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue(REGISTRANT_CHAN);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      headers: BOT_HEADERS,
      payload: {
        channel: { plataforma: "telegram", chatId: "tg-registrant" },
        decision: "rechazado",
      },
    });
    expect(res.statusCode).toBe(200);
    // decline NO llama a acceptConsent.
    expect(
      (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> }).acceptConsent,
    ).not.toHaveBeenCalled();
  });

  it("200 rechazado sobre una sesión YA NO pending (declineConsent → no_op) → outcome 'noop', SIN notificar (BLOCKER fix, #28)", async () => {
    const deps = makeDeps();
    // El canal que responde resuelve al REGISTRANTE.
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue(REGISTRANT_CHAN);
    // La fila ya no estaba 'pending' (p. ej. un botón de rechazo viejo sobre una
    // sesión que avanzó a 'both_accepted' con relay activo): declineConsent no afecta
    // ninguna fila.
    (deps.consentRepo as { declineConsent: ReturnType<typeof vi.fn> })
      .declineConsent.mockResolvedValue("no_op");
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      headers: BOT_HEADERS,
      payload: {
        channel: { plataforma: "telegram", chatId: "tg-registrant" },
        decision: "rechazado",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, outcome: "noop" });
    // Nunca se notifica un rechazo FALSO al buscador (el relay pudo seguir activo).
    expect(
      (deps.notificationRepo as { create: ReturnType<typeof vi.fn> }).create,
    ).not.toHaveBeenCalled();
  });

  it("403 si el canal no es parte de la sesión (no puede responder por otro)", async () => {
    const deps = makeDeps();
    // El canal resuelve a un UUID que NO es ni searcher ni registrant de la sesión.
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue("c0000003-0000-4000-8000-000000000003");
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      headers: BOT_HEADERS,
      payload: {
        channel: { plataforma: "telegram", chatId: "tg-intruso" },
        decision: "aceptado",
      },
    });
    expect(res.statusCode).toBe(403);
    // No debe ejecutar ningún efecto del flujo de consentimiento.
    expect(
      (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> }).acceptConsent,
    ).not.toHaveBeenCalled();
  });

  it("404 si el canal no resuelve a channel_id", async () => {
    const deps = makeDeps();
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue(null);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      headers: BOT_HEADERS,
      payload: {
        channel: { plataforma: "telegram", chatId: "tg-desconocido" },
        decision: "aceptado",
      },
    });
    expect(res.statusCode).toBe(404);
  });

  it("404 si la sesión de consentimiento no existe", async () => {
    const deps = makeDeps();
    (deps.consentRepo as { getConsentParties: ReturnType<typeof vi.fn> })
      .getConsentParties.mockResolvedValue(null);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/consent/${CONSENT_ID}/respond`,
      headers: BOT_HEADERS,
      payload: {
        channel: SEARCHER_CHANNEL,
        decision: "aceptado",
      },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("POST /consent/respond-by-channel — owner-accept loop (Model B)", () => {
  const REGISTRANT_CHANNEL = { plataforma: "telegram", chatId: "tg-owner" } as const;
  const PENDING = { consentId: CONSENT_ID };
  const PENDING_DETAIL = { consentId: CONSENT_ID, createdAt: "2026-07-10T10:00:00.000Z" };
  // Una SEGUNDA solicitud pendiente del mismo dueño (LOW-2: varias a la vez).
  const CONSENT_ID_2 = "c5000002-0000-4000-8000-000000000002";
  const PENDING_DETAIL_2 = {
    consentId: CONSENT_ID_2,
    createdAt: "2026-07-10T11:00:00.000Z",
  };

  /** Deps con el canal resuelto al REGISTRANTE y UNA sola sesión Model B pendiente. */
  function makeOwnerDeps(): AppDeps {
    const deps = makeDeps();
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue(REGISTRANT_CHAN);
    (deps.consentRepo as { findPendingByRegistrantChannel: ReturnType<typeof vi.fn> })
      .findPendingByRegistrantChannel.mockResolvedValue(PENDING);
    // Exactamente una pendiente → se resuelve sin fricción (mismo outcome de hoy).
    (deps.consentRepo as { findAllPendingByRegistrantChannel: ReturnType<typeof vi.fn> })
      .findAllPendingByRegistrantChannel.mockResolvedValue([PENDING_DETAIL]);
    return deps;
  }

  /** Deps con el canal resuelto al REGISTRANTE y VARIAS sesiones pendientes (LOW-2). */
  function makeAmbiguousDeps(): AppDeps {
    const deps = makeOwnerDeps();
    (deps.consentRepo as { findAllPendingByRegistrantChannel: ReturnType<typeof vi.fn> })
      .findAllPendingByRegistrantChannel.mockResolvedValue([
        PENDING_DETAIL,
        PENDING_DETAIL_2,
      ]);
    return deps;
  }

  it("401 si falta el header x-bot-secret (Modelo B, fail-closed)", async () => {
    const deps = makeOwnerDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      payload: { channel: REGISTRANT_CHANNEL, action: "accept" },
      // sin header x-bot-secret
    });
    expect(res.statusCode).toBe(401);
    expect(
      (deps.consentRepo as { findPendingByRegistrantChannel: ReturnType<typeof vi.fn> })
        .findPendingByRegistrantChannel,
    ).not.toHaveBeenCalled();
  });

  it("400 si action no es accept ni reject", async () => {
    const app = await buildApp(makeOwnerDeps());
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "quizas" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("outcome 'none' cuando el canal no resuelve (cae al Model A)", async () => {
    const deps = makeOwnerDeps();
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue(null);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "accept" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: "none" });
  });

  it("outcome 'none' cuando NO hay una consent_session Model B pendiente", async () => {
    const deps = makeDeps(); // findPendingByRegistrantChannel → null por defecto
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue(REGISTRANT_CHAN);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "accept" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: "none" });
    // No debe intentar aceptar si no hay sesión que resolver.
    expect(
      (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> }).acceptConsent,
    ).not.toHaveBeenCalled();
  });

  it("accept con sesión pendiente + both_accepted + relay → outcome 'relay_opened' (relay abierto)", async () => {
    const deps = makeOwnerDeps();
    (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> })
      .acceptConsent.mockResolvedValue("both_accepted");
    (deps.relayRepo as { getActiveRelay: ReturnType<typeof vi.fn> })
      .getActiveRelay.mockResolvedValue({ relayId: "r-1", otherChannelId: SEARCHER_CHAN });
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "accept" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: "relay_opened" });
    // La parte se deriva server-side: SIEMPRE 'registrant' (nunca la declara el cliente).
    expect(
      (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> }).acceptConsent,
    ).toHaveBeenCalledWith(CONSENT_ID, "registrant");
  });

  it("accept con sesión pendiente + accepted_one → outcome 'waiting' (falta la otra parte)", async () => {
    const deps = makeOwnerDeps();
    (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> })
      .acceptConsent.mockResolvedValue("accepted_one");
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "accept" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: "waiting" });
  });

  it("reject con sesión pendiente → outcome 'declined' y NO llama acceptConsent", async () => {
    const deps = makeOwnerDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "reject" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: "declined" });
    expect(
      (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> }).acceptConsent,
    ).not.toHaveBeenCalled();
  });

  it("accept con VARIAS pendientes → outcome 'ambiguous' + lista sin PII, NO resuelve ninguna a ciegas", async () => {
    const deps = makeAmbiguousDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "accept" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      outcome: "ambiguous",
      pending: [PENDING_DETAIL, PENDING_DETAIL_2],
    });
    // NO se resuelve ninguna a ciegas: aceptar la equivocada conectaría a la persona errónea.
    expect(
      (deps.consentRepo as { acceptConsent: ReturnType<typeof vi.fn> }).acceptConsent,
    ).not.toHaveBeenCalled();
    // La lista NO trae PII: solo consentId + createdAt (sin nombres/edad/zona/teléfono).
    for (const p of (res.json() as { pending: Record<string, unknown>[] }).pending) {
      expect(Object.keys(p).sort()).toEqual(["consentId", "createdAt"]);
    }
  });

  it("MEDIUM fix: accept con exactamente FIND_ALL_PENDING_LIMIT pendientes → 'ambiguous' + truncated:true", async () => {
    const deps = makeOwnerDeps();
    const many = Array.from({ length: 20 }, (_, i) => ({
      consentId: `c5000${String(i).padStart(3, "0")}-0000-4000-8000-000000000000`,
      createdAt: "2026-07-10T10:00:00.000Z",
    }));
    (deps.consentRepo as { findAllPendingByRegistrantChannel: ReturnType<typeof vi.fn> })
      .findAllPendingByRegistrantChannel.mockResolvedValue(many);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "accept" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { outcome: string; pending: unknown[]; truncated?: boolean };
    expect(body.outcome).toBe("ambiguous");
    expect(body.pending).toHaveLength(20);
    expect(body.truncated).toBe(true);
  });

  it("con menos pendientes que el límite → 'ambiguous' SIN el campo truncated (regresión: contrato minimo)", async () => {
    const deps = makeAmbiguousDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "accept" },
    });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json() as object)).not.toContain("truncated");
  });

  it("reject con VARIAS pendientes → outcome 'ambiguous', NO rechaza ninguna a ciegas (un 'no' es final)", async () => {
    const deps = makeAmbiguousDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/respond-by-channel",
      headers: BOT_HEADERS,
      payload: { channel: REGISTRANT_CHANNEL, action: "reject" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      outcome: "ambiguous",
      pending: [PENDING_DETAIL, PENDING_DETAIL_2],
    });
    // Rechazar la equivocada a ciegas violaría "un 'no' es final" (#28): no se declina ninguna.
    expect(
      (deps.consentRepo as { declineConsent: ReturnType<typeof vi.fn> }).declineConsent,
    ).not.toHaveBeenCalled();
  });
});

describe("POST /consent/sweep — invoca el servicio real (B4) y M3", () => {
  it("401 si el serviceToken es invalido", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/sweep",
      payload: { serviceToken: "token-incorrecto" },
    });
    expect(res.statusCode).toBe(401);
    // No debe siquiera consultar la BD si el token es invalido.
    expect(
      (deps.consentRepo as { getExpiredPendingConsents: ReturnType<typeof vi.fn> })
        .getExpiredPendingConsents,
    ).not.toHaveBeenCalled();
  });

  it("invoca sweepExpiredConsents (getExpiredPendingConsents) y devuelve el conteo real", async () => {
    const deps = makeDeps();
    // Una sesion expirada → swept debe ser 1 (no el stub hardcodeado 0).
    (deps.consentRepo as { getExpiredPendingConsents: ReturnType<typeof vi.fn> })
      .getExpiredPendingConsents.mockResolvedValue([EXPIRED_SESSION]);
    const app = await buildApp(deps);

    const res = await app.inject({
      method: "POST",
      url: "/consent/sweep",
      payload: { serviceToken: "test-token" },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { swept: number };
    expect(body.swept).toBe(1);

    // El handler DEBE haber llamado al servicio real (no el stub no-op):
    expect(
      (deps.consentRepo as { getExpiredPendingConsents: ReturnType<typeof vi.fn> })
        .getExpiredPendingConsents,
    ).toHaveBeenCalledOnce();
    expect(
      (deps.consentRepo as { markConsentExpired: ReturnType<typeof vi.fn> })
        .markConsentExpired,
    ).toHaveBeenCalledWith(EXPIRED_SESSION.id);
  });

  it("sin sesiones expiradas → swept=0 (idempotente)", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/consent/sweep",
      payload: { serviceToken: "test-token" },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { swept: number };
    expect(body.swept).toBe(0);
    // Aun asi, debe haber CONSULTADO (no es un stub que devuelve 0 sin mirar).
    expect(
      (deps.consentRepo as { getExpiredPendingConsents: ReturnType<typeof vi.fn> })
        .getExpiredPendingConsents,
    ).toHaveBeenCalledOnce();
  });
});
