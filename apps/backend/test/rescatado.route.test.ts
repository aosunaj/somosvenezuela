import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { errorHandler } from "../src/errors.js";
import {
  registerRescatadoRoutes,
  type RescatadoRouteDeps,
} from "../src/routes/rescatado.js";

// Tests de ruta POST /rescatado (rama ENCONTRADOR de persona).
//
// CONTRATO: el cliente envia { personId, channel: { plataforma, chatId } } y la ruta
// resuelve searcherChannelId + searcherContactId server-side. El servicio resuelve al
// DUENO desde la persona y auto-conecta por consentimiento bilateral (Model B).
//
// PRIVACIDAD: ninguna respuesta expone PII. La ruta delega en reportRescatado() con
// fake deps.

const SYNTH_PERSON_ID = "cccccccc-0000-4000-8000-000000000003";
const SYNTH_REGISTRANT_CHANNEL = "bbbbbbbb-0000-4000-8000-000000000002";
const SYNTH_SEARCHER_CHANNEL = "aaaaaaaa-0000-4000-8000-000000000001";
const SYNTH_SEARCHER_CONTACT = "ffffffff-0000-4000-8000-000000000006";
const SYNTH_OWNER_CONTACT = "c0000000-0000-4000-8000-000000000001";
const SYNTH_CONSENT_ID = "eeeeeeee-0000-4000-8000-000000000005";
const SYNTH_MATCH_ID = "a0000000-0000-4000-8000-000000000009";
// Secreto compartido bot<->backend (Modelo B). El test lo inyecta en deps y lo
// envia en el header x-bot-secret de las requests que deben llegar al handler.
const BOT_SECRET = "test-bot-secret";
const BOT_HEADERS = { "x-bot-secret": BOT_SECRET };

function makeFakeDeps(
  registrantIsMinor = false,
  registrantEstado = "desaparecida",
  declinedBetween: { consentId: string } | null = null,
): RescatadoRouteDeps {
  return {
    botSecret: BOT_SECRET,
    personRepo: {
      async isMinorById(_id) {
        return registrantIsMinor;
      },
      // Estado resuelto server-side (gate de fallecida). Default no-fallecida → auto-conecta.
      async getEstadoById(_id) {
        return registrantEstado;
      },
    },
    searchRepo: {
      async isMinorByContactId(_id) {
        return false;
      },
    },
    secureDeleteRepo: {
      // El dueno de la persona resuelve a un contacto (distinto del buscador).
      async getPersonContactId(_id) {
        return SYNTH_OWNER_CONTACT;
      },
    },
    matchRepo: {
      async create(_input) {
        return {
          id: SYNTH_MATCH_ID,
          search_id: null,
          person_id: SYNTH_PERSON_ID,
          pet_id: null,
          score: 1,
          metodo: "exacto",
          estado_revision: "propuesto",
          revisado_por: null,
          consentimiento_buscador: "sin_solicitar",
          consentimiento_registrante: "sin_solicitar",
          reunion_estado: "inactiva",
          created_at: "2026-01-01T00:00:00.000Z",
        };
      },
    },
    consentRepo: {
      async findPendingBetween(_s, _r) {
        return null;
      },
      async findDeclinedBetween(_s, _r) {
        return declinedBetween;
      },
      async openConsentSession(_input) {
        return SYNTH_CONSENT_ID;
      },
      async acceptConsent(_id, _party) {
        return "accepted_one";
      },
      async markConsentExpired(_id) {},
    },
    relayRepo: {
      // LOW-1: par no conectado por defecto (sin relay activo previo).
      async findActiveRelayBetween(_a, _b) {
        return null;
      },
    },
    notificationRepo: {
      async create(_input) {},
      async listPending() {
        return [];
      },
      async markSent() {},
      async markFailed() {},
    },
    channelLinkRepo: {
      // El buscador siempre resuelve a un canal + contacto adulto por defecto.
      async findChannelIdByChannel(_p, _c) {
        return SYNTH_SEARCHER_CHANNEL;
      },
      async findContactByChannel(_p, _c) {
        return SYNTH_SEARCHER_CONTACT;
      },
      // El canal preferente del dueno (registrante).
      async findChannelIdByContact(_contactId) {
        return SYNTH_REGISTRANT_CHANNEL;
      },
    },
  } as unknown as RescatadoRouteDeps;
}

let app: FastifyInstance;

async function buildApp(deps: RescatadoRouteDeps): Promise<void> {
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  registerRescatadoRoutes(app, deps);
  await app.ready();
}

afterEach(async () => {
  if (app) await app.close();
});

describe("POST /rescatado — ruta", () => {
  beforeEach(async () => {
    await buildApp(makeFakeDeps(false));
  });

  it("401 si falta el header x-bot-secret (Modelo B, fail-closed)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
      // sin header x-bot-secret
    });

    expect(res.statusCode).toBe(401);
  });

  it("200 con body valido (queued — auto-conexion abierta)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
    });

    expect(res.statusCode).toBe(200);
    // M1: la ruta NUNCA expone consentSessionId al searcher que llama (invariante:
    // el consent_id solo llega al registrante, vía notificación interna). El servicio
    // sigue devolviéndolo (ver rescatado.service.test.ts) para uso interno; la ruta
    // no lo serializa.
    expect(res.json()).toEqual({ ok: true, outcome: "queued" });
  });

  it("400 si falta personId", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      payload: {
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it("400 si personId no es UUID valido", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      payload: {
        personId: "not-a-uuid",
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it("400 si falta channel (contrato by-channel)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      payload: {
        personId: SYNTH_PERSON_ID,
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it("400 si se envia el contrato viejo searcherChannelId (rechazado por .strict())", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-100" },
        searcherChannelId: SYNTH_SEARCHER_CHANNEL,
      },
    });

    expect(res.statusCode).toBe(400);
  });
});

describe("POST /rescatado — outcome human_review", () => {
  it("200 con outcome='human_review' cuando registrante es menor", async () => {
    await buildApp(makeFakeDeps(true)); // registrantIsMinor=true

    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { ok: boolean; outcome: string };
    expect(body.ok).toBe(true);
    expect(body.outcome).toBe("human_review");
  });

  it("200 con outcome='human_review' cuando el registrante esta fallecido (gate resuelto server-side)", async () => {
    // El bot solo manda { personId, channel }; el estado 'fallecida' se resuelve dentro
    // del backend (personRepo.getEstadoById). Guardrail #3: un fallecido nunca auto-conecta.
    await buildApp(makeFakeDeps(false, "fallecida"));

    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { ok: boolean; outcome: string };
    expect(body.ok).toBe(true);
    expect(body.outcome).toBe("human_review");
  });
});

describe("POST /rescatado — outcomes self_registered y owner_unreachable", () => {
  // FIX (judgment-day, fold LOW): estos dos outcomes solo estaban cubiertos a nivel de
  // servicio (rescatado.service.test.ts); faltaba la aserción HTTP de que la RUTA los
  // serializa tal cual (mirroring reunion.test.ts, que ya cubre ambos casos).

  it("200 con outcome='self_registered' cuando el buscador es el mismo dueno que registro a la persona", async () => {
    const deps = makeFakeDeps(false);
    // El contacto del buscador resuelve al MISMO contacto que el dueno de la persona.
    deps.channelLinkRepo.findContactByChannel = async () => SYNTH_OWNER_CONTACT;
    await buildApp(deps);

    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, outcome: "self_registered" });
  });

  it("200 con outcome='owner_unreachable' cuando el dueno de la persona no tiene contacto resuelto", async () => {
    const deps = makeFakeDeps(false);
    // El dueno de la persona no resuelve a ningun contacto (sin via para avisarle).
    deps.secureDeleteRepo.getPersonContactId = async () => null;
    await buildApp(deps);

    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, outcome: "owner_unreachable" });
  });
});

describe("POST /rescatado — outcome declined_previously (cierre del oráculo de correlación)", () => {
  // FIX HIGH: findDeclinedBetween bloquea por PAR DE CANALES, no por registro. Un
  // dueño con varios registros (persona/mascota) resuelve al MISMO ownerChannelId. Si
  // la ruta serializara 'declined_previously' de forma distinguible, un finder
  // rechazado una vez por un dueño podría reportar OTRO registro y, al recibir el
  // mismo outcome distinguible al instante, inferir que ambos registros pertenecen al
  // mismo dueño/familia — una fuga antitrata. Por eso la RUTA enmascara
  // 'declined_previously' como 'queued' (el servicio interno lo sigue devolviendo tal
  // cual; ver rescatado.service.test.ts). El requisito es indistinguibilidad TOTAL:
  // misma respuesta HTTP byte a byte que el camino de éxito normal.

  const payload = {
    personId: SYNTH_PERSON_ID,
    channel: { plataforma: "telegram" as const, chatId: "tg-100" },
  };

  it("declined_previously se enmascara como 'queued' en la respuesta HTTP", async () => {
    await buildApp(makeFakeDeps(false, "desaparecida", { consentId: SYNTH_CONSENT_ID }));

    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, outcome: "queued" });
  });

  it("la respuesta de declined_previously es BYTE-IDÉNTICA a la de un queued normal (sin oráculo observable)", async () => {
    await buildApp(makeFakeDeps(false, "desaparecida", { consentId: SYNTH_CONSENT_ID }));
    const declinedRes = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload,
    });
    await app.close();

    await buildApp(makeFakeDeps(false, "desaparecida", null));
    const queuedRes = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload,
    });

    expect(declinedRes.statusCode).toBe(queuedRes.statusCode);
    expect(declinedRes.body).toBe(queuedRes.body);
  });
});

describe("POST /rescatado — resolucion del lado buscador (fail-closed)", () => {
  it("canal no resuelto a channel_id → human_review (conservador)", async () => {
    const deps = makeFakeDeps(false);
    deps.channelLinkRepo.findChannelIdByChannel = async () => null;
    await buildApp(deps);

    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-desconocido" },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { outcome: string };
    expect(body.outcome).toBe("human_review");
  });

  it("buscador sin contact_id resuelto → human_review (gate de menor fail-closed)", async () => {
    const deps = makeFakeDeps(false);
    // channel resuelve, pero el contacto no → no es adulto positivo → human_review
    deps.channelLinkRepo.findContactByChannel = async () => null;
    await buildApp(deps);

    const res = await app.inject({
      method: "POST",
      url: "/rescatado",
      headers: BOT_HEADERS,
      payload: {
        personId: SYNTH_PERSON_ID,
        channel: { plataforma: "telegram", chatId: "tg-100" },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { outcome: string };
    expect(body.outcome).toBe("human_review");
  });
});
