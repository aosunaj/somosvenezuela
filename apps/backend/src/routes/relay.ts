import { z } from "zod";
import { plataformaCanalSchema } from "core";
import { scanRelayContent } from "core/utils/scanRelayContent";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppDeps } from "../deps.js";
import { requestReveal } from "../services/relay-reveal.js";
import { apiError } from "../errors.js";
import { BOT_SECRET_HEADER, isBotSecretValid } from "../security.js";

// Rutas del relay de mensajes (Model B — relay_sessions).
//
// POST /relay/:id/close  — la parte que quiere terminar cierra el relay.
//   Notifica al otro lado con un mensaje de relay cerrado (sin PII).
//
// POST /relay/:id/reveal — solicitud de revelado bilateral de contacto (PR7).
//   Cada parte debe pedir explícitamente "compartir mi contacto". El teléfono
//   SOLO se intercambia cuando AMBAS partes lo solicitaron. Antes de ese momento,
//   ningún payload contiene PII de contacto. Canal ajeno al relay → 403.
//
// PRIVACIDAD: ninguna respuesta expone PII. El cliente envía (plataforma, chatId)
// — el mismo patrón by-channel que delete-secure/mark-found-secure/persons-mine —
// y el backend resuelve el channel_id (UUID interno) server-side. El bot NUNCA
// conoce ni envía channel_id.

const channelBodySchema = z
  .object({
    plataforma: plataformaCanalSchema,
    chatId: z.string().trim().min(1),
  })
  .strict();

/**
 * Schema del body de POST /relay/:id/close. Exportado para tests de CONTRATO:
 * el cliente del bot debe producir un payload que valide contra este schema real.
 */
export const relayCloseBodySchema = z
  .object({
    /** Identidad de canal de quien solicita el cierre (plataforma + chatId). */
    channel: channelBodySchema,
  })
  .strict();

/**
 * Schema del body de POST /relay/:id/reveal. Exportado para tests de CONTRATO:
 * el cliente del bot debe producir un payload que valide contra este schema real.
 */
export const relayRevealBodySchema = z
  .object({
    /** Identidad de canal de quien solicita el reveal (plataforma + chatId). */
    channel: channelBodySchema,
  })
  .strict();

const closeResponseSchema = z.object({ ok: z.literal(true) }).strict();
const revealResponseSchema = z
  .object({
    ok: z.literal(true),
    status: z.enum(["waiting_other", "revealed"]),
  })
  .strict();
const errorResponseSchema = z.object({ error: z.string(), message: z.string() }).strict();

export function registerRelayRoutes(app: FastifyInstance, deps: AppDeps): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // POST /relay/:id/close — cierra el relay y notifica al otro lado.
  typed.route({
    method: "POST",
    url: "/relay/:id/close",
    schema: {
      params: z.object({ id: z.string().uuid() }),
      body: relayCloseBodySchema,
      response: { 200: closeResponseSchema, 401: errorResponseSchema, 404: errorResponseSchema },
    },
    handler: async (request, reply) => {
      // AUTH (Modelo B): exigir el secreto compartido bot<->backend. FAIL-CLOSED
      // cuando deps.botSecret esta configurado; header faltante/incorrecto -> 401.
      if (!isBotSecretValid(request.headers[BOT_SECRET_HEADER], deps.botSecret)) {
        return reply.code(401).send(apiError("unauthorized", "Secreto de bot invalido."));
      }

      const { id: relayId } = request.params;
      const { channel } = request.body;

      // Resolver el channel_id interno desde (plataforma, chatId). Sin canal
      // resuelto no hay relay que cerrar → 404 (no revelamos detalles).
      const channelId = await deps.channelLinkRepo.findChannelIdByChannel(
        channel.plataforma,
        channel.chatId,
      );
      if (channelId === null) {
        return reply.code(404).send(apiError("not_found", "Relay no encontrado o ya cerrado."));
      }

      // Confirmar que hay un relay activo para este canal antes de cerrar.
      const relay = await deps.relayRepo.getActiveRelay(channelId);
      if (!relay || relay.relayId !== relayId) {
        return reply.code(404).send(apiError("not_found", "Relay no encontrado o ya cerrado."));
      }

      // Cerrar el relay.
      await deps.relayRepo.closeRelay(relayId);

      // Notificar al otro lado que la conexion fue cerrada.
      await deps.notificationRepo.create({
        channel_id: relay.otherChannelId,
        tipo: "info",
        prioridad: "normal",
        payload: {
          mensaje: [
            "La otra parte cerró la conexión.",
            "Si necesitás continuar la búsqueda, podés registrar otro aviso.",
          ].join("\n"),
        },
      });

      return reply.code(200).send({ ok: true });
    },
  });

  // POST /relay/:id/reveal — solicitar revelado bilateral de contacto.
  //
  // Cada parte DEBE pedir explícitamente. El backend deriva server-side qué
  // parte (a/b) es el canal que llama (patrón by-channel, B5). Un canal ajeno
  // al relay recibe 403. El teléfono solo viaja cuando AMBAS partes lo pidieron.
  typed.route({
    method: "POST",
    url: "/relay/:id/reveal",
    schema: {
      params: z.object({ id: z.string().uuid() }),
      body: relayRevealBodySchema,
      response: {
        200: revealResponseSchema,
        401: errorResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
      },
    },
    handler: async (request, reply) => {
      // AUTH (Modelo B): fail-closed cuando botSecret está configurado.
      if (!isBotSecretValid(request.headers[BOT_SECRET_HEADER], deps.botSecret)) {
        return reply.code(401).send(apiError("unauthorized", "Secreto de bot invalido."));
      }

      const { id: relayId } = request.params;
      const { channel } = request.body;

      // 1) Resolver channel_id del canal que llama (plataforma, chatId) → UUID interno.
      //    Sin canal resuelto → 404 (no revelar si el relay existe o no).
      const callerChannelId = await deps.channelLinkRepo.findChannelIdByChannel(
        channel.plataforma,
        channel.chatId,
      );
      if (callerChannelId === null) {
        return reply.code(404).send(apiError("not_found", "Relay no encontrado."));
      }

      // 2) Leer las partes del relay para verificar que el canal pertenece al relay.
      const parties = await deps.relayRepo.getRelayParties(relayId);
      if (parties === null) {
        return reply.code(404).send(apiError("not_found", "Relay no encontrado."));
      }

      // 3) Derivar server-side qué parte es el canal. Canal ajeno → 403.
      const isPartyA = callerChannelId === parties.partyAChannelId;
      const isPartyB = callerChannelId === parties.partyBChannelId;
      if (!isPartyA && !isPartyB) {
        return reply
          .code(403)
          .send(apiError("forbidden", "Este canal no participa en el relay."));
      }

      // 4) Delegar en el servicio de reveal (puro, sin Fastify).
      const result = await requestReveal(
        {
          relayRepo: deps.relayRepo,
          contactRepo: deps.contactRepo,
          notificationRepo: deps.notificationRepo,
          auditRepo: deps.auditRepo,
        },
        { relayId, callerChannelId },
      );

      return reply.code(200).send({ ok: true, status: result.status });
    },
  });

  // ── Puente de relay (F4): consulta del relay activo + reenvio de mensajes ────
  //
  // Estas rutas COMPLETAN el relay de personas y habilitan la conexion de mascota
  // encontrada (ambas usan el MISMO puente). El bot ya las llama
  // (http-backend-client.ts: getActiveRelay -> POST /relay/active;
  // forwardRelayMessage -> POST /relay/:id/forward). Contrato exacto del cliente:
  //   - /relay/active   : body { plataforma, chatId } -> { relayId, otherChannelId }
  //                       (404 = sin relay; el cliente lo interpreta como null).
  //   - /relay/:id/forward : body { text, channel:{plataforma,chatId} } -> { ok:true }.
  //
  // AUTH (Modelo B): AMBAS exigen el secreto compartido x-bot-secret (fail-closed
  // cuando esta configurado), igual que el resto de rutas Model B (close/reveal/
  // consent). El backend es publico y {plataforma,chatId} NO es un secreto: sin
  // este gate, cualquiera podria enumerar relays activos (/active) o inyectar
  // mensajes en un relay ajeno (/forward). La PERTENENCIA al relay sigue siendo la
  // segunda barrera del forward (el emisor debe ser una de las dos partes).

  // POST /relay/active — devuelve el relay activo del canal, o 404 si no hay.
  typed.route({
    method: "POST",
    url: "/relay/active",
    schema: {
      body: channelBodySchema,
      response: {
        200: z.object({ relayId: z.string(), otherChannelId: z.string() }).strict(),
        401: errorResponseSchema,
        404: errorResponseSchema,
      },
    },
    handler: async (request, reply) => {
      // AUTH (Modelo B): fail-closed cuando botSecret está configurado.
      if (!isBotSecretValid(request.headers[BOT_SECRET_HEADER], deps.botSecret)) {
        return reply.code(401).send(apiError("unauthorized", "Secreto de bot invalido."));
      }

      const { plataforma, chatId } = request.body;

      // Resolver el channel_id interno del canal que consulta. Sin canal resuelto no
      // hay relay posible -> 404 (el cliente lo trata como "sin relay" = null).
      const channelId = await deps.channelLinkRepo.findChannelIdByChannel(plataforma, chatId);
      if (channelId === null) {
        return reply.code(404).send(apiError("not_found", "Sin relay activo."));
      }

      const relay = await deps.relayRepo.getActiveRelay(channelId);
      if (relay === null) {
        return reply.code(404).send(apiError("not_found", "Sin relay activo."));
      }

      return reply
        .code(200)
        .send({ relayId: relay.relayId, otherChannelId: relay.otherChannelId });
    },
  });

  // POST /relay/:id/forward — reenvia un mensaje a la OTRA parte del relay via la cola.
  typed.route({
    method: "POST",
    url: "/relay/:id/forward",
    schema: {
      params: z.object({ id: z.string().uuid() }),
      body: z
        .object({
          text: z.string().min(1),
          channel: channelBodySchema,
        })
        .strict(),
      response: {
        200: z.object({ ok: z.literal(true) }).strict(),
        400: errorResponseSchema,
        401: errorResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
      },
    },
    handler: async (request, reply) => {
      // AUTH (Modelo B): fail-closed cuando botSecret está configurado. Sin este gate
      // cualquiera podria inyectar mensajes en un relay ajeno (el backend es publico).
      if (!isBotSecretValid(request.headers[BOT_SECRET_HEADER], deps.botSecret)) {
        return reply.code(401).send(apiError("unauthorized", "Secreto de bot invalido."));
      }

      const { id: relayId } = request.params;
      const { text, channel } = request.body;

      // 1) Resolver el channel_id del emisor. Sin canal resuelto -> 404.
      const callerChannelId = await deps.channelLinkRepo.findChannelIdByChannel(
        channel.plataforma,
        channel.chatId,
      );
      if (callerChannelId === null) {
        return reply.code(404).send(apiError("not_found", "Relay no encontrado."));
      }

      // 2) Leer las partes del relay. Sin relay -> 404.
      const parties = await deps.relayRepo.getRelayParties(relayId);
      if (parties === null) {
        return reply.code(404).send(apiError("not_found", "Relay no encontrado."));
      }

      // 3) AUTORIZACION: el emisor DEBE ser una de las dos partes del relay. Canal
      //    ajeno -> 403 (no reenviamos a un relay del que no participa).
      const isPartyA = callerChannelId === parties.partyAChannelId;
      const isPartyB = callerChannelId === parties.partyBChannelId;
      if (!isPartyA && !isPartyB) {
        return reply.code(403).send(apiError("forbidden", "Este canal no participa en el relay."));
      }

      // 4) DEFENSA EN PROFUNDIDAD (guardrail #1): re-escanear el contenido. Si detecta
      //    un telefono, NO reenviamos (el intercambio de contacto es un paso aparte y
      //    explicito, /compartir_contacto). El emisor ya fue avisado por el intercept
      //    del bot; aqui simplemente rechazamos por seguridad.
      const scan = scanRelayContent(text);
      if (!scan.ok) {
        return reply.code(400).send(apiError("phone_detected", scan.reason));
      }

      // 5) Encolar la notificacion a la OTRA parte (nunca al emisor). El poller del
      //    bot del otro lado la entrega. Sin PII: solo el texto (ya escaneado).
      const otherChannelId = isPartyA ? parties.partyBChannelId : parties.partyAChannelId;
      await deps.notificationRepo.create({
        channel_id: otherChannelId,
        tipo: "info",
        prioridad: "normal",
        payload: { mensaje: text },
      });

      return reply.code(200).send({ ok: true });
    },
  });
}
