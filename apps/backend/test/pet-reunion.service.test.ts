import { describe, expect, it, vi } from "vitest";
import { connectFoundPet, type ConnectFoundPetDeps } from "../src/services/pet-reunion.js";

// Tests del servicio connectFoundPet (Slice 2 de mascotas): conexion AUTOMATICA sin
// telefono entre quien ENCONTRO una mascota (finder) y su DUENO (registrante). Espeja
// el Model B de personas (consent_sessions + relay), SIN cola de operador, SIN gate de
// menor (las mascotas no tienen edad/minors) y SIN revelar contacto (solo un codigo de
// consulta viaja al dueno). Datos SINTETICOS (guardrail #1).

const PET_ID = "b0000000-0000-4000-8000-000000000001";
const FINDER_CHANNEL_ID = "e0000000-0000-4000-8000-00000000000f";
const FINDER_CONTACT_ID = "c0000000-0000-4000-8000-00000000000f";
const OWNER_CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const OWNER_CHANNEL_ID = "e0000000-0000-4000-8000-000000000001";
const MATCH_ID = "a0000000-0000-4000-8000-000000000001";
const CONSENT_ID = "d0000000-0000-4000-8000-000000000001";

const FINDER_CHANNEL = { plataforma: "telegram", chatId: "tg-finder" } as const;

/** Deps con spies; overrides para forzar cada rama del contrato. */
function makeDeps(overrides: {
  ownerContactId?: string | null;
  ownerChannelId?: string | null;
  finderContactId?: string;
  throwOn?: "match" | "consent" | "accept" | "notify";
  /** consent_session PENDIENTE existente entre finder y dueno (anti-spam FIX 4). */
  pendingBetween?: { consentId: string } | null;
  /** consent_session DECLINADA previa entre finder y dueno (protección del "no"). */
  declinedBetween?: { consentId: string } | null;
  /** relay ACTIVO existente entre finder y dueno (par ya conectado, LOW-1). */
  activeRelayBetween?: { relayId: string } | null;
} = {}): ConnectFoundPetDeps {
  const ownerContactId =
    overrides.ownerContactId === undefined ? OWNER_CONTACT_ID : overrides.ownerContactId;
  const ownerChannelId =
    overrides.ownerChannelId === undefined ? OWNER_CHANNEL_ID : overrides.ownerChannelId;
  const finderContactId = overrides.finderContactId ?? FINDER_CONTACT_ID;

  return {
    channelLinkRepo: {
      ensureChannel: vi
        .fn()
        .mockResolvedValue({ contactId: finderContactId, channelId: FINDER_CHANNEL_ID }),
      findChannelIdByContact: vi.fn().mockResolvedValue(ownerChannelId),
    },
    secureDeleteRepo: {
      getPetContactId: vi.fn().mockResolvedValue(ownerContactId),
    },
    matchRepo: {
      create: vi.fn().mockImplementation(async () => {
        if (overrides.throwOn === "match") throw new Error("db caido (sintetico)");
        return { id: MATCH_ID };
      }),
    },
    consentRepo: {
      // Anti-spam (FIX 4): sin sesion pendiente previa por defecto.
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
  } as unknown as ConnectFoundPetDeps;
}

describe("connectFoundPet — camino feliz (requested)", () => {
  it("crea el match (pet_id, search_id null), abre consent, pre-acepta al finder y notifica al dueno", async () => {
    const deps = makeDeps();

    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });

    expect(result.status).toBe("requested");

    // Match con pet_id y search_id null (NO se persiste una busqueda ficticia).
    expect(deps.matchRepo.create).toHaveBeenCalledWith({
      pet_id: PET_ID,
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

    // PRE-ACEPTA al finder: solo el DUENO debera /aceptar.
    expect(deps.consentRepo.acceptConsent).toHaveBeenCalledWith(CONSENT_ID, "searcher");

    // Notifica SOLO al dueno, alta prioridad, con el codigo de consulta y SIN PII.
    expect(deps.notificationRepo.create).toHaveBeenCalledTimes(1);
    const notif = (deps.notificationRepo.create as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(notif.channel_id).toBe(OWNER_CHANNEL_ID);
    expect(notif.prioridad).toBe("alta");
    const mensaje = String((notif.payload as { mensaje: string }).mensaje);
    expect(mensaje).toContain(CONSENT_ID);
    expect(mensaje.toLowerCase()).not.toContain("telefono");
    expect(mensaje.toLowerCase()).not.toContain(FINDER_CHANNEL.chatId);
  });
});

describe("connectFoundPet — dueno no localizable (unavailable)", () => {
  it("devuelve unavailable si la mascota no tiene contacto dueno", async () => {
    const deps = makeDeps({ ownerContactId: null });
    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });
    expect(result.status).toBe("unavailable");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("devuelve unavailable si el dueno no tiene un canal opt_in para notificar", async () => {
    const deps = makeDeps({ ownerChannelId: null });
    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });
    expect(result.status).toBe("unavailable");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
  });

  it("devuelve unavailable si el finder es el mismo dueno (auto-conexion)", async () => {
    const deps = makeDeps({ finderContactId: OWNER_CONTACT_ID });
    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });
    expect(result.status).toBe("unavailable");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });
});

describe("connectFoundPet — anti-spam / idempotencia (FIX 4)", () => {
  it("si ya hay una consent_session pendiente entre finder y dueno, NO crea otra ni re-notifica", async () => {
    const deps = makeDeps({ pendingBetween: { consentId: CONSENT_ID } });

    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });

    // La conexion ya estaba solicitada: devolvemos 'requested' sin duplicar nada.
    expect(result.status).toBe("requested");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("dos connectFoundPet rapidos para el mismo finder+dueno -> EXACTAMENTE una notificacion", async () => {
    const deps = makeDeps();
    // findPendingBetween: null la primera vez (no hay sesion), la sesion recien
    // abierta la segunda vez (simula el estado tras la primera llamada).
    let opened = false;
    (deps.consentRepo.findPendingBetween as ReturnType<typeof vi.fn>).mockImplementation(
      async () => (opened ? { consentId: CONSENT_ID } : null),
    );
    (deps.consentRepo.openConsentSession as ReturnType<typeof vi.fn>).mockImplementation(
      async () => {
        opened = true;
        return CONSENT_ID;
      },
    );

    const first = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });
    const second = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });

    expect(first.status).toBe("requested");
    expect(second.status).toBe("requested");
    // Solo la PRIMERA llamada abre sesion, crea match y notifica al dueno.
    expect(deps.notificationRepo.create).toHaveBeenCalledTimes(1);
    expect(deps.matchRepo.create).toHaveBeenCalledTimes(1);
  });
});

describe("connectFoundPet — protección del 'no' (declined previo entre finder y dueno)", () => {
  it("si existe un declined entre finder y dueño → declined_previously; NO abre consent ni re-notifica", async () => {
    const deps = makeDeps({ declinedBetween: { consentId: CONSENT_ID } });

    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });

    expect(result.status).toBe("declined_previously");
    expect(deps.matchRepo.create).not.toHaveBeenCalled();
    expect(deps.consentRepo.openConsentSession).not.toHaveBeenCalled();
    expect(deps.notificationRepo.create).not.toHaveBeenCalled();
  });

  it("declined ausente → sigue el camino 'requested' normal", async () => {
    const deps = makeDeps();

    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });

    expect(result.status).toBe("requested");
    expect(deps.consentRepo.findDeclinedBetween).toHaveBeenCalledWith(
      FINDER_CHANNEL_ID,
      OWNER_CHANNEL_ID,
    );
    expect(deps.consentRepo.openConsentSession).toHaveBeenCalled();
  });
});

describe("connectFoundPet — re-reporte de un par YA conectado (relay activo, LOW-1)", () => {
  it("si ya hay un relay ACTIVO entre finder y dueno → requested; NO abre consent, NO crea match, NO re-notifica", async () => {
    const deps = makeDeps({ activeRelayBetween: { relayId: "f0000000-0000-4000-8000-0000000000ab" } });

    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });

    // La conexion ya esta viva: outcome idempotente 'requested', sin duplicar nada.
    expect(result.status).toBe("requested");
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
    // Par con declined previo Y relay activo: gana la protección del "no" (declined_previously).
    const deps = makeDeps({
      declinedBetween: { consentId: CONSENT_ID },
      activeRelayBetween: { relayId: "f0000000-0000-4000-8000-0000000000ab" },
    });

    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });

    expect(result.status).toBe("declined_previously");
    // El declined corta antes: el guard de relay ni siquiera se consulta.
    expect(deps.relayRepo.findActiveRelayBetween).not.toHaveBeenCalled();
  });
});

describe("connectFoundPet — fallo (failed)", () => {
  it("devuelve failed si un repo lanza (nunca propaga la excepcion)", async () => {
    const deps = makeDeps({ throwOn: "match" });
    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });
    expect(result.status).toBe("failed");
    // Falla ANTES de abrir el consent: no hay sesion huerfana que limpiar.
    expect(deps.consentRepo.markConsentExpired).not.toHaveBeenCalled();
  });

  it("devuelve failed si la notificacion al dueno lanza", async () => {
    const deps = makeDeps({ throwOn: "notify" });
    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });
    expect(result.status).toBe("failed");
  });

  // Anti-huerfano: si algo falla DESPUES de abrir el consent (accept/notify), la sesion
  // pendiente quedaria huerfana y el anti-spam (findPendingBetween) suprimiria el aviso al
  // dueno para siempre. Debemos expirarla para que el reintento vuelva a avisar.
  it("expira la consent_session huerfana si la notificacion lanza tras abrir el consent", async () => {
    const deps = makeDeps({ throwOn: "notify" });
    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });
    expect(result.status).toBe("failed");
    expect(deps.consentRepo.markConsentExpired).toHaveBeenCalledWith(CONSENT_ID);
  });

  it("expira la consent_session huerfana si el pre-accept del finder lanza", async () => {
    const deps = makeDeps({ throwOn: "accept" });
    const result = await connectFoundPet(deps, { petId: PET_ID, finderChannel: FINDER_CHANNEL });
    expect(result.status).toBe("failed");
    expect(deps.consentRepo.markConsentExpired).toHaveBeenCalledWith(CONSENT_ID);
  });
});
