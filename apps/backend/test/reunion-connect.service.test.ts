import { describe, expect, it, vi } from "vitest";
import type { ReunionConnectDeps, ReunionConnectInput } from "../src/services/reunion-connect.js";
import { connectReunion } from "../src/services/reunion-connect.js";

// Tests de connectReunion (conversion Model A -> Model B del reencuentro persona<->
// persona). El BUSCADOR elige una persona de sus resultados de busqueda; el servicio
// resuelve el match YA EXISTENTE (correlacionado por matchRepo.findReunionCandidate,
// sin mutar nada), aplica los gates obligatorios y, si el caso es seguro, abre una
// consent_session, PRE-ACEPTA al buscador ('searcher') y notifica SOLO al registrante
// (dueno de la persona) con un codigo de consulta (sin PII). Espeja reportRescatado.
//
// GATES OBLIGATORIOS (van a minor/human_review, NUNCA auto-conectan):
//   - GATE 1: la persona buscada es MENOR (gate historico del reencuentro, preservado).
//   - GATE 2: estado de la persona fuera de la allow-list CONNECTABLE_ESTADOS.
//
// PRIVACIDAD (guardrail #1): ningun payload contiene telefono ni contact_id.
// GUARDRAIL #3: fallecida jamas auto-conecta.

const PERSON_ID = "cccccccc-0000-4000-8000-000000000003";
const BUSCADOR_CONTACT_ID = "ffffffff-0000-4000-8000-000000000006";
const BUSCADOR_CHANNEL_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const REGISTRANTE_CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const REGISTRANTE_CHANNEL_ID = "bbbbbbbb-0000-4000-8000-000000000002";
const MATCH_ID = "a0000000-0000-4000-8000-000000000009";
const CONSENT_ID = "eeeeeeee-0000-4000-8000-000000000005";

interface Overrides {
  candidate?:
    | { matchId: string; isMinor: boolean; registrantContactId: string | null }
    | null;
  registrantEstado?: string | null;
  registrantChannelId?: string | null;
  pendingBetween?: { consentId: string } | null;
  /** consent_session DECLINADA previa entre buscador y registrante (protección del "no"). */
  declinedBetween?: { consentId: string } | null;
  /** relay ACTIVO existente entre buscador y registrante (par ya conectado, LOW-1). */
  activeRelayBetween?: { relayId: string } | null;
  throwOn?: "consent" | "accept" | "notify";
}

function makeDeps(overrides: Overrides = {}): ReunionConnectDeps {
  const candidate =
    overrides.candidate === undefined
      ? { matchId: MATCH_ID, isMinor: false, registrantContactId: REGISTRANTE_CONTACT_ID }
      : overrides.candidate;
  const registrantEstado =
    overrides.registrantEstado === undefined ? "desaparecida" : overrides.registrantEstado;
  const registrantChannelId =
    overrides.registrantChannelId === undefined
      ? REGISTRANTE_CHANNEL_ID
      : overrides.registrantChannelId;

  return {
    matchRepo: {
      findReunionCandidate: vi.fn().mockResolvedValue(candidate),
    },
    personRepo: {
      getEstadoById: vi.fn().mockResolvedValue(registrantEstado),
    },
    channelLinkRepo: {
      findChannelIdByContact: vi.fn().mockResolvedValue(registrantChannelId),
    },
    consentRepo: {
      findPendingBetween: vi.fn().mockResolvedValue(overrides.pendingBetween ?? null),
      findDeclinedBetween: vi.fn().mockResolvedValue(overrides.declinedBetween ?? null),
      openConsentSession: vi.fn().mockImplementation(async () => {
        if (overrides.throwOn === "consent") throw new Error("db caido (sintetico)");
        return CONSENT_ID;
      }),
      acceptConsent: vi.fn().mockImplementation(async () => {
        if (overrides.throwOn === "accept") throw new Error("db caido (sintetico)");
        return "accepted_one";
      }),
      markConsentExpired: vi.fn().mockResolvedValue(undefined),
    },
    relayRepo: {
      // LOW-1: por defecto el par NO esta conectado (sin relay activo previo).
      findActiveRelayBetween: vi.fn().mockResolvedValue(overrides.activeRelayBetween ?? null),
    },
    notificationRepo: {
      create: vi.fn().mockImplementation(async () => {
        if (overrides.throwOn === "notify") throw new Error("db caido (sintetico)");
        return { id: "n-1" };
      }),
    },
  } as unknown as ReunionConnectDeps;
}

function makeInput(overrides: Partial<ReunionConnectInput> = {}): ReunionConnectInput {
  return {
    buscadorContactId: BUSCADOR_CONTACT_ID,
    buscadorChannelId: BUSCADOR_CHANNEL_ID,
    personId: PERSON_ID,
    ...overrides,
  };
}

function spy(fn: unknown): ReturnType<typeof vi.fn> {
  return fn as ReturnType<typeof vi.fn>;
}

// ── Camino feliz: auto-conexion ──────────────────────────────────────────────

describe("connectReunion — auto-conexion (adulto, estado conectable, registrante en canal)", () => {
  it("abre consent, pre-acepta al buscador ('searcher') y notifica al registrante con codigo", async () => {
    const deps = makeDeps();

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(result.consentSessionId).toBe(CONSENT_ID);

    // Correlaciona el match YA EXISTENTE (sin crear uno nuevo).
    expect(deps.matchRepo.findReunionCandidate).toHaveBeenCalledWith({
      buscadorContactId: BUSCADOR_CONTACT_ID,
      personId: PERSON_ID,
    });

    // Consent abierto con el buscador como searcher y el registrante como registrant.
    expect(deps.consentRepo.openConsentSession).toHaveBeenCalledWith({
      matchId: MATCH_ID,
      searcherChannelId: BUSCADOR_CHANNEL_ID,
      registrantChannelId: REGISTRANTE_CHANNEL_ID,
    });

    // PRE-ACEPTA al buscador (searcher): solo el REGISTRANTE debera /aceptar.
    expect(deps.consentRepo.acceptConsent).toHaveBeenCalledWith(CONSENT_ID, "searcher");

    // Notifica SOLO al registrante, alta prioridad.
    expect(deps.notificationRepo.create).toHaveBeenCalledTimes(1);
    const notif = spy(deps.notificationRepo.create).mock.calls[0][0];
    expect(notif.channel_id).toBe(REGISTRANTE_CHANNEL_ID);
    expect(notif.prioridad).toBe("alta");
  });

  it("el payload al registrante lleva el codigo de consulta y NINGUNA PII (sin telefono)", async () => {
    const deps = makeDeps();

    await connectReunion(deps, makeInput());

    const notif = spy(deps.notificationRepo.create).mock.calls[0][0];
    const mensaje = String((notif.payload as { mensaje: string }).mensaje);
    expect(mensaje).toContain(CONSENT_ID);
    expect(mensaje.toLowerCase()).not.toContain("telefono");
    expect(mensaje).not.toContain(BUSCADOR_CONTACT_ID);
    expect(mensaje).not.toContain(REGISTRANTE_CONTACT_ID);
    const sinCodigo = mensaje.replace(CONSENT_ID, "");
    expect(sinCodigo).not.toMatch(/\+?\d{7,}/);
  });

  it("estado 'encontrada_viva' tambien auto-conecta (allow-list)", async () => {
    const deps = makeDeps({ registrantEstado: "encontrada_viva" });
    const result = await connectReunion(deps, makeInput());
    expect(result.outcome).toBe("queued");
  });

  it("estado 'encontrada_herida' tambien auto-conecta (allow-list)", async () => {
    const deps = makeDeps({ registrantEstado: "encontrada_herida" });
    const result = await connectReunion(deps, makeInput());
    expect(result.outcome).toBe("queued");
  });
});

// ── Gates obligatorios ────────────────────────────────────────────────────────

describe("connectReunion — gate de menores (GATE 1, historico preservado)", () => {
  it("candidato menor -> 'minor'; NO consulta estado ni abre consent", async () => {
    const deps = makeDeps({
      candidate: { matchId: MATCH_ID, isMinor: true, registrantContactId: REGISTRANTE_CONTACT_ID },
    });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("minor");
    expect(deps.personRepo.getEstadoById).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

describe("connectReunion — gate de estado (GATE 2, allow-list fail-closed)", () => {
  it("'fallecida' -> human_review; NO abre consent, NO notifica (guardrail #3)", async () => {
    const deps = makeDeps({ registrantEstado: "fallecida" });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("human_review");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("'reunida' (caso ya resuelto) -> human_review; no re-auto-conecta", async () => {
    const deps = makeDeps({ registrantEstado: "reunida" });
    const result = await connectReunion(deps, makeInput());
    expect(result.outcome).toBe("human_review");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
  });

  it("'a_salvo' (caso ya resuelto) -> human_review; no re-auto-conecta", async () => {
    const deps = makeDeps({ registrantEstado: "a_salvo" });
    const result = await connectReunion(deps, makeInput());
    expect(result.outcome).toBe("human_review");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
  });

  it("estado null (fail-closed) -> human_review", async () => {
    const deps = makeDeps({ registrantEstado: null });
    const result = await connectReunion(deps, makeInput());
    expect(result.outcome).toBe("human_review");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
  });
});

// ── Sin candidato correlacionado ──────────────────────────────────────────────

describe("connectReunion — sin match correlacionado", () => {
  it("findReunionCandidate devuelve null -> not_found; no toca ningun otro repo", async () => {
    const deps = makeDeps({ candidate: null });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("not_found");
    expect(deps.personRepo.getEstadoById).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

// ── Registrante no localizable -> owner_unreachable / self-connect -> self_registered ──

describe("connectReunion — registrante no localizable (owner_unreachable)", () => {
  it("registrantContactId null (persona sin contacto) -> owner_unreachable", async () => {
    const deps = makeDeps({
      candidate: { matchId: MATCH_ID, isMinor: false, registrantContactId: null },
    });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("owner_unreachable");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
  });

  it("registrante sin canal opt_in (findChannelIdByContact null) -> owner_unreachable", async () => {
    const deps = makeDeps({ registrantChannelId: null });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("owner_unreachable");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
  });

  it("buscador == registrante (self-connect) -> self_registered; no abre consent", async () => {
    const deps = makeDeps({
      candidate: {
        matchId: MATCH_ID,
        isMinor: false,
        registrantContactId: BUSCADOR_CONTACT_ID,
      },
      registrantChannelId: REGISTRANTE_CHANNEL_ID,
    });

    const result = await connectReunion(
      deps,
      makeInput({ buscadorContactId: BUSCADOR_CONTACT_ID }),
    );

    expect(result.outcome).toBe("self_registered");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

// ── Idempotencia / anti-spam ──────────────────────────────────────────────────

describe("connectReunion — idempotencia (consent pendiente ya abierto)", () => {
  it("ya hay una consent_session pendiente entre buscador y registrante -> queued sin duplicar", async () => {
    const deps = makeDeps({ pendingBetween: { consentId: CONSENT_ID } });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(result.consentSessionId).toBe(CONSENT_ID);
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

// ── Protección del "no" bilateral (declined previo) ──────────────────────────

describe("connectReunion — protección del 'no' (declined previo entre buscador y registrante)", () => {
  it("si existe un declined S→R entre buscador y registrante → declined_previously; NO abre consent ni notifica", async () => {
    const deps = makeDeps({ declinedBetween: { consentId: CONSENT_ID } });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("declined_previously");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("connectReunion con candidato 'inactiva' + declined Model B previo NO reconecta (findDeclinedBetween es la única defensa en el SERVICIO)", async () => {
    // ALCANCE: este test prueba la lógica del SERVICIO connectReunion (que consulta
    // findDeclinedBetween), NO la query SQL real de match.ts/migración 0009 — aquí
    // findReunionCandidate es un FAKE (deps.matchRepo.findReunionCandidate), no la
    // consulta real. La narrativa (por qué la defensa importa): findReunionCandidate
    // filtra por reunion_estado='inactiva' (Model A); un reencuentro Model B nace
    // 'inactiva' y Model B NUNCA muta esa columna, así que un caso ya DECLINADO en
    // Model B (consent_sessions.state='declined') seguiría devolviéndose como
    // candidato "fresco" si la query real se comportara así — el guard de
    // reunion_estado no lo cubriría. La única defensa MODELADA aquí es
    // findDeclinedBetween: aunque el candidato (fake) existe y el estado es
    // conectable, el "no" previo debe suprimir la reconexión.
    const deps = makeDeps({
      candidate: { matchId: MATCH_ID, isMinor: false, registrantContactId: REGISTRANTE_CONTACT_ID },
      registrantEstado: "desaparecida",
      declinedBetween: { consentId: CONSENT_ID },
    });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("declined_previously");
    // El candidato SÍ se correlacionó (el guard de reunion_estado no lo filtró)...
    expect(deps.matchRepo.findReunionCandidate).toHaveBeenCalled();
    // ...pero NO se reconecta: sin consent nuevo, sin re-notificar al registrante.
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

// ── Par YA conectado (relay activo, LOW-1) ───────────────────────────────────
//
// Si el buscador y el registrante YA tienen un relay ACTIVO, la conexión ya está en
// curso: un re-reporte no debe abrir otra consent ni re-notificar. findPending/
// findDeclinedBetween solo ven consent_sessions; una vez aceptada (both_accepted) el par
// queda fuera de su radar, así que findActiveRelayBetween cierra el hueco.

describe("connectReunion — par YA conectado (relay activo, LOW-1)", () => {
  it("si ya hay un relay ACTIVO entre buscador y registrante → queued; NO abre consent, NO notifica", async () => {
    const deps = makeDeps({ activeRelayBetween: { relayId: "f0000000-0000-4000-8000-0000000000ab" } });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
    // El guard consulta el par (buscador, registrante).
    expect(deps.relayRepo.findActiveRelayBetween).toHaveBeenCalledWith(
      BUSCADOR_CHANNEL_ID,
      REGISTRANTE_CHANNEL_ID,
    );
  });

  it("el guard de relay activo va DESPUES del de declined (un 'no' firme sigue cortando antes)", async () => {
    const deps = makeDeps({
      declinedBetween: { consentId: CONSENT_ID },
      activeRelayBetween: { relayId: "f0000000-0000-4000-8000-0000000000ab" },
    });

    const result = await connectReunion(deps, makeInput());

    expect(result.outcome).toBe("declined_previously");
    expect(deps.relayRepo.findActiveRelayBetween).not.toHaveBeenCalled();
  });
});

// ── Anti-huerfano: fallo tras abrir el consent ───────────────────────────────

describe("connectReunion — anti-huerfano (expira la sesion si algo falla tras abrirla)", () => {
  it("si el pre-accept del buscador lanza -> expira la consent_session y propaga", async () => {
    const deps = makeDeps({ throwOn: "accept" });

    await expect(connectReunion(deps, makeInput())).rejects.toThrow();
    expect(deps.consentRepo.markConsentExpired).toHaveBeenCalledWith(CONSENT_ID);
  });

  it("si la notificacion al registrante lanza -> expira la consent_session y propaga", async () => {
    const deps = makeDeps({ throwOn: "notify" });

    await expect(connectReunion(deps, makeInput())).rejects.toThrow();
    expect(deps.consentRepo.markConsentExpired).toHaveBeenCalledWith(CONSENT_ID);
  });

  it("si falla ANTES de abrir el consent (findReunionCandidate) -> propaga y NO expira", async () => {
    const deps = makeDeps();
    deps.matchRepo.findReunionCandidate = vi.fn().mockRejectedValue(new Error("db caido"));

    await expect(connectReunion(deps, makeInput())).rejects.toThrow();
    expect(deps.consentRepo.markConsentExpired).not.toHaveBeenCalled();
  });
});
