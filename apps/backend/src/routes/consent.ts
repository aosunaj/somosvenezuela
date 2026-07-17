import { z } from "zod";
import { plataformaCanalSchema } from "core";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppDeps } from "../deps.js";
import { FIND_ALL_PENDING_LIMIT, type ConsentParty } from "db";
import { respondConsent, RESPOND_CONSENT_OUTCOME } from "../services/consent.js";
import { sweepExpiredConsents } from "../services/sweep.js";
import { apiError } from "../errors.js";
import { BOT_SECRET_HEADER, isBotSecretValid, timingSafeEqualString } from "../security.js";

/**
 * Valida el token de servicio en tiempo constante (M3, guardrail #6): evita filtrar
 * el secreto por timing. Usa el mismo helper compartido que el resto de rutas
 * privilegiadas (persons/matches/notifications). false si no hay secreto configurado.
 */
function isAuthorized(provided: string, expected: string | undefined): boolean {
  if (expected === undefined || expected.length === 0) return false;
  return timingSafeEqualString(provided, expected);
}

// Rutas de consentimiento bilateral (Model B — Nuevo diseño con consent_sessions).
//
// POST /consent/:id/respond — la parte interesada acepta o declina el contacto.
// POST /consent/sweep       — limpia sesiones expiradas (interno, requiere serviceToken).
//
// CONTRATO (B5): el cliente del bot envia { channel: { plataforma, chatId }, decision }
// — el mismo patron by-channel que relay/close y rescatado. El backend resuelve el
// channel_id interno y DERIVA SERVER-SIDE que parte (searcher/registrant) es ese canal
// en la sesion; NUNCA confia en que el cliente declare su rol. Un canal ajeno a la
// sesion no puede responder (403). 'decision' (es) se mapea a 'action' (interno):
// 'aceptado' -> 'accept', 'rechazado' -> 'decline'.
//
// PRIVACIDAD: ninguna respuesta expone PII (teléfono, chat_id del otro lado).

/**
 * Schema del body de POST /consent/:id/respond. Exportado para tests de CONTRATO:
 * el cliente del bot debe producir un payload que valide contra este schema real.
 */
export const respondBodySchema = z
  .object({
    /** Identidad de canal de quien responde (plataforma + chatId). */
    channel: z
      .object({
        plataforma: plataformaCanalSchema,
        chatId: z.string().trim().min(1),
      })
      .strict(),
    /** Decisión de la parte (texto de cara al bot/usuario, en español). */
    decision: z.enum(["aceptado", "rechazado"]),
  })
  .strict();

/** Mapea la decisión del bot (es) a la acción del servicio (interno). */
const DECISION_TO_ACTION = {
  aceptado: "accept",
  rechazado: "decline",
} as const;

const respondResponseSchema = z
  .object({
    ok: z.literal(true),
    // Outcome del servicio, para que el bot muestre el mensaje correcto cuando el dueño
    // resuelve UNA sesión por id (LOW-2, botón inline): relay_opened / waiting / declined
    // / noop (idempotente: la sesión ya estaba resuelta o declinada; NO se reabre, #28).
    outcome: z.enum(["relay_opened", "waiting", "declined", "noop"]).optional(),
    rpcResult: z.string().optional(),
  })
  .strict();

// ── by-channel owner-accept loop (Model B) ──────────────────────────────────
//
// POST /consent/respond-by-channel: el REGISTRANTE (dueño) responde /aceptar o
// /rechazar por comando global, SIN conocer el consent_id. El backend correlaciona
// su canal con la consent_session pendiente (findPendingByRegistrantChannel) y deriva
// la parte server-side (siempre 'registrant'). Cierra el bucle del reencuentro Model B
// (el searcher/finder ya fue pre-aceptado); antes, /aceptar caía SOLO al Model A
// (revelado de teléfono), así que registrant_accepted nunca se marcaba y el relay
// nunca abría.

/** Acción del bot en el by-channel loop → acción interna del servicio. */
const BY_CHANNEL_ACTION_TO_SERVICE = {
  accept: "accept",
  reject: "decline",
} as const;

/**
 * Schema del body de POST /consent/respond-by-channel. Exportado para tests de
 * CONTRATO: el cliente del bot debe producir un payload que valide contra este schema.
 */
export const respondByChannelBodySchema = z
  .object({
    /** Identidad de canal del REGISTRANTE que responde (plataforma + chatId). */
    channel: z
      .object({
        plataforma: plataformaCanalSchema,
        chatId: z.string().trim().min(1),
      })
      .strict(),
    /** Acción del dueño: aceptar o rechazar la conexión pendiente. */
    action: z.enum(["accept", "reject"]),
  })
  .strict();

/**
 * Referencia SIN PII de una consent_session pendiente, para que el dueño elija cuál
 * resolver cuando tiene varias (LOW-2). Solo id + createdAt; nunca nombres/edad/zona/teléfono.
 */
const pendingConsentRefSchema = z
  .object({ consentId: z.string(), createdAt: z.string() })
  .strict();

/**
 * Outcome del by-channel loop, sin PII:
 *   - relay_opened : ambos aceptaron; el relay quedó abierto (el bot: "quedaron conectados").
 *   - waiting      : el dueño aceptó pero falta la otra parte (el bot: "esperando").
 *   - declined     : el dueño rechazó; nada se comparte.
 *   - none         : no había una consent_session Model B pendiente para este canal
 *                    (el bot cae al flujo Model A sin cambios).
 *   - ambiguous    : el dueño tiene VARIAS pendientes a la vez (LOW-2). NO se resuelve
 *                    ninguna a ciegas: se devuelve la lista (sin PII) para que ELIJA cuál
 *                    con un botón inline. Aplica tanto a aceptar como a rechazar (rechazar
 *                    la equivocada violaría "un 'no' es final", #28).
 */
const respondByChannelResponseSchema = z
  .object({
    outcome: z.enum(["relay_opened", "waiting", "declined", "none", "ambiguous"]),
    // Solo presente cuando outcome === 'ambiguous'.
    pending: z.array(pendingConsentRefSchema).optional(),
    // MEDIUM fix: solo presente cuando outcome === 'ambiguous' Y la lista llegó al tope
    // FIND_ALL_PENDING_LIMIT de findAllPendingByRegistrantChannel — señal explícita de
    // que hay MÁS solicitudes que las mostradas (el dueño no ve todas). El backend es la
    // única fuente de verdad del tope (evita duplicar el número mágico en el bot); sin
    // PII, es solo un booleano.
    truncated: z.boolean().optional(),
  })
  .strict();

const sweepBodySchema = z.object({ serviceToken: z.string() }).strict();
const sweepResponseSchema = z.object({ swept: z.number() }).strict();
const errorResponseSchema = z.object({ error: z.string(), message: z.string() }).strict();

export function registerConsentRoutes(app: FastifyInstance, deps: AppDeps): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // POST /consent/:id/respond
  // Recibe la respuesta de una parte y ejecuta el flujo de doble opt-in.
  typed.route({
    method: "POST",
    url: "/consent/:id/respond",
    schema: {
      params: z.object({ id: z.string().uuid() }),
      body: respondBodySchema,
      response: {
        200: respondResponseSchema,
        401: errorResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
      },
    },
    handler: async (request, reply) => {
      // AUTH (Modelo B): exigir el secreto compartido bot<->backend. FAIL-CLOSED
      // cuando deps.botSecret esta configurado; header faltante/incorrecto -> 401.
      if (!isBotSecretValid(request.headers[BOT_SECRET_HEADER], deps.botSecret)) {
        return reply.code(401).send(apiError("unauthorized", "Secreto de bot invalido."));
      }

      const { id: consentId } = request.params;
      const { channel, decision } = request.body;

      // 1) Resolver el channel_id interno de quien responde desde (plataforma, chatId).
      //    Sin canal resuelto no hay nada que correlacionar → 404 (sin filtrar detalles).
      const callerChannelId = await deps.channelLinkRepo.findChannelIdByChannel(
        channel.plataforma,
        channel.chatId,
      );
      if (callerChannelId === null) {
        return reply.code(404).send(apiError("not_found", "Sesión no encontrada."));
      }

      // 2) Cargar las dos partes de la sesión. Si no existe → 404.
      const parties = await deps.consentRepo.getConsentParties(consentId);
      if (parties === null) {
        return reply.code(404).send(apiError("not_found", "Sesión no encontrada."));
      }

      // 3) DERIVAR SERVER-SIDE qué parte es el canal que responde. Si el canal no es
      //    ninguna de las dos partes de ESTA sesión → 403, sin efecto (B5: nunca se
      //    confía en que el cliente declare su rol; un canal ajeno no puede responder).
      let party: ConsentParty;
      if (callerChannelId === parties.searcherChannelId) {
        party = "searcher";
      } else if (callerChannelId === parties.registrantChannelId) {
        party = "registrant";
      } else {
        return reply
          .code(403)
          .send(apiError("forbidden", "Este canal no participa en la sesión."));
      }

      // Devolvemos el outcome del servicio para que el bot muestre el mensaje correcto
      // cuando el dueño resuelve UNA sesión por id desde un botón inline (LOW-2). Un
      // accept sobre una sesión ya resuelta/declinada devuelve 'noop': el bot lo traduce a
      // un mensaje idempotente y NUNCA reabre un "no" firme (#28).
      const outcome = await respondConsent(
        {
          consentRepo: deps.consentRepo,
          notificationRepo: deps.notificationRepo,
          auditRepo: deps.auditRepo,
          relayRepo: deps.relayRepo,
        },
        {
          consentId,
          party,
          action: DECISION_TO_ACTION[decision],
          searcherChannelId: parties.searcherChannelId,
          registrantChannelId: parties.registrantChannelId,
        },
      );

      return reply.code(200).send({ ok: true, outcome });
    },
  });

  // POST /consent/respond-by-channel — owner-accept loop (Model B).
  // El dueño (registrante) responde /aceptar o /rechazar por comando global; el
  // backend correlaciona su canal con la consent_session pendiente y ejecuta el
  // mismo servicio respondConsent que /consent/:id/respond, con party derivada
  // server-side (registrant). Si no hay sesión pendiente → outcome 'none' (el bot
  // cae al flujo Model A). PRIVACIDAD: la respuesta jamás expone PII.
  typed.route({
    method: "POST",
    url: "/consent/respond-by-channel",
    schema: {
      body: respondByChannelBodySchema,
      response: {
        200: respondByChannelResponseSchema,
        401: errorResponseSchema,
      },
    },
    handler: async (request, reply) => {
      // AUTH (Modelo B): fail-closed cuando botSecret está configurado.
      if (!isBotSecretValid(request.headers[BOT_SECRET_HEADER], deps.botSecret)) {
        return reply.code(401).send(apiError("unauthorized", "Secreto de bot invalido."));
      }

      const { channel, action } = request.body;

      // 1) Resolver el channel_id interno del dueño. Sin canal → no hay sesión que
      //    correlacionar: outcome 'none' (el bot cae al Model A, comportamiento previo).
      const registrantChannelId = await deps.channelLinkRepo.findChannelIdByChannel(
        channel.plataforma,
        channel.chatId,
      );
      if (registrantChannelId === null) {
        return reply.code(200).send({ outcome: "none" });
      }

      // 2) Contar TODAS las sesiones PENDIENTES donde este canal es el registrante y aún
      //    no aceptó (LOW-2). Un dueño puede tener varias a la vez (varios finders reportan
      //    a la misma entidad, o registró varias). Sin ninguna → 'none' (cae al Model A).
      const pendingList = await deps.consentRepo.findAllPendingByRegistrantChannel(
        registrantChannelId,
      );
      if (pendingList.length === 0) {
        return reply.code(200).send({ outcome: "none" });
      }

      // 2b) VARIAS pendientes: el dueño DEBE elegir cuál con un botón inline. NO resolvemos
      //     ninguna a ciegas — aceptar la equivocada conectaría a la persona errónea, y
      //     rechazar la equivocada violaría "un 'no' es final" (#28). Devolvemos la lista
      //     SIN PII (solo consentId + createdAt) tanto para aceptar como para rechazar.
      if (pendingList.length > 1) {
        // MEDIUM fix: la query en sí está topada a FIND_ALL_PENDING_LIMIT, así que
        // llegar exactamente a esa cantidad es la señal de que probablemente hay MÁS
        // pendientes sin mostrar. Solo se incluye `truncated` cuando es true (igual que
        // `pending`, que solo viaja con 'ambiguous'): mantiene el contrato mínimo y el
        // bot añade el aviso cálido sin PII solo cuando corresponde.
        const truncated = pendingList.length >= FIND_ALL_PENDING_LIMIT;
        return reply.code(200).send({
          outcome: "ambiguous",
          pending: pendingList.map((p) => ({
            consentId: p.consentId,
            createdAt: p.createdAt,
          })),
          ...(truncated ? { truncated: true } : {}),
        });
      }

      // 3) Exactamente UNA pendiente → se resuelve sin fricción (mismo flujo de hoy).
      //    Cargar las dos partes (para el routing de notificaciones del servicio).
      const pending = pendingList[0];
      if (pending === undefined) {
        return reply.code(200).send({ outcome: "none" });
      }
      const parties = await deps.consentRepo.getConsentParties(pending.consentId);
      if (parties === null) {
        return reply.code(200).send({ outcome: "none" });
      }

      // 4) Ejecutar el MISMO servicio de doble opt-in, party derivada server-side
      //    (registrant): nunca confiamos en que el cliente declare su rol (B5).
      const result = await respondConsent(
        {
          consentRepo: deps.consentRepo,
          notificationRepo: deps.notificationRepo,
          auditRepo: deps.auditRepo,
          relayRepo: deps.relayRepo,
        },
        {
          consentId: pending.consentId,
          party: "registrant",
          action: BY_CHANNEL_ACTION_TO_SERVICE[action],
          searcherChannelId: parties.searcherChannelId,
          registrantChannelId: parties.registrantChannelId,
        },
      );

      // 5) Traducir el outcome del servicio al contrato del bot. NOOP (carrera
      //    idempotente: la sesión se resolvió entre la lectura y el accept) se
      //    reporta como 'waiting' (la sesión existía; no reabrimos ni afirmamos relay).
      const outcome =
        result === RESPOND_CONSENT_OUTCOME.RELAY_OPENED
          ? "relay_opened"
          : result === RESPOND_CONSENT_OUTCOME.DECLINED
            ? "declined"
            : "waiting";

      return reply.code(200).send({ outcome });
    },
  });

  // POST /consent/sweep — limpia consent_sessions expiradas (llamado por el poller).
  // Operacion idempotente. Requiere serviceToken.
  typed.route({
    method: "POST",
    url: "/consent/sweep",
    schema: {
      body: sweepBodySchema,
      response: { 200: sweepResponseSchema, 401: errorResponseSchema },
    },
    handler: async (request, reply) => {
      // M3: comparacion en tiempo constante del token de servicio.
      if (!isAuthorized(request.body.serviceToken, deps.serviceToken)) {
        return reply.code(401).send(apiError("unauthorized", "Token de servicio invalido."));
      }

      // Sweep REAL (B4): invoca el mismo servicio que corre en el setInterval de
      // index.ts. Marca como 'expired' las sesiones vencidas y notifica a ambas
      // partes. Best-effort por sesion; devuelve el conteo real de barridas.
      const result = await sweepExpiredConsents({
        notificationRepo: deps.notificationRepo,
        getExpiredPendingConsents: () => deps.consentRepo.getExpiredPendingConsents(),
        markConsentExpired: (id) => deps.consentRepo.markConsentExpired(id),
      });

      return reply.code(200).send({ swept: result.swept });
    },
  });
}
