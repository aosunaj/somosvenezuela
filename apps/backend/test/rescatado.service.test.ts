import { describe, expect, it, vi } from "vitest";
import type {
  RescatadoInput,
  RescatadoDeps,
} from "../src/services/rescatado.js";
import { reportRescatado } from "../src/services/rescatado.js";

// Tests de reportRescatado (rama ENCONTRADOR de PERSONA, "encontre a esta persona").
//
// El servicio conecta a quien ENCONTRO a una persona registrada (el buscador/finder)
// con QUIEN LA REGISTRO (el registrante/dueno) de forma AUTOMATICA y sin telefono:
// resuelve al dueno desde la persona, abre una consent_session, PRE-ACEPTA al finder y
// notifica SOLO al dueno con un codigo de consulta (sin PII). El dueno responde
// /aceptar o /rechazar. Espeja el Model B de mascotas (connectFoundPet).
//
// GATES OBLIGATORIOS (van a human_review, NUNCA auto-conectan):
//   - registrante (persona encontrada) menor.
//   - buscador (finder) menor, o su contact_id no se resuelve (fail-closed).
//   - registrante con estado 'fallecida'.
//
// PRIVACIDAD (guardrail #1): ningun mensaje expone PII. channel_id son UUIDs internos.
// GUARDRAIL #4: a_salvo NUNCA automatico — el servicio solo abre consent y notifica.
// Datos SINTETICOS.

const PERSON_ID = "cccccccc-0000-4000-8000-000000000003";
const FINDER_CHANNEL_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const FINDER_CONTACT_ID = "ffffffff-0000-4000-8000-000000000006";
const OWNER_CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const OWNER_CHANNEL_ID = "bbbbbbbb-0000-4000-8000-000000000002";
const MATCH_ID = "a0000000-0000-4000-8000-000000000009";
const CONSENT_ID = "eeeeeeee-0000-4000-8000-000000000005";

interface Overrides {
  registrantIsMinor?: boolean;
  searcherIsMinor?: boolean;
  /** Estado del registrante que devuelve el fake personRepo.getEstadoById (default no-fallecida). */
  registrantEstado?: string | null;
  ownerContactId?: string | null;
  ownerChannelId?: string | null;
  pendingBetween?: { consentId: string } | null;
  /** consent_session DECLINADA previa entre finder y dueno (protección del "no"). */
  declinedBetween?: { consentId: string } | null;
  /** relay ACTIVO existente entre finder y dueno (par ya conectado, LOW-1). */
  activeRelayBetween?: { relayId: string } | null;
  throwOn?: "match" | "consent" | "accept" | "notify";
}

/** Deps con spies; overrides para forzar cada rama del contrato. */
function makeDeps(overrides: Overrides = {}): RescatadoDeps {
  const ownerContactId =
    overrides.ownerContactId === undefined ? OWNER_CONTACT_ID : overrides.ownerContactId;
  const ownerChannelId =
    overrides.ownerChannelId === undefined ? OWNER_CHANNEL_ID : overrides.ownerChannelId;

  // Estado del registrante resuelto server-side (getEstadoById). Default 'desaparecida'
  // (no fallecida) para que el camino feliz auto-conecte.
  const registrantEstado =
    overrides.registrantEstado === undefined ? "desaparecida" : overrides.registrantEstado;

  return {
    personRepo: {
      isMinorById: vi.fn().mockResolvedValue(overrides.registrantIsMinor ?? false),
      getEstadoById: vi.fn().mockResolvedValue(registrantEstado),
    },
    searchRepo: {
      isMinorByContactId: vi.fn().mockResolvedValue(overrides.searcherIsMinor ?? false),
    },
    secureDeleteRepo: {
      getPersonContactId: vi.fn().mockResolvedValue(ownerContactId),
    },
    channelLinkRepo: {
      findChannelIdByContact: vi.fn().mockResolvedValue(ownerChannelId),
    },
    matchRepo: {
      create: vi.fn().mockImplementation(async () => {
        if (overrides.throwOn === "match") throw new Error("db caido (sintetico)");
        return { id: MATCH_ID };
      }),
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
  } as unknown as RescatadoDeps;
}

function makeInput(overrides: Partial<RescatadoInput> = {}): RescatadoInput {
  return {
    personId: PERSON_ID,
    searcherChannelId: FINDER_CHANNEL_ID,
    // Por defecto el buscador resuelve a un contacto ADULTO positivo distinto del dueno.
    searcherContactId: FINDER_CONTACT_ID,
    ...overrides,
  };
}

/** Spy tipado de un metodo de deps. */
function spy(fn: unknown): ReturnType<typeof vi.fn> {
  return fn as ReturnType<typeof vi.fn>;
}

// ── Camino feliz: auto-conexion ──────────────────────────────────────────────

describe("reportRescatado — auto-conexion (adulto, vivo, dueno en canal)", () => {
  it("crea el match (person_id, search_id null), abre consent, pre-acepta al finder y notifica al dueno", async () => {
    const deps = makeDeps();

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(result.consentSessionId).toBe(CONSENT_ID);

    // Match con person_id y search_id null → NO cae en la cola de revision (gap 7).
    expect(deps.matchRepo.create).toHaveBeenCalledWith({
      person_id: PERSON_ID,
      search_id: null,
      score: 1,
      metodo: "exacto",
    });

    // Consent abierto con el finder como searcher y el dueno como registrante.
    expect(deps.consentRepo.openConsentSession).toHaveBeenCalledWith({
      matchId: MATCH_ID,
      searcherChannelId: FINDER_CHANNEL_ID,
      registrantChannelId: OWNER_CHANNEL_ID,
    });

    // PRE-ACEPTA al finder (searcher): solo el DUENO debera /aceptar.
    expect(deps.consentRepo.acceptConsent).toHaveBeenCalledWith(CONSENT_ID, "searcher");

    // Notifica SOLO al dueno, alta prioridad.
    expect(deps.notificationRepo.create).toHaveBeenCalledTimes(1);
    const notif = spy(deps.notificationRepo.create).mock.calls[0][0];
    expect(notif.channel_id).toBe(OWNER_CHANNEL_ID);
    expect(notif.prioridad).toBe("alta");
  });

  it("el payload al dueno lleva el codigo de consulta y NINGUNA PII (sin telefono)", async () => {
    const deps = makeDeps();

    await reportRescatado(deps, makeInput());

    const notif = spy(deps.notificationRepo.create).mock.calls[0][0];
    const mensaje = String((notif.payload as { mensaje: string }).mensaje);
    // Lleva el codigo de consulta (consent_id).
    expect(mensaje).toContain(CONSENT_ID);
    // NO expone telefono ni contact_id de ninguna parte.
    expect(mensaje.toLowerCase()).not.toContain("telefono");
    expect(mensaje).not.toContain(FINDER_CONTACT_ID);
    expect(mensaje).not.toContain(OWNER_CONTACT_ID);
    // Fuera del codigo de consulta (un UUID), no hay una secuencia larga de digitos con
    // pinta de telefono. Quitamos el UUID primero para no falsear el chequeo con sus digitos.
    const sinCodigo = mensaje.replace(CONSENT_ID, "");
    expect(sinCodigo).not.toMatch(/\+?\d{7,}/);
  });

  it("registrante con estado 'encontrada_viva' tambien auto-conecta (allow-list)", async () => {
    const deps = makeDeps({ registrantEstado: "encontrada_viva" });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(deps.consentRepo.openConsentSession).toHaveBeenCalled();
  });

  it("registrante con estado 'encontrada_herida' tambien auto-conecta (allow-list)", async () => {
    const deps = makeDeps({ registrantEstado: "encontrada_herida" });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(deps.consentRepo.openConsentSession).toHaveBeenCalled();
  });
});

// ── Gates obligatorios → human_review (NUNCA auto-conecta) ────────────────────

describe("reportRescatado — gates obligatorios (human_review, sin consent)", () => {
  it("registrante menor → human_review; NO abre consent ni crea match", async () => {
    const deps = makeDeps({ registrantIsMinor: true });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("human_review");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("buscador menor → human_review; NO abre consent", async () => {
    const deps = makeDeps({ searcherIsMinor: true });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("human_review");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
  });

  it("buscador con contact_id sin resolver (undefined) → human_review; NO abre consent (fail-closed)", async () => {
    const deps = makeDeps();

    const result = await reportRescatado(deps, makeInput({ searcherContactId: undefined }));

    expect(result.outcome).toBe("human_review");
    expect(deps.searchRepo.isMinorByContactId).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
  });

  it("registrante fallecida (estado resuelto server-side) → human_review; NO abre consent, NO crea match, NO notifica", async () => {
    // El estado se resuelve DENTRO del servicio via personRepo.getEstadoById, no viene
    // en el input: aunque el caller (bot) solo mande { personId, channel }, el gate dispara.
    const deps = makeDeps({ registrantEstado: "fallecida" });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("human_review");
    // El estado se resolvio server-side desde la persona.
    expect(deps.personRepo.getEstadoById).toHaveBeenCalledWith(PERSON_ID);
    // Un fallecido JAMAS auto-conecta: sin match, sin consent, sin notificacion al dueno.
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("el gate de menor va ANTES que el de fallecida (menor tiene prioridad)", async () => {
    const deps = makeDeps({ registrantIsMinor: true, registrantEstado: "fallecida" });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("human_review");
    expect(deps.personRepo.isMinorById).toHaveBeenCalled();
    // El gate de menor corta ANTES de resolver el estado.
    expect(deps.personRepo.getEstadoById).not.toHaveBeenCalled();
  });

  it("registrante reunida (caso ya resuelto) → human_review; NO abre consent, NO crea match, NO notifica", async () => {
    // Allow-list fail-closed: un caso 'reunida' ya esta cerrado, no debe re-auto-conectar
    // ni re-notificar a una familia cuyo caso ya se resolvio.
    const deps = makeDeps({ registrantEstado: "reunida" });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("human_review");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("registrante a_salvo (caso ya resuelto) → human_review; NO abre consent, NO crea match, NO notifica", async () => {
    // Mismo razonamiento que 'reunida': 'a_salvo' es un caso ya resuelto (guardrail #4).
    const deps = makeDeps({ registrantEstado: "a_salvo" });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("human_review");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("estado null (persona no encontrada) → human_review; NO abre consent, NO crea match, NO notifica (fail-closed)", async () => {
    // Allow-list fail-closed: cualquier estado no reconocido (incluido null) va a
    // revision humana, nunca auto-conecta.
    const deps = makeDeps({ registrantEstado: null });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("human_review");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

// ── Dueno no localizable → owner_unreachable ─────────────────────────────────

describe("reportRescatado — dueno no localizable (owner_unreachable, sin consent)", () => {
  it("la persona no tiene contacto dueno (getPersonContactId null) → owner_unreachable", async () => {
    const deps = makeDeps({ ownerContactId: null });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("owner_unreachable");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("el dueno no tiene canal opt_in (findChannelIdByContact null) → owner_unreachable", async () => {
    const deps = makeDeps({ ownerChannelId: null });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("owner_unreachable");
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
  });
});

// ── Auto-conexion consigo mismo → self_registered ────────────────────────────

describe("reportRescatado — self-connect (finder == dueno)", () => {
  it("si el buscador es el mismo dueno de la persona → self_registered; NO crea match ni consent", async () => {
    // El contacto resuelto del dueno coincide con el contacto del buscador.
    const deps = makeDeps({ ownerContactId: FINDER_CONTACT_ID });

    const result = await reportRescatado(deps, makeInput({ searcherContactId: FINDER_CONTACT_ID }));

    expect(result.outcome).toBe("self_registered");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

// ── Idempotencia / anti-spam ─────────────────────────────────────────────────

describe("reportRescatado — idempotencia (consent pendiente ya abierto)", () => {
  it("si ya hay una consent_session pendiente entre finder y dueno → queued sin duplicar ni re-notificar", async () => {
    const deps = makeDeps({ pendingBetween: { consentId: CONSENT_ID } });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

// ── Par YA conectado (relay activo, LOW-1) ───────────────────────────────────
//
// Si el finder y el dueño YA tienen un relay ACTIVO, la conexión ya está en curso: un
// re-reporte no debe abrir otra consent, crear otro match ni re-notificar. findPending/
// findDeclinedBetween solo ven consent_sessions; una vez aceptada (both_accepted) el par
// queda fuera de su radar, así que este chequeo (findActiveRelayBetween) cierra el hueco.

describe("reportRescatado — par YA conectado (relay activo, LOW-1)", () => {
  it("si ya hay un relay ACTIVO entre finder y dueno → queued; NO abre consent, NO crea match, NO re-notifica", async () => {
    const deps = makeDeps({ activeRelayBetween: { relayId: "f0000000-0000-4000-8000-0000000000ab" } });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
    // El guard consulta el par (finder, dueno).
    expect(deps.relayRepo.findActiveRelayBetween).toHaveBeenCalledWith(
      FINDER_CHANNEL_ID,
      OWNER_CHANNEL_ID,
    );
  });

  it("el guard de relay activo va DESPUES del de declined (un 'no' firme sigue cortando antes)", async () => {
    const deps = makeDeps({
      declinedBetween: { consentId: CONSENT_ID },
      activeRelayBetween: { relayId: "f0000000-0000-4000-8000-0000000000ab" },
    });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("declined_previously");
    expect(deps.relayRepo.findActiveRelayBetween).not.toHaveBeenCalled();
  });
});

// ── Protección del "no" bilateral (declined previo) ──────────────────────────
//
// Si el finder ya recibió un rechazo firme (state='declined') del mismo dueño, NO se
// vuelve a abrir consent ni a notificar: al que dijo "no" no se le re-pregunta por el
// otro automáticamente. findPendingBetween NO ve las sesiones 'declined', así que este
// chequeo (findDeclinedBetween) cierra el hueco. La fila declinada es siempre
// searcher→registrant; el declinante puede reabrir invirtiendo los roles.

describe("reportRescatado — protección del 'no' (declined previo entre finder y dueno)", () => {
  it("si existe un declined S→R entre finder y dueño → declined_previously; NO abre consent, NO crea match, NO notifica al dueño", async () => {
    const deps = makeDeps({ declinedBetween: { consentId: CONSENT_ID } });

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("declined_previously");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("iniciador = ex-registrante que reabre (roles REALMENTE invertidos) → findDeclinedBetween(nuevo par)=null, abre consent normalmente y notifica", async () => {
    // Modela la direccionalidad REAL de la política del owner ("el que dijo NO puede
    // reabrir"): existe una fila declined en la dirección ORIGINAL (searcher=FINDER,
    // registrant=OWNER, el dueño rechazó a este finder). Ahora el EX-REGISTRANTE (OWNER)
    // es quien INICIA un nuevo reporte: pasa a ser el searcher, y el ex-finder pasa a ser
    // el registrant/dueño de ESTE reporte (roles invertidos de verdad, no solo de nombre).
    // El fake findDeclinedBetween respeta el par de argumentos real: solo devuelve la
    // fila para el orden ORIGINAL (FINDER, OWNER); para el orden invertido (OWNER,
    // FINDER) devuelve null. Esto demuestra que la protección es direccional: con roles
    // invertidos, el consent SÍ se abre y SÍ se notifica.
    const deps = makeDeps({
      // El "dueño" resuelto para ESTE reporte es el ex-finder (roles invertidos).
      ownerContactId: FINDER_CONTACT_ID,
      ownerChannelId: FINDER_CHANNEL_ID,
    });
    deps.consentRepo.findDeclinedBetween = vi
      .fn()
      .mockImplementation(async (searcherChannelId: string, registrantChannelId: string) => {
        if (searcherChannelId === FINDER_CHANNEL_ID && registrantChannelId === OWNER_CHANNEL_ID) {
          return { consentId: CONSENT_ID };
        }
        return null;
      });

    const result = await reportRescatado(
      deps,
      makeInput({ searcherChannelId: OWNER_CHANNEL_ID, searcherContactId: OWNER_CONTACT_ID }),
    );

    expect(result.outcome).toBe("queued");
    expect(deps.consentRepo.findDeclinedBetween).toHaveBeenCalledWith(
      OWNER_CHANNEL_ID,
      FINDER_CHANNEL_ID,
    );
    expect(deps.consentRepo.openConsentSession).toHaveBeenCalled();
    expect(deps.notificationRepo.create).toHaveBeenCalledTimes(1);
  });

  it("camino normal con findDeclinedBetween=null sigue abriendo consent", async () => {
    const deps = makeDeps();

    const result = await reportRescatado(deps, makeInput());

    expect(result.outcome).toBe("queued");
    expect(deps.consentRepo.findDeclinedBetween).toHaveBeenCalledWith(
      FINDER_CHANNEL_ID,
      OWNER_CHANNEL_ID,
    );
    expect(deps.consentRepo.openConsentSession).toHaveBeenCalled();
  });
});

// ── Anti-huerfano: fallo tras abrir el consent ───────────────────────────────
//
// Si algo falla DESPUES de abrir el consent (pre-accept o notify), la sesion quedaria
// PENDIENTE y huerfana: el anti-spam (findPendingBetween) suprimiria para siempre el
// aviso al dueno. Debemos EXPIRARLA para que el reintento vuelva a avisar. El error se
// propaga (lo captura el bot -> mensaje "reintenta"), nunca cuelga a la persona.

describe("reportRescatado — anti-huerfano (expira la sesion si algo falla tras abrirla)", () => {
  it("si el pre-accept del finder lanza → expira la consent_session y propaga", async () => {
    const deps = makeDeps({ throwOn: "accept" });

    await expect(reportRescatado(deps, makeInput())).rejects.toThrow();
    expect(deps.consentRepo.markConsentExpired).toHaveBeenCalledWith(CONSENT_ID);
  });

  it("si la notificacion al dueno lanza → expira la consent_session y propaga", async () => {
    const deps = makeDeps({ throwOn: "notify" });

    await expect(reportRescatado(deps, makeInput())).rejects.toThrow();
    expect(deps.consentRepo.markConsentExpired).toHaveBeenCalledWith(CONSENT_ID);
  });

  it("si falla ANTES de abrir el consent (crear match) → propaga y NO expira (no hay huerfano)", async () => {
    const deps = makeDeps({ throwOn: "match" });

    await expect(reportRescatado(deps, makeInput())).rejects.toThrow();
    expect(deps.consentRepo.markConsentExpired).not.toHaveBeenCalled();
  });
});

// ── assertEstadoASalvoValido como gate de dominio (guardrail #4) ──────────────

describe("assertEstadoASalvoValido gate (core rule verification)", () => {
  it("intentar a_salvo sin verificacion → GuardrailError", async () => {
    const { assertEstadoASalvoValido, GuardrailError } = await import("core");
    expect(() =>
      assertEstadoASalvoValido({ estado: "a_salvo", verificacion: "sin_verificar" }),
    ).toThrow(GuardrailError);
  });

  it("a_salvo con verificacion='verificada' → no lanza (human-confirmed valid)", async () => {
    const { assertEstadoASalvoValido } = await import("core");
    expect(() =>
      assertEstadoASalvoValido({ estado: "a_salvo", verificacion: "verificada" }),
    ).not.toThrow();
  });
});
