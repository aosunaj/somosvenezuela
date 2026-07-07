import { z } from "zod";
import { plataformaCanalSchema } from "core";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { connectFoundPet, type ConnectFoundPetDeps } from "../services/pet-reunion.js";
import { apiError } from "../errors.js";
import { idParamsSchema } from "../schemas.js";
import { sensitiveRouteRateLimit } from "../rate-limit.js";
import { BOT_SECRET_HEADER, isBotSecretValid } from "../security.js";

// Ruta POST /pets/:id/found-connect (Slice 2 de mascotas).
//
// Recibe el reporte de que una mascota registrada fue ENCONTRADA por otra persona y
// dispara la conexion AUTOMATICA con su DUENO (consent bilateral + relay, sin telefono).
// Delega TODA la logica en connectFoundPet (services/pet-reunion.ts).
//
// CONTRATO (by-channel, como rescatado): el cliente del bot envia { channel } — el
// backend resuelve el channel_id + contact_id del finder server-side.
//
// AUTH (Modelo B): exige el secreto compartido bot<->backend (x-bot-secret), FAIL-CLOSED
// cuando esta configurado (mirror routes/rescatado.ts).
//
// PRIVACIDAD (guardrail #1): ninguna respuesta expone PII. Solo devuelve el `status`.

const bodySchema = z
  .object({
    /** Identidad de canal de quien ENCONTRO la mascota (el finder). */
    channel: z
      .object({
        plataforma: plataformaCanalSchema,
        chatId: z.string().trim().min(1),
      })
      .strict(),
  })
  .strict();

/**
 * Schema del body de POST /pets/:id/found-connect. Exportado para tests de CONTRATO:
 * el cliente del bot debe producir un payload que valide contra este schema real.
 */
export const petConnectFoundBodySchema = bodySchema;

// NOTA (FIX HIGH, cierre de oráculo de correlación cross-record): 'declined_previously'
// NUNCA se serializa en la respuesta HTTP (ver handler más abajo, que lo enmascara como
// 'requested'). No forma parte de este enum a propósito, espejando el patrón de
// routes/rescatado.ts.
const responseSchema = z.object({ status: z.enum(["requested", "unavailable", "failed"]) }).strict();

const errorResponseSchema = z.object({ error: z.string(), message: z.string() }).strict();

/** Dependencias de la ruta: las del servicio + el secreto compartido bot<->backend. */
export interface PetConnectFoundRouteDeps extends ConnectFoundPetDeps {
  /**
   * Secreto compartido bot<->backend (Modelo B). FAIL-CLOSED cuando esta presente:
   * la ruta exige el header x-bot-secret. Se cablea desde deps.botSecret en app.ts.
   */
  readonly botSecret: string | undefined;
}

/** Registra POST /pets/:id/found-connect sobre la instancia Fastify dada. */
export function registerPetConnectFoundRoutes(
  app: FastifyInstance,
  deps: PetConnectFoundRouteDeps,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.route({
    method: "POST",
    url: "/pets/:id/found-connect",
    // Rate limit ESTRICTO (guardrail #6): operacion sensible por canal. Solo aplica si
    // el plugin global esta registrado (ver app.ts); en tests sin plugin es un no-op.
    config: sensitiveRouteRateLimit,
    schema: {
      params: idParamsSchema,
      body: bodySchema,
      response: { 200: responseSchema, 401: errorResponseSchema },
    },
    handler: async (request, reply) => {
      // AUTH (Modelo B): exigir el secreto compartido. FAIL-CLOSED cuando esta
      // configurado; header faltante/incorrecto -> 401 (sin efecto).
      if (!isBotSecretValid(request.headers[BOT_SECRET_HEADER], deps.botSecret)) {
        return reply.code(401).send(apiError("unauthorized", "Secreto de bot invalido."));
      }

      const petId = request.params.id;
      const { channel } = request.body;

      const result = await connectFoundPet(deps, {
        petId,
        finderChannel: { plataforma: channel.plataforma, chatId: channel.chatId },
      });

      // FIX HIGH (cierre de oráculo de correlación cross-record): 'declined_previously'
      // se enmascara como 'requested' — INDISTINGUIBLE del camino de éxito normal (mismo
      // problema y misma solución que routes/rescatado.ts). El servicio interno sigue
      // devolviendo el status real (ver pet-reunion.service.test.ts).
      const status = result.status === "declined_previously" ? "requested" : result.status;

      return reply.code(200).send({ status });
    },
  });
}
