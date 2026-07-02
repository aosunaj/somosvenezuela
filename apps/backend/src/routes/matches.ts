import { z } from "zod";
import { publicPersonSchema } from "core";
import type { AliveMessagesRepo, MatchRepo, NotificationRepo } from "db";
import { timingSafeEqualString } from "../security.js";
import { apiError } from "../errors.js";
import { idParamsSchema } from "../schemas.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

// Rutas de REVISION HUMANA de coincidencias (matches).
//
// GUARDRAILS:
//   - #4 (la IA sugiere, los humanos confirman): el motor crea matches
//     'propuesto'. Aqui un humano los CONFIRMA o DESCARTA. La notificacion al
//     buscador NACE solo al confirmar; nunca de forma automatica.
//   - #1 (privacidad): los listados de revision NO exponen contacto de ninguna
//     parte. El payload de la notificacion es un mensaje humano seguro + ids
//     internos, SIN datos de la otra persona ni telefono.
//
// SEGURIDAD: endpoints INTERNOS, protegidos con x-service-token (timing-safe),
// igual que /notifications. Solo el panel/operador autorizado revisa.

const SERVICE_TOKEN_HEADER = "x-service-token";

export interface MatchesDeps {
  /** Repositorio de coincidencias (cola de revision). */
  matchRepo: MatchRepo;
  /** Cola de notificaciones: se usa al confirmar para avisar al buscador. */
  notificationRepo: NotificationRepo;
  /**
   * Mensajes "estoy vivo" (Spec 06 Slice 2): al confirmar un match, se entregan
   * los mensajes pendientes de la persona al buscador.
   */
  aliveMessagesRepo: AliveMessagesRepo;
  /** Secreto de servicio; si esta vacio/indefinido, estos endpoints responden 401. */
  serviceToken: string | undefined;
}

// Contexto publico de la busqueda en la cola de revision (sin buscador_contact_id).
const matchSearchContextSchema = z.object({
  target_nombre: z.string().nullable(),
  zona: z.string().nullable(),
});

// Match propuesto con contexto suficiente para decidir. SIN PII de contacto: el
// candidato es la vista publica (sin contact_id) y la busqueda no expone buscador.
const matchViewSchema = z.object({
  id: z.uuid(),
  score: z.number(),
  metodo: z.enum(["exacto", "trigram", "ia"]),
  created_at: z.iso.datetime({ offset: true }),
  search: matchSearchContextSchema,
  candidate: publicPersonSchema.nullable(),
});

const pendingResponseSchema = z.object({
  matches: z.array(matchViewSchema),
});

const okResponseSchema = z.object({ ok: z.literal(true) });

/**
 * Respuesta de confirm: { ok: true } y, cuando la busqueda es anonima (sin
 * contacto del buscador), ademas { notified: false }. Un unico schema con
 * `notified` opcional evita que el serializador de uniones descarte el campo.
 */
const confirmResponseSchema = z.object({
  ok: z.literal(true),
  notified: z.literal(false).optional(),
});

const errorResponseSchema = z.object({
  error: z.string(),
  message: z.string(),
});

// Cuerpo opcional al confirmar: quien reviso (identificador libre, sin PII).
// Tolerante a cuerpo ausente: se valida en el handler tras autorizar, para que un
// POST sin body (lo normal aqui) no caiga en un 400 antes del chequeo de auth.
const confirmBodySchema = z
  .object({
    revisado_por: z.string().trim().min(1).max(120).optional(),
  })
  .nullish();

/** Mensaje humano SEGURO para el buscador. NO revela datos de la otra parte. */
const NOTIFICATION_MESSAGE =
  "Encontramos una posible coincidencia con tu busqueda. Una persona del equipo la revisara contigo. Gracias por confiar en SomosVenezuela.";

/**
 * Aviso REDACTADO cuando la persona buscada es MENOR (guardrail #2 antitrata).
 * NUNCA revela la zona ni el contenido/audio del mensaje "estoy vivo": solo informa
 * que existe un mensaje y deriva a una entidad verificada, que confirma la entrega
 * de un menor. Es la variante Option B de la entrega segura para menores.
 */
const REDACTED_MINOR_MESSAGE =
  "Hay un mensaje relacionado con tu busqueda. Por la proteccion de las personas menores de edad, " +
  "una entidad verificada se pondra en contacto contigo para acompanarte de forma segura. Gracias por confiar en SomosVenezuela.";

/** Valida el x-service-token en tiempo constante. true si autorizado. */
function isAuthorized(
  headerValue: string | string[] | undefined,
  serviceToken: string | undefined,
): boolean {
  const token = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (
    serviceToken === undefined ||
    serviceToken.length === 0 ||
    token === undefined
  ) {
    return false;
  }
  return timingSafeEqualString(token, serviceToken);
}

/**
 * Registra:
 *   GET  /matches/pending       (x-service-token) -> { matches: [...] }
 *   POST /matches/:id/confirm    (x-service-token) -> { ok: true } | { ok:true, notified:false }
 *   POST /matches/:id/discard    (x-service-token) -> { ok: true }
 */
export function registerMatchRoutes(
  app: FastifyInstance,
  deps: MatchesDeps,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  const unauthorizedBody = apiError(
    "unauthorized",
    "No autorizado para realizar esta operacion.",
  );

  // GET /matches/pending — cola de revision (matches 'propuesto' con contexto).
  typed.route({
    method: "GET",
    url: "/matches/pending",
    schema: {
      response: { 200: pendingResponseSchema, 401: errorResponseSchema },
    },
    handler: async (request, reply) => {
      if (!isAuthorized(request.headers[SERVICE_TOKEN_HEADER], deps.serviceToken)) {
        return reply.code(401).send(unauthorizedBody);
      }
      const matches = await deps.matchRepo.listPendingWithContext();
      return reply.code(200).send({ matches });
    },
  });

  // POST /matches/:id/confirm — un humano confirma; nace la notificacion al buscador.
  typed.route({
    method: "POST",
    url: "/matches/:id/confirm",
    schema: {
      params: idParamsSchema,
      // El body se valida en el handler (tras autorizar) para que un POST sin
      // cuerpo no produzca un 400 antes del chequeo de auth.
      response: {
        200: confirmResponseSchema,
        401: errorResponseSchema,
        404: errorResponseSchema,
      },
    },
    handler: async (request, reply) => {
      if (!isAuthorized(request.headers[SERVICE_TOKEN_HEADER], deps.serviceToken)) {
        return reply.code(401).send(unauthorizedBody);
      }

      const { id } = request.params;
      // Validamos el cuerpo opcional aqui (zod): { revisado_por? } o vacio.
      const parsed = confirmBodySchema.safeParse(request.body);
      const revisadoPor = parsed.success ? parsed.data?.revisado_por : undefined;

      // 1) Resolvemos a quien notificar ANTES de mutar (necesitamos el buscador).
      const ctx = await deps.matchRepo.getConfirmContext(id);
      if (ctx === null) {
        // El match no existe: NO es un exito silencioso. Respondemos 404 sin revelar
        // nada mas (guardrail #1). No confirmamos ni notificamos nada.
        return reply
          .code(404)
          .send(apiError("not_found", "No se encontro el match indicado."));
      }

      // 2) Confirmamos (accion humana). Guardamos quien reviso si vino.
      //    GUARDA DE CARRERA: setEstadoRevision devuelve true SOLO si esta llamada
      //    aplico la transicion (el match seguia 'propuesto'). Dos confirmaciones
      //    concurrentes: solo la PRIMERA obtiene true y entrega los mensajes; la
      //    segunda obtiene false y NO re-notifica (entrega "exactamente una").
      const flipped = await deps.matchRepo.setEstadoRevision(id, "confirmado", revisadoPor);

      // 3) Notificamos al buscador SOLO si conocemos su contacto. El payload es un
      //    mensaje humano seguro + ids internos; NUNCA datos de la otra parte ni
      //    telefono (guardrail #1).
      const buscadorContactId = ctx.buscadorContactId;
      if (buscadorContactId === null) {
        // No hay a quien avisar (busqueda anonima): el match queda confirmado igual.
        return reply.code(200).send({ ok: true, notified: false });
      }

      // Si esta confirmacion NO aplico la transicion (otra llegó antes), NO volvemos a
      // notificar ni a entregar: la primera confirmacion ya lo hizo. El resultado sigue
      // siendo un exito (el match esta confirmado), solo que la entrega ya ocurrio.
      if (!flipped) {
        return reply.code(200).send({ ok: true });
      }

      await deps.notificationRepo.create({
        contact_id: buscadorContactId,
        channel_id: ctx.channelId,
        tipo: "match",
        prioridad: "alta",
        payload: {
          mensaje: NOTIFICATION_MESSAGE,
          match_id: id,
          // ids internos de referencia (no son PII de contacto).
          ...(ctx.searchId != null ? { search_id: ctx.searchId } : {}),
          ...(ctx.personId != null ? { person_id: ctx.personId } : {}),
        },
      });

      // Spec 06 Slice 2: deliver pending "estoy vivo" messages to the buscador.
      //
      // GUARDRAIL #4 (la IA sugiere, los humanos confirman): delivery only here,
      // triggered by a human confirm. Never automatic.
      //
      // GUARDRAIL #1 (privacidad): payload carries ONLY the author's self-authored
      // content + internal ids. Never the buscador's phone or contact_id.
      //
      // GUARDRAIL #2 (antitrata / menores): if the searched person is a MINOR, we
      // NEVER deliver the zona nor the message content/audio. Instead we deliver a
      // REDACTED notice that routes the searcher to a verified entity. Option B.
      //
      // Best-effort: one failure MUST NOT abort others or the confirm response.
      // Order: create notification FIRST, then markDelivered — if create fails, the
      // message stays entregado=false. CAVEAT: this same match will NOT retry it (the
      // race guard above runs delivery only on the FIRST confirm of THIS match).
      // Recovery would require a future confirm of ANOTHER match for the same person,
      // which is not guaranteed. A periodic sweep of undelivered alive_messages is a
      // pending follow-up (see Spec 06 backlog).
      if (ctx.personId != null) {
        const personId = ctx.personId;
        const pending = await deps.aliveMessagesRepo
          .getPendingByPersonId(personId)
          .catch((err: unknown) => {
            // Observability: do not swallow silently. Delivery stays best-effort, but
            // we log enough context (match/person) to diagnose without leaking PII.
            request.log.error(
              { err, matchId: id, personId },
              "alive-messages: failed to load pending messages on confirm",
            );
            return [];
          });
        for (const msg of pending) {
          try {
            // For a MINOR, redact: no zona, no content. Adults: full delivery.
            const payload = ctx.isMinor
              ? {
                  mensaje: REDACTED_MINOR_MESSAGE,
                  match_id: id,
                  person_id: personId,
                  alive_message_id: msg.id,
                  redacted: true as const,
                }
              : {
                  mensaje: `Mensaje de ${msg.autorNombre}${msg.zona ? ` (zona: ${msg.zona})` : ""}: ${msg.contenido}`,
                  match_id: id,
                  person_id: personId,
                  alive_message_id: msg.id,
                };
            await deps.notificationRepo.create({
              contact_id: buscadorContactId,
              channel_id: ctx.channelId,
              tipo: "mensaje_entregado",
              prioridad: "alta",
              payload,
            });
            await deps.aliveMessagesRepo.markDelivered(msg.id);
          } catch (err: unknown) {
            // Best-effort: leave this message pending for a future confirm, keep going.
            // Observability: log the failure with context so it is diagnosable.
            request.log.error(
              { err, matchId: id, personId, aliveMessageId: msg.id },
              "alive-messages: failed to deliver message on confirm",
            );
          }
        }
      }

      return reply.code(200).send({ ok: true });
    },
  });

  // POST /matches/:id/discard — un humano descarta el match.
  typed.route({
    method: "POST",
    url: "/matches/:id/discard",
    schema: {
      params: idParamsSchema,
      response: {
        200: okResponseSchema,
        401: errorResponseSchema,
        404: errorResponseSchema,
      },
    },
    handler: async (request, reply) => {
      if (!isAuthorized(request.headers[SERVICE_TOKEN_HEADER], deps.serviceToken)) {
        return reply.code(401).send(unauthorizedBody);
      }
      const { id } = request.params;
      // SIMETRIA CON CONFIRM: un match inexistente es 404, no un 200 silencioso. Un
      // operador que descarta un id que no existe debe enterarse (revision humana,
      // guardrail #4). No revelamos nada mas del match (guardrail #1).
      const match = await deps.matchRepo.getById(id);
      if (match === null) {
        return reply
          .code(404)
          .send(apiError("not_found", "No se encontro el match indicado."));
      }
      // La guarda de carrera de setEstadoRevision (WHERE estado_revision='propuesto')
      // mantiene el descarte idempotente: si otra llamada ya reviso el match, no reabre
      // nada. El resultado sigue siendo un exito para el operador.
      await deps.matchRepo.setEstadoRevision(id, "descartado");
      return reply.code(200).send({ ok: true });
    },
  });
}
