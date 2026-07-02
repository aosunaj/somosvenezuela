import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import type { AliveMessage, PublicPerson } from "core";
import type {
  AliveMessagesRepo,
  MatchConfirmContext,
  MatchEstadoRevision,
  MatchRepo,
  MatchWithContext,
  NotificationCreate,
  NotificationRepo,
} from "db";
import { errorHandler } from "../src/errors.js";
import { registerMatchRoutes } from "../src/routes/matches.js";

// Tests de las rutas de REVISION HUMANA de matches (x-service-token). Fakes
// PROPIOS, Fastify a mano. Datos SINTETICOS (guardrail #5).
//
// CONTRATO 5:
//   - GET /matches/pending devuelve matches 'propuesto' con contexto, SIN PII.
//   - POST /matches/:id/confirm confirma y crea notificacion segura al buscador.
//   - confirm sin buscador -> { ok:true, notified:false } y NO notifica.
//   - POST /matches/:id/discard descarta.

const SERVICE_TOKEN = "token-de-servicio-sintetico";
const MATCH_ID = "b0000000-0000-4000-8000-000000000001";
const SEARCH_ID = "d0000000-0000-4000-8000-000000000001";
const PERSON_ID = "a0000000-0000-4000-8000-000000000001";
const CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const CHANNEL_ID = "e0000000-0000-4000-8000-000000000001";

interface Calls {
  pendingListed: number;
  estadoChanges: Array<{ id: string; estado: MatchEstadoRevision; revisadoPor?: string }>;
  notifications: NotificationCreate[];
  confirmContextFor: string[];
  markedDelivered: string[];
}

function makeCalls(): Calls {
  return {
    pendingListed: 0,
    estadoChanges: [],
    notifications: [],
    confirmContextFor: [],
    markedDelivered: [],
  };
}

/**
 * Controls whether the fake setEstadoRevision reports the transition as applied.
 * Simulates the race guard: the first concurrent confirm flips (true), a later one
 * that finds the match already reviewed does not (false). Reset per test.
 */
let flipResult = true;

/** Synthetic AliveMessage for tests (no PII). */
function makeSynthMessage(id: string, autorNombre: string, contenido: string, zona: string | null = null): AliveMessage {
  return {
    id,
    autorNombre,
    tipo: "texto",
    contenido,
    zona,
    personId: PERSON_ID,
    entregado: false,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

// Per-test pending messages — reset in each test suite that needs them.
let pendingMessages: AliveMessage[] = [];

function fakeCandidate(): PublicPerson {
  return {
    id: PERSON_ID,
    nombre: "Persona Sintetica",
    apellidos: "Apellido Ficticio",
    edad: 30,
    zona: "Zona Norte",
    descripcion: "Datos de prueba",
    foto_url: null,
    estado: "desaparecida",
    fuente: "propia",
    verificacion: "sin_verificar",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

function fakePending(): MatchWithContext {
  return {
    id: MATCH_ID,
    score: 0.87,
    metodo: "trigram",
    created_at: "2026-01-01T00:00:00.000Z",
    search: { target_nombre: "Persona Buscada", zona: "Zona Norte" },
    candidate: fakeCandidate(),
  };
}

/** confirmContext con buscador resoluble (caso "notifica"). Adulto por defecto. */
function contextWithBuscador(overrides: Partial<MatchConfirmContext> = {}): MatchConfirmContext {
  return {
    matchId: MATCH_ID,
    searchId: SEARCH_ID,
    personId: PERSON_ID,
    buscadorContactId: CONTACT_ID,
    channelId: CHANNEL_ID,
    isMinor: false,
    ...overrides,
  };
}

function makeFakeAliveMessagesRepo(calls: Calls, notifRepoRef: { repo: NotificationRepo | null }): AliveMessagesRepo {
  return {
    async create() {
      throw new Error("not used in match tests");
    },
    async getById() {
      return null;
    },
    async getPendingByPersonId() {
      return [...pendingMessages];
    },
    async markDelivered(id: string) {
      calls.markedDelivered.push(id);
    },
  };
}

function makeFakeMatchRepo(calls: Calls, confirmCtx: MatchConfirmContext | null): MatchRepo {
  return {
    async create() {
      throw new Error("no usado en estos tests");
    },
    async listPendingWithContext() {
      calls.pendingListed += 1;
      return [fakePending()];
    },
    async getById(id) {
      // El match existe si hay contexto de confirmacion resoluble (misma senal de
      // existencia que usa confirm). confirmCtx === null => match inexistente: asi
      // discard puede devolver 404, simetrico con confirm.
      if (confirmCtx === null) return null;
      return {
        id,
        search_id: SEARCH_ID,
        person_id: PERSON_ID,
        pet_id: null,
        score: 0.87,
        metodo: "trigram",
        estado_revision: "propuesto",
        revisado_por: null,
        consentimiento_buscador: "sin_solicitar",
        consentimiento_registrante: "sin_solicitar",
        reunion_estado: "inactiva",
        created_at: "2026-01-01T00:00:00.000Z",
      };
    },
    async setEstadoRevision(id, estado, revisadoPor) {
      calls.estadoChanges.push(
        revisadoPor === undefined ? { id, estado } : { id, estado, revisadoPor },
      );
      return flipResult;
    },
    async getConfirmContext(id) {
      calls.confirmContextFor.push(id);
      return confirmCtx;
    },
  };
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

let app: FastifyInstance;
let calls: Calls;

function buildWith(
  serviceToken: string | undefined,
  confirmCtx: MatchConfirmContext | null = contextWithBuscador(),
  notifRepoOverride?: NotificationRepo,
): void {
  calls = makeCalls();
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  // notifRepoRef is unused in this simplified version; the override is passed directly.
  const notifRepo = notifRepoOverride ?? makeFakeNotificationRepo(calls);
  const aliveRepo = makeFakeAliveMessagesRepo(calls, { repo: null });
  registerMatchRoutes(app, {
    matchRepo: makeFakeMatchRepo(calls, confirmCtx),
    notificationRepo: notifRepo,
    aliveMessagesRepo: aliveRepo,
    serviceToken,
  });
}

// Reset module-level shared state before EVERY test so it never leaks across tests
// (guardrail: deterministic tests). Both `pendingMessages` and `flipResult` are
// module-scoped; without this a test that sets them would poison later tests.
beforeEach(() => {
  pendingMessages = [];
  flipResult = true;
});

afterEach(async () => {
  await app.close();
});

describe("GET /matches/pending (x-service-token)", () => {
  beforeEach(async () => {
    buildWith(SERVICE_TOKEN);
    await app.ready();
  });

  it("sin token -> 401 y no lista", async () => {
    const res = await app.inject({ method: "GET", url: "/matches/pending" });
    expect(res.statusCode).toBe(401);
    expect(calls.pendingListed).toBe(0);
  });

  it("token correcto -> 200 con contexto y SIN PII de contacto", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/matches/pending",
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.matches).toHaveLength(1);
    const m = body.matches[0];
    expect(m.id).toBe(MATCH_ID);
    expect(m.score).toBeTypeOf("number");
    expect(m.search.target_nombre).toBe("Persona Buscada");
    expect(m.candidate.nombre).toBe("Persona Sintetica");
    // GUARDRAIL #1: jamas contact_id/telefono ni el id de contacto sintetico.
    expect(res.payload).not.toContain("contact_id");
    expect(res.payload).not.toContain("buscador_contact_id");
    expect(res.payload).not.toContain("telefono");
    expect(res.payload).not.toContain(CONTACT_ID);
  });
});

describe("POST /matches/:id/confirm (x-service-token)", () => {
  it("sin token -> 401 y no confirma ni notifica", async () => {
    buildWith(SERVICE_TOKEN);
    await app.ready();
    const res = await app.inject({ method: "POST", url: `/matches/${MATCH_ID}/confirm` });
    expect(res.statusCode).toBe(401);
    expect(calls.estadoChanges).toHaveLength(0);
    expect(calls.notifications).toHaveLength(0);
  });

  it("con buscador -> confirma y crea notificacion SEGURA (sin PII de la otra parte)", async () => {
    buildWith(SERVICE_TOKEN);
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
      payload: { revisado_por: "operador-1" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    // Estado pasa a 'confirmado' con el revisor registrado.
    expect(calls.estadoChanges).toEqual([
      { id: MATCH_ID, estado: "confirmado", revisadoPor: "operador-1" },
    ]);

    // Se crea UNA notificacion dirigida al buscador, prioridad alta, tipo match.
    expect(calls.notifications).toHaveLength(1);
    const notif = calls.notifications[0];
    expect(notif?.contact_id).toBe(CONTACT_ID);
    expect(notif?.channel_id).toBe(CHANNEL_ID);
    expect(notif?.tipo).toBe("match");
    expect(notif?.prioridad).toBe("alta");

    // El payload es un mensaje humano + ids internos; SIN datos de la otra persona.
    const payload = JSON.stringify(notif?.payload);
    expect(payload).toContain("coincidencia");
    expect(payload).toContain(MATCH_ID);
    expect(payload).not.toContain("telefono");
    expect(payload).not.toContain("Persona Sintetica");
    expect(payload).not.toContain("Apellido Ficticio");
  });

  it("sin buscador -> confirma pero responde { ok:true, notified:false } y NO notifica", async () => {
    const ctxSinBuscador: MatchConfirmContext = {
      matchId: MATCH_ID,
      searchId: SEARCH_ID,
      personId: PERSON_ID,
      buscadorContactId: null,
      channelId: null,
      isMinor: false,
    };
    buildWith(SERVICE_TOKEN, ctxSinBuscador);
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, notified: false });
    expect(calls.estadoChanges).toEqual([{ id: MATCH_ID, estado: "confirmado" }]);
    expect(calls.notifications).toHaveLength(0);
  });

  it("match inexistente (getConfirmContext null) -> 404 y no confirma ni notifica", async () => {
    buildWith(SERVICE_TOKEN, null);
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(404);
    expect(calls.estadoChanges).toHaveLength(0);
    expect(calls.notifications).toHaveLength(0);
  });
});

describe("POST /matches/:id/discard (x-service-token)", () => {
  beforeEach(async () => {
    buildWith(SERVICE_TOKEN);
    await app.ready();
  });

  it("sin token -> 401 y no descarta", async () => {
    const res = await app.inject({ method: "POST", url: `/matches/${MATCH_ID}/discard` });
    expect(res.statusCode).toBe(401);
    expect(calls.estadoChanges).toHaveLength(0);
  });

  it("token correcto -> 200 { ok:true } y marca descartado", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/discard`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(calls.estadoChanges).toEqual([{ id: MATCH_ID, estado: "descartado" }]);
  });

  it("id invalido -> 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/matches/no-es-uuid/discard",
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(400);
    expect(calls.estadoChanges).toHaveLength(0);
  });

  it("match inexistente (getById null) -> 404 y no descarta", async () => {
    // Simetria con confirm: descartar un id que no existe NO es un 200 silencioso.
    buildWith(SERVICE_TOKEN, null);
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/discard`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(404);
    expect(calls.estadoChanges).toHaveLength(0);
  });
});

describe("sin serviceToken configurado", () => {
  beforeEach(async () => {
    buildWith(undefined);
    await app.ready();
  });

  it("GET pending responde 401 aunque se envie cualquier token", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/matches/pending",
      headers: { "x-service-token": "cualquier-cosa" },
    });
    expect(res.statusCode).toBe(401);
  });
});

// ── Slice 2: entrega async de mensajes "estoy vivo" al confirmar ─────────────
//
// RED → GREEN. All tests below fail until:
//   1. aliveMessagesRepo is added to MatchesDeps + registerMatchRoutes.
//   2. The delivery block is added in the confirm handler.
//   3. tipoNotificacionSchema includes "mensaje_entregado".
//   4. notificationViewSchema in notifications.ts includes "mensaje_entregado".
//
// Guardrail: payload.mensaje carries ONLY the author's self-authored content
// + internal ids. Never the buscador's phone or contact_id.

const MSG_A_ID = "a1000000-0000-4000-8000-000000000001";
const MSG_B_ID = "a1000000-0000-4000-8000-000000000002";

describe("POST /matches/:id/confirm — Slice 2 entrega de mensajes estoy-vivo", () => {
  beforeEach(() => {
    pendingMessages = [];
  });

  it("buscador + 2 mensajes pendientes -> 3 notificaciones (1 match + 2 mensaje_entregado), ambos marcados", async () => {
    pendingMessages = [
      makeSynthMessage(MSG_A_ID, "Ana Lopez", "estoy bien, refugio norte"),
      makeSynthMessage(MSG_B_ID, "Ana Lopez", "pasamos la noche bien", "Zona B"),
    ];
    buildWith(SERVICE_TOKEN);
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    // 1 match notification + 2 mensaje_entregado.
    expect(calls.notifications).toHaveLength(3);

    const matchNotif = calls.notifications.find((n) => n.tipo === "match");
    expect(matchNotif).toBeDefined();

    const deliveryNotifs = calls.notifications.filter((n) => n.tipo === "mensaje_entregado");
    expect(deliveryNotifs).toHaveLength(2);

    // Each delivery notification contains the author's content.
    const payloadA = JSON.stringify(deliveryNotifs[0]?.payload);
    const payloadB = JSON.stringify(deliveryNotifs[1]?.payload);
    expect(payloadA).toContain("Ana Lopez");
    expect(payloadA).toContain("estoy bien, refugio norte");
    expect(payloadB).toContain("Ana Lopez");
    expect(payloadB).toContain("pasamos la noche bien");

    // Both messages are marked delivered.
    expect(calls.markedDelivered).toHaveLength(2);
    expect(calls.markedDelivered).toContain(MSG_A_ID);
    expect(calls.markedDelivered).toContain(MSG_B_ID);
  });

  it("buscador + 0 mensajes pendientes -> 1 notificacion (match), markedDelivered vacio", async () => {
    pendingMessages = [];
    buildWith(SERVICE_TOKEN);
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(calls.notifications).toHaveLength(1);
    expect(calls.notifications[0]?.tipo).toBe("match");
    expect(calls.markedDelivered).toHaveLength(0);
  });

  it("sin buscador -> early return {ok:true, notified:false}, 0 notificaciones, markedDelivered vacio", async () => {
    pendingMessages = [
      makeSynthMessage(MSG_A_ID, "Ana Lopez", "estoy bien, refugio norte"),
    ];
    const ctxSinBuscador: MatchConfirmContext = {
      matchId: MATCH_ID,
      searchId: SEARCH_ID,
      personId: PERSON_ID,
      buscadorContactId: null,
      channelId: null,
      isMinor: false,
    };
    buildWith(SERVICE_TOKEN, ctxSinBuscador);
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, notified: false });
    expect(calls.notifications).toHaveLength(0);
    expect(calls.markedDelivered).toHaveLength(0);
  });

  it("best-effort: fallo en 1ra notif mensaje_entregado no aborta confirm, mensaje fallido NO marcado, el otro SI", async () => {
    pendingMessages = [
      makeSynthMessage(MSG_A_ID, "Ana Lopez", "primer mensaje"),
      makeSynthMessage(MSG_B_ID, "Ana Lopez", "segundo mensaje"),
    ];

    let notifCallCount = 0;
    // NotificationRepo fake that rejects on the 1st mensaje_entregado create.
    const failingNotifRepo: NotificationRepo = {
      async create(input) {
        notifCallCount++;
        // First call is the "match" notification (succeeds). Second and beyond are
        // mensaje_entregado. Reject the first mensaje_entregado (2nd overall call).
        if (input.tipo === "mensaje_entregado" && notifCallCount === 2) {
          throw new Error("transient DB error (synthetic)");
        }
        calls.notifications.push(input);
        return {
          id: `notif-${notifCallCount}`,
          contact_id: input.contact_id ?? null,
          channel_id: input.channel_id ?? null,
          tipo: input.tipo,
          prioridad: input.prioridad ?? "normal",
          payload: input.payload ?? null,
          estado: "pendiente" as const,
          created_at: "2026-01-01T00:00:00.000Z",
        };
      },
      async listPending() { return []; },
      async markSent() { /* no-op */ },
      async markFailed() { /* no-op */ },
    };

    buildWith(SERVICE_TOKEN, contextWithBuscador(), failingNotifRepo);
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });

    // Confirm still returns ok (best-effort delivery does not abort).
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    // The failed message was NOT marked delivered (notification create failed first).
    expect(calls.markedDelivered).not.toContain(MSG_A_ID);
    // The second message was successfully delivered + marked.
    expect(calls.markedDelivered).toContain(MSG_B_ID);
  });

  it("guardrail PII: NINGUN payload entregado contiene el CONTACT_ID del buscador", async () => {
    pendingMessages = [
      makeSynthMessage(MSG_A_ID, "Ana Lopez", "estoy bien, refugio norte"),
      makeSynthMessage(MSG_B_ID, "Ana Lopez", "pasamos la noche bien", "Zona B"),
    ];
    buildWith(SERVICE_TOKEN);
    await app.ready();

    await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });

    // STRENGTHENED: assert the FULL delivered payload of EVERY notification created
    // (match + all mensaje_entregado) never carries the searcher's contact id nor a
    // phone-like substring (guardrail #1: payload only self-authored content + ids).
    expect(calls.notifications.length).toBeGreaterThan(0);
    for (const notif of calls.notifications) {
      const payloadStr = JSON.stringify(notif.payload);
      expect(payloadStr).not.toContain(CONTACT_ID);
      expect(payloadStr).not.toContain(CHANNEL_ID);
      expect(payloadStr).not.toMatch(/\+58\s*4\d{9}/);
    }
    // And the searcher's contact id must never appear inside a payload body, even
    // though it is (legitimately) the notification's routing contact_id field.
    const deliveryNotifs = calls.notifications.filter((n) => n.tipo === "mensaje_entregado");
    expect(deliveryNotifs).toHaveLength(2);
    for (const notif of deliveryNotifs) {
      expect(JSON.stringify(notif.payload)).not.toContain(CONTACT_ID);
    }
  });

  // ── Change 1: minors gate (Option B — redacted notice) ─────────────────────
  //
  // GUARDRAIL #2 (antitrata): when the searched person is a MINOR, delivery MUST
  // NOT include the zona nor the message content/audio. Instead it delivers a
  // REDACTED notice that routes the searcher to a verified entity.

  it("ADULTO -> entrega COMPLETA: contenido y zona del mensaje llegan al buscador", async () => {
    pendingMessages = [
      makeSynthMessage(MSG_A_ID, "Ana Lopez", "estoy bien, refugio norte", "Zona Secreta Norte"),
    ];
    buildWith(SERVICE_TOKEN, contextWithBuscador({ isMinor: false }));
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);

    const deliveryNotifs = calls.notifications.filter((n) => n.tipo === "mensaje_entregado");
    expect(deliveryNotifs).toHaveLength(1);
    const payloadStr = JSON.stringify(deliveryNotifs[0]?.payload);
    // Adult: full delivery — author name, content and zona are all present.
    expect(payloadStr).toContain("Ana Lopez");
    expect(payloadStr).toContain("estoy bien, refugio norte");
    expect(payloadStr).toContain("Zona Secreta Norte");
    expect(calls.markedDelivered).toContain(MSG_A_ID);
  });

  it("MENOR -> entrega REDACTADA: sin zona, sin contenido; deriva a entidad verificada; mensaje marcado", async () => {
    pendingMessages = [
      makeSynthMessage(MSG_A_ID, "Ana Lopez", "estoy en el sotano del edificio 7", "Zona Secreta Norte"),
    ];
    buildWith(SERVICE_TOKEN, contextWithBuscador({ isMinor: true }));
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);

    const deliveryNotifs = calls.notifications.filter((n) => n.tipo === "mensaje_entregado");
    expect(deliveryNotifs).toHaveLength(1);
    const payloadStr = JSON.stringify(deliveryNotifs[0]?.payload);
    // GUARDRAIL #2: the minor's zona and message content NEVER reach the searcher.
    expect(payloadStr).not.toContain("Zona Secreta Norte");
    expect(payloadStr).not.toContain("estoy en el sotano del edificio 7");
    expect(payloadStr).not.toContain("Ana Lopez");
    // Redacted notice routes to a verified entity.
    expect(payloadStr).toContain("entidad verificada");
    // The message is still marked delivered (it was handled).
    expect(calls.markedDelivered).toContain(MSG_A_ID);
  });

  // ── Fix 2: exactly-once delivery under concurrent confirm ──────────────────
  //
  // Two concurrent confirms of the same match: only the FIRST flips the state and
  // delivers. The second (flipResult=false, the guard found it already reviewed)
  // must NOT re-notify nor re-deliver.

  it("confirm concurrente: la 2da confirmacion (flip=false) NO re-notifica ni re-entrega", async () => {
    pendingMessages = [
      makeSynthMessage(MSG_A_ID, "Ana Lopez", "estoy bien"),
    ];
    // Simulate losing the race: the state guard reports 0 rows flipped.
    flipResult = false;
    buildWith(SERVICE_TOKEN);
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    // Still a success (the match is confirmed), but delivery already happened.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    // No notifications and no deliveries from the losing confirm.
    expect(calls.notifications).toHaveLength(0);
    expect(calls.markedDelivered).toHaveLength(0);
  });

  it("confirm ganador (flip=true) entrega match + mensaje exactamente una vez", async () => {
    pendingMessages = [
      makeSynthMessage(MSG_A_ID, "Ana Lopez", "estoy bien"),
    ];
    flipResult = true;
    buildWith(SERVICE_TOKEN);
    await app.ready();

    await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });
    // 1 match + 1 mensaje_entregado; the single message is marked exactly once.
    expect(calls.notifications).toHaveLength(2);
    expect(calls.markedDelivered).toEqual([MSG_A_ID]);
  });

  // ── Issue #16: idempotencia a nivel de mensaje (unique_violation) ──────────
  //
  // Dos matches distintos hacia la misma persona confirmados casi a la vez,
  // resueltos al MISMO buscador: ambos flujos leen el mensaje pendiente y ambos
  // intentan encolar la MISMA notificación. El índice único parcial (migración
  // 0012) hace que el 2do INSERT choque con unique_violation (23505). El backend
  // lo trata como "ya encolado": NO es un fallo, marca el mensaje igual y el
  // confirm responde ok. Así el mismo aviso no llega dos veces al buscador.

  it("idempotencia #16: unique_violation (23505) al crear la notif -> duplicado tratado como ok, mensaje marcado, confirm ok", async () => {
    pendingMessages = [makeSynthMessage(MSG_A_ID, "Ana Lopez", "estoy bien")];

    // NotificationRepo fake: el aviso 'match' pasa; el 'mensaje_entregado' lanza un
    // unique_violation de Postgres (code 23505), simulando la carrera concurrente.
    const dupNotifRepo: NotificationRepo = {
      async create(input) {
        if (input.tipo === "mensaje_entregado") {
          throw Object.assign(new Error("duplicate key value (synthetic)"), {
            code: "23505",
          });
        }
        calls.notifications.push(input);
        return {
          id: "notif-match",
          contact_id: input.contact_id ?? null,
          channel_id: input.channel_id ?? null,
          tipo: input.tipo,
          prioridad: input.prioridad ?? "normal",
          payload: input.payload ?? null,
          estado: "pendiente" as const,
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

    buildWith(SERVICE_TOKEN, contextWithBuscador(), dupNotifRepo);
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: `/matches/${MATCH_ID}/confirm`,
      headers: { "x-service-token": SERVICE_TOKEN },
    });

    // El confirm sigue siendo ok: el duplicado no aborta nada ni propaga la excepción.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    // Idempotencia: un duplicado (otro flujo ya lo encoló) marca el mensaje igual,
    // para que el sweep no lo reintente para siempre.
    expect(calls.markedDelivered).toContain(MSG_A_ID);
  });
});
