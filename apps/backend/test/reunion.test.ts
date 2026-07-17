import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import type { PlataformaCanal } from "core";
import type {
  ChannelLinkRepo,
  ConsentRepo,
  MatchRepo,
  NotificationCreate,
  NotificationRepo,
  PersonRepo,
  RelayRepo,
  ReunionCandidate,
  ReunionConsentResult,
  ReunionParteContacto,
} from "db";
import { errorHandler } from "../src/errors.js";
import { registerReunionRoutes } from "../src/routes/reunion.js";

// Tests de las rutas de REENCUENTRO (conversion Model A -> Model B, kill del phone
// leak). Fakes PROPIOS, Fastify a mano. Datos SINTETICOS (telefonos que NO casan el
// patron venezolano que vigila guardrails-scan).
//
// CONTRATO:
//   - POST /reunion/request : el buscador inicia (Model B, sin telefono). Delega en
//     services/reunion-connect.ts. Estados: requested | minor | human_review |
//     self_registered | owner_unreachable | failed.
//   - POST /reunion/consent : LEGADO Model A (el registrante /conectar|/rechazar de
//     ANTES de esta conversion). Se mantiene por compatibilidad con filas viejas, pero
//     el intercambio final YA NO comparte telefono (defensa en profundidad): el
//     contacto real solo viaja por el reveal bilateral del relay (Slice C).
//   - NUNCA aparece un telefono en NINGUNA respuesta ni notificacion de este archivo.

const PERSON_ID = "a0000000-0000-4000-8000-000000000001";
const MATCH_ID = "b0000000-0000-4000-8000-000000000001";
const BUSCADOR_CONTACT = "c0000000-0000-4000-8000-0000000000b1";
const REGISTRANTE_CONTACT = "c0000000-0000-4000-8000-0000000000a1";
const BUSCADOR_CHANNEL = "e0000000-0000-4000-8000-0000000000b1";
const REGISTRANTE_CHANNEL = "e0000000-0000-4000-8000-0000000000a1";
const CONSENT_ID = "d0000000-0000-4000-8000-000000000001";

// Telefonos SINTETICOS que NO casan /\+58 4\d{2}.../ (scanner de guardrails).
const TEL_BUSCADOR = "tel-sintetico-buscador";
const TEL_REGISTRANTE = "tel-sintetico-registrante";

const BUSCADOR_CHANNEL_ID = { plataforma: "telegram" as PlataformaCanal, chatId: "1001" };
const REGISTRANTE_CHANNEL_ID = { plataforma: "telegram" as PlataformaCanal, chatId: "2002" };

interface Calls {
  notifications: NotificationCreate[];
  findReunionCandidateArgs: Array<{ buscadorContactId: string; personId: string }>;
  respondReunionArgs: Array<{ registranteContactId: string; decision: string }>;
  openConsentSessionArgs: Array<{
    matchId: string;
    searcherChannelId: string;
    registrantChannelId: string;
  }>;
  acceptConsentArgs: Array<{ consentId: string; party: string }>;
}

function makeCalls(): Calls {
  return {
    notifications: [],
    findReunionCandidateArgs: [],
    respondReunionArgs: [],
    openConsentSessionArgs: [],
    acceptConsentArgs: [],
  };
}

/** Fake de channelLinkRepo: resuelve el contacto/canal dueno por (plataforma, chatId). */
function makeFakeChannelLinkRepo(): ChannelLinkRepo {
  return {
    async ensureChannel() {
      throw new Error("no usado en estos tests");
    },
    async findContactByChannel(_plataforma, chatId) {
      if (chatId === BUSCADOR_CHANNEL_ID.chatId) return BUSCADOR_CONTACT;
      if (chatId === REGISTRANTE_CHANNEL_ID.chatId) return REGISTRANTE_CONTACT;
      return null;
    },
    async findChannelIdByChannel(_plataforma, chatId) {
      if (chatId === BUSCADOR_CHANNEL_ID.chatId) return BUSCADOR_CHANNEL;
      if (chatId === REGISTRANTE_CHANNEL_ID.chatId) return REGISTRANTE_CHANNEL;
      return null;
    },
    async findChannelIdByContact(contactId) {
      if (contactId === REGISTRANTE_CONTACT) return REGISTRANTE_CHANNEL;
      if (contactId === BUSCADOR_CONTACT) return BUSCADOR_CHANNEL;
      return null;
    },
  };
}

interface MatchRepoConfig {
  candidate?: ReunionCandidate | null;
  respondResult?: ReunionConsentResult;
}

/** Fake de matchRepo: findReunionCandidate (Model B) + respondReunion (legado). */
function makeFakeMatchRepo(calls: Calls, config: MatchRepoConfig): MatchRepo {
  const candidate: ReunionCandidate | null =
    config.candidate === undefined
      ? { matchId: MATCH_ID, isMinor: false, registrantContactId: REGISTRANTE_CONTACT }
      : config.candidate;
  const respondResult: ReunionConsentResult = config.respondResult ?? { outcome: "not_found" };

  return {
    async create() {
      throw new Error("no usado en estos tests");
    },
    async listPendingWithContext() {
      return [];
    },
    async getById() {
      return null;
    },
    async setEstadoRevision() {
      return true;
    },
    async getConfirmContext() {
      return null;
    },
    async requestReunion() {
      throw new Error("no usado: /reunion/request usa findReunionCandidate (Model B)");
    },
    async respondReunion(input) {
      calls.respondReunionArgs.push(input);
      return respondResult;
    },
    async findReunionCandidate(input) {
      calls.findReunionCandidateArgs.push(input);
      return candidate;
    },
  };
}

interface PersonRepoConfig {
  estado?: string | null;
}

function makeFakePersonRepo(config: PersonRepoConfig): PersonRepo {
  const estado = config.estado === undefined ? "desaparecida" : config.estado;
  return {
    async getEstadoById() {
      return estado;
    },
  } as unknown as PersonRepo;
}

interface ConsentRepoConfig {
  pendingBetween?: { consentId: string } | null;
  /** consent_session DECLINADA previa entre buscador y registrante (protección del "no"). */
  declinedBetween?: { consentId: string } | null;
}

function makeFakeConsentRepo(calls: Calls, config: ConsentRepoConfig = {}): ConsentRepo {
  return {
    async findPendingBetween() {
      return config.pendingBetween ?? null;
    },
    async findDeclinedBetween() {
      return config.declinedBetween ?? null;
    },
    async openConsentSession(input) {
      calls.openConsentSessionArgs.push(input);
      return CONSENT_ID;
    },
    async acceptConsent(consentId, party) {
      calls.acceptConsentArgs.push({ consentId, party });
      return "accepted_one";
    },
    async markConsentExpired() {
      /* no-op */
    },
  } as unknown as ConsentRepo;
}

function makeFakeNotificationRepo(calls: Calls): NotificationRepo {
  return {
    async create(input) {
      calls.notifications.push(input);
      return {
        id: "f0000000-0000-4000-8000-000000000001",
        contact_id: input.contact_id ?? null,
        channel_id: input.channel_id ?? null,
        tipo: input.tipo,
        prioridad: input.prioridad ?? "normal",
        payload: input.payload ?? null,
        estado: "pendiente",
        created_at: "2026-01-01T00:00:00.000Z",
      };
    },
    async listPending() {
      return [];
    },
    async markSent() {
      /* no-op */
    },
    async markFailed() {
      /* no-op */
    },
  };
}

// LOW-1: guard de par ya conectado. Por defecto el par NO tiene relay activo, así que la
// auto-conexion sigue su curso normal (abre consent / notifica).
function makeFakeRelayRepo(): Pick<RelayRepo, "findActiveRelayBetween"> {
  return {
    async findActiveRelayBetween(_a, _b) {
      return null;
    },
  };
}

// FIX 3: ReunionParteContacto ya no lleva telefono (respondReunion ya no lo lee).
function parte(contactId: string, channelId: string | null): ReunionParteContacto {
  return { contactId, channelId };
}

let app: FastifyInstance;
let calls: Calls;

function buildWith(
  matchConfig: MatchRepoConfig = {},
  personConfig: PersonRepoConfig = {},
  consentConfig: ConsentRepoConfig = {},
): void {
  calls = makeCalls();
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  registerReunionRoutes(app, {
    channelLinkRepo: makeFakeChannelLinkRepo(),
    matchRepo: makeFakeMatchRepo(calls, matchConfig),
    personRepo: makeFakePersonRepo(personConfig),
    consentRepo: makeFakeConsentRepo(calls, consentConfig),
    relayRepo: makeFakeRelayRepo(),
    notificationRepo: makeFakeNotificationRepo(calls),
  });
}

afterEach(async () => {
  await app.close();
});

describe("POST /reunion/request (Model B: sin telefono)", () => {
  it("caso feliz -> 200 status:requested; abre consent, pre-acepta al buscador, notifica al registrante con codigo (sin telefono)", async () => {
    buildWith();
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "requested" });

    expect(calls.findReunionCandidateArgs).toEqual([
      { buscadorContactId: BUSCADOR_CONTACT, personId: PERSON_ID },
    ]);
    expect(calls.openConsentSessionArgs).toEqual([
      { matchId: MATCH_ID, searcherChannelId: BUSCADOR_CHANNEL, registrantChannelId: REGISTRANTE_CHANNEL },
    ]);
    expect(calls.acceptConsentArgs).toEqual([{ consentId: CONSENT_ID, party: "searcher" }]);

    // Una notificacion al registrante, con el codigo, SIN telefono de nadie.
    expect(calls.notifications).toHaveLength(1);
    const notif = calls.notifications[0];
    expect(notif?.channel_id).toBe(REGISTRANTE_CHANNEL);
    const payload = JSON.stringify(notif?.payload);
    expect(payload).toContain(CONSENT_ID);
    expect(payload.toLowerCase()).not.toContain("telefono");
    expect(payload).not.toContain(TEL_REGISTRANTE);
    expect(payload).not.toContain(TEL_BUSCADOR);
  });

  it("candidato menor -> 200 status:minor y NO notifica (gate historico del reencuentro)", async () => {
    buildWith({
      candidate: { matchId: MATCH_ID, isMinor: true, registrantContactId: REGISTRANTE_CONTACT },
    });
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "minor" });
    expect(calls.notifications).toHaveLength(0);
  });

  it("estado 'fallecida' -> 200 status:human_review; NUNCA auto-conecta (guardrail #3)", async () => {
    buildWith({}, { estado: "fallecida" });
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "human_review" });
    expect(calls.openConsentSessionArgs).toHaveLength(0);
    expect(calls.notifications).toHaveLength(0);
  });

  it("estado 'reunida' (caso ya resuelto) -> 200 status:human_review; no re-auto-conecta", async () => {
    buildWith({}, { estado: "reunida" });
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "human_review" });
  });

  it("sin match correlacionado -> 200 status:failed (generico, sin revelar nada)", async () => {
    buildWith({ candidate: null });
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "failed" });
    expect(calls.notifications).toHaveLength(0);
  });

  it("canal desconocido -> 200 status:failed sin tocar el servicio", async () => {
    buildWith();
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: { plataforma: "telegram", chatId: "9999" }, personId: PERSON_ID },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "failed" });
    expect(calls.findReunionCandidateArgs).toHaveLength(0);
  });

  it("anti-spam: ya hay consent pendiente -> 200 status:requested sin re-notificar", async () => {
    buildWith({}, {}, { pendingBetween: { consentId: CONSENT_ID } });
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "requested" });
    expect(calls.openConsentSessionArgs).toHaveLength(0);
    expect(calls.notifications).toHaveLength(0);
  });

  it("declined_previously se mapea a 'failed' sin revelar existencia", async () => {
    // Protección del "no": el registrante ya rechazó a este buscador (state='declined').
    // Por privacidad la ruta colapsa 'declined_previously' a 'failed' (igual que
    // not_found): NO revela que el registro existe ni que hubo un rechazo.
    buildWith({}, {}, { declinedBetween: { consentId: CONSENT_ID } });
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "failed" });
    expect(calls.openConsentSessionArgs).toHaveLength(0);
    expect(calls.notifications).toHaveLength(0);
  });

  it("registrante no localizable (sin contacto) -> 200 status:owner_unreachable (distinguible)", async () => {
    // La copy honesta necesita distinguir "no hay via para avisar al dueno" de un fallo
    // transitorio. No filtra correlacion: no revela a quien pertenece el registro.
    buildWith({
      candidate: { matchId: MATCH_ID, isMinor: false, registrantContactId: null },
    });
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "owner_unreachable" });
    expect(calls.openConsentSessionArgs).toHaveLength(0);
    expect(calls.notifications).toHaveLength(0);
  });

  it("buscador == registrante (self-connect) -> 200 status:self_registered (distinguible)", async () => {
    // El buscador es quien registro a la persona: se lo decimos con honestidad. No filtra
    // correlacion (ya conoce su propio registro).
    buildWith({
      candidate: { matchId: MATCH_ID, isMinor: false, registrantContactId: BUSCADOR_CONTACT },
    });
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: PERSON_ID },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "self_registered" });
    expect(calls.openConsentSessionArgs).toHaveLength(0);
    expect(calls.notifications).toHaveLength(0);
  });

  it("body invalido (personId no uuid) -> 400", async () => {
    buildWith();
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/request",
      payload: { channel: BUSCADOR_CHANNEL_ID, personId: "no-es-uuid" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /reunion/consent (LEGADO Model A: telefono ELIMINADO del intercambio)", () => {
  it("RECHAZO -> 200 status:rejected, avisa al buscador SIN compartir contacto", async () => {
    buildWith({
      respondResult: {
        outcome: "rejected",
        matchId: MATCH_ID,
        buscador: { contactId: BUSCADOR_CONTACT, channelId: BUSCADOR_CHANNEL },
      },
    });
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/reunion/consent",
      payload: { channel: REGISTRANTE_CHANNEL_ID, decision: "rechazado" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "rejected" });
    expect(calls.respondReunionArgs).toEqual([
      { registranteContactId: REGISTRANTE_CONTACT, decision: "rechazado" },
    ]);
    expect(calls.notifications).toHaveLength(1);
    expect(calls.notifications[0]?.contact_id).toBe(BUSCADOR_CONTACT);
    const payload = JSON.stringify(calls.notifications[0]?.payload);
    expect(payload).not.toContain(TEL_BUSCADOR);
    expect(payload).not.toContain(TEL_REGISTRANTE);
  });

  it("DOBLE SI -> 200 status:exchanged, avisa a ambas partes SIN NINGUN telefono (phone leak eliminado)", async () => {
    buildWith({
      respondResult: {
        outcome: "exchanged",
        matchId: MATCH_ID,
        buscador: parte(BUSCADOR_CONTACT, BUSCADOR_CHANNEL),
        registrante: parte(REGISTRANTE_CONTACT, REGISTRANTE_CHANNEL),
      },
    });
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/reunion/consent",
      payload: { channel: REGISTRANTE_CHANNEL_ID, decision: "aceptado" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "exchanged" });

    // Notifica a ambas partes, pero JAMAS con un telefono (guardrail #1). El unico
    // punto de phone-reveal quedo eliminado en esta conversion.
    expect(calls.notifications.length).toBeGreaterThan(0);
    for (const notif of calls.notifications) {
      const payload = JSON.stringify(notif.payload);
      expect(payload).not.toContain(TEL_BUSCADOR);
      expect(payload).not.toContain(TEL_REGISTRANTE);
      expect(payload.toLowerCase()).not.toContain("telefono de contacto");
    }
  });

  it("'accepted_waiting' -> 200 status:accepted_waiting y NO comparte contacto", async () => {
    buildWith({ respondResult: { outcome: "accepted_waiting", matchId: MATCH_ID } });
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/consent",
      payload: { channel: REGISTRANTE_CHANNEL_ID, decision: "aceptado" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "accepted_waiting" });
    expect(calls.notifications).toHaveLength(0);
  });

  // FIX 2 (guardrail #3): una solicitud legada 'pendiente' cuya persona ya esta
  // 'fallecida'/reunida/a_salvo jamas debe anunciar el intercambio. respondReunion
  // devuelve 'human_review' en ese caso: la ruta NO tiene un branch explicito para el
  // (cae al mismo fallback seguro que 'accepted_waiting'), asi que ni el status ni las
  // notificaciones anuncian una conexion que nunca ocurrio.
  it("'human_review' (persona fallecida) -> status seguro (NUNCA 'exchanged') y SIN notificar la conexion", async () => {
    buildWith({ respondResult: { outcome: "human_review", matchId: MATCH_ID } });
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/consent",
      payload: { channel: REGISTRANTE_CHANNEL_ID, decision: "aceptado" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toEqual({ status: "exchanged" });
    expect(calls.notifications).toHaveLength(0);
    for (const notif of calls.notifications) {
      const payload = JSON.stringify(notif.payload);
      expect(payload).not.toContain("aceptaron conectarse");
    }
  });

  it("'not_found' -> 200 status:not_found, sin notificar", async () => {
    buildWith({ respondResult: { outcome: "not_found" } });
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/consent",
      payload: { channel: REGISTRANTE_CHANNEL_ID, decision: "aceptado" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "not_found" });
    expect(calls.notifications).toHaveLength(0);
  });

  it("canal desconocido -> 200 status:not_found sin tocar el repo", async () => {
    buildWith();
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/consent",
      payload: { channel: { plataforma: "telegram", chatId: "9999" }, decision: "aceptado" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "not_found" });
    expect(calls.respondReunionArgs).toHaveLength(0);
  });

  it("decision invalida -> 400", async () => {
    buildWith();
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/reunion/consent",
      payload: { channel: REGISTRANTE_CHANNEL_ID, decision: "quiza" },
    });
    expect(res.statusCode).toBe(400);
  });
});
