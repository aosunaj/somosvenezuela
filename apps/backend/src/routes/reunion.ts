import { z } from "zod";
import { plataformaCanalSchema } from "core";
import type {
  ChannelLinkRepo,
  ConsentRepo,
  MatchRepo,
  NotificationRepo,
  PersonRepo,
  RelayRepo,
} from "db";
import type { ReunionConsentResult } from "db";
import { connectReunion, type ReunionConnectDeps } from "../services/reunion-connect.js";
import { sensitiveRouteRateLimit } from "../rate-limit.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

// Rutas de REENCUENTRO persona<->persona (Capa 2: reunir familias).
//
// Es el corazon de la mision y es SENSIBLE: habilita compartir el contacto entre dos
// personas, pero SOLO con el «si» explicito de AMBAS. La salvaguarda es el doble
// consentimiento; NO hay paso de moderador humano en el camino feliz.
//
// CONVERSION MODEL A -> MODEL B (kill del phone leak, guardrail #1 + #3):
//   - POST /reunion/request delega en services/reunion-connect.ts (Model B, sin
//     telefono): correlaciona el match YA EXISTENTE (matchRepo.findReunionCandidate,
//     de solo lectura), aplica el gate de menores (historico) + el gate de ESTADO
//     (allow-list CONNECTABLE_ESTADOS; guardrail #3, un fallecido/caso ya resuelto
//     NUNCA auto-conecta) y, si el caso es seguro, abre una consent_session, PRE-ACEPTA
//     al buscador y notifica SOLO al registrante con un codigo de consulta (sin PII).
//     El registrante confirma via el owner-accept loop Model B YA EXISTENTE
//     (POST /consent/respond-by-channel): ese flujo abre el relay y notifica a ambas
//     partes SIN telefono. `matches.consentimiento_*`/`reunion_estado` (columnas
//     Modelo A) YA NO se mutan desde esta ruta.
//   - POST /reunion/consent (LEGADO Model A) se conserva por compatibilidad con
//     solicitudes que hayan quedado 'solicitado' en `matches` de ANTES de esta
//     conversion (el bot solo cae aqui si el owner-accept Model B devuelve 'none').
//     El punto que hacia viajar el telefono en el doble «si» (`encolarIntercambio`)
//     fue ELIMINADO: el resultado 'exchanged' ahora notifica a ambas partes de forma
//     SEGURA, sin ningun dato de contacto.
//
// PRIVACIDAD (guardrail #1): ningun mensaje de este archivo contiene un telefono. El
// contacto real solo se comparte por el reveal bilateral explicito del relay (Slice C,
// /relay/:id/reveal), fuera de este archivo.

export interface ReunionDeps {
  /** Resuelve el contacto/canal dueno de un canal (buscador o registrante). */
  channelLinkRepo: Pick<
    ChannelLinkRepo,
    "findContactByChannel" | "findChannelIdByChannel" | "findChannelIdByContact"
  >;
  /** Correlacion Model B (findReunionCandidate) + legado Model A (respondReunion). */
  matchRepo: Pick<MatchRepo, "findReunionCandidate" | "respondReunion">;
  /** Gate de estado (guardrail #3) resuelto server-side. */
  personRepo: Pick<PersonRepo, "getEstadoById">;
  /** Consentimiento bilateral + relay (Model B). */
  consentRepo: Pick<
    ConsentRepo,
    | "openConsentSession"
    | "acceptConsent"
    | "findPendingBetween"
    | "findDeclinedBetween"
    | "markConsentExpired"
  >;
  /** Guard de par ya conectado (relay activo, LOW-1) para la auto-conexion Model B. */
  relayRepo: Pick<RelayRepo, "findActiveRelayBetween">;
  /** Cola de notificaciones: aviso al registrante / buscador. */
  notificationRepo: Pick<NotificationRepo, "create">;
}

// ── Mensajes humanos SEGUROS (espanol calido). NUNCA incluyen contacto. ──────────

/** Aviso al buscador cuando el registrante RECHAZA (legado Model A). Sin datos de la otra parte. */
const MENSAJE_RECHAZO_BUSCADOR =
  "Gracias por tu paciencia. Por ahora la otra parte prefiere no compartir su contacto, " +
  "asi que no podemos conectarlos. Seguimos aqui para ayudarte a buscar. Nadie se queda atras.";

/**
 * Aviso SEGURO de doble «si» (legado Model A). YA NO lleva telefono (guardrail #1):
 * a diferencia del Model B (que abre un relay real), este camino legado no abre ningun
 * puente de mensajes que reemplace el intercambio directo. Copy HONESTA: avisa que por
 * ahora no se puede completar el contacto de forma automatica en este caso — sin inventar
 * un equipo humano ni prometer una entrega que no va a ocurrir.
 */
const MENSAJE_INTERCAMBIO_SEGURO =
  "Ambas partes aceptaron conectarse. Por ahora no podemos completar el contacto de forma automatica en este caso. Gracias por confiar en SomosVenezuela.";

// ── Esquemas de entrada (zod): prueba de propiedad del canal ─────────────────

const channelOwnershipSchema = z
  .object({
    plataforma: plataformaCanalSchema,
    chatId: z.string().trim().min(1),
  })
  .strict();

/** Cuerpo de POST /reunion/request: el canal del buscador + la persona elegida. */
const requestBodySchema = z
  .object({
    channel: channelOwnershipSchema,
    personId: z.uuid(),
  })
  .strict();

/** Cuerpo de POST /reunion/consent: el canal del registrante + su decision. */
const consentBodySchema = z
  .object({
    channel: channelOwnershipSchema,
    decision: z.enum(["aceptado", "rechazado"]),
  })
  .strict();

/**
 * Respuesta de /reunion/request, alineada con el `request_reunion` de la maquina del
 * bot: el bot la traduce a un mensaje calido. NO expone contacto.
 *   - 'requested'        : se abrio (o ya habia) una consent_session; se espera el
 *                          /aceptar del registrante.
 *   - 'minor'            : la persona es menor (gate historico del reencuentro).
 *   - 'human_review'     : el estado de la persona (fallecida, caso ya resuelto, o
 *                          desconocido) impide la auto-conexion (guardrail #3).
 *   - 'self_registered'  : el buscador es el mismo que registro a la persona (nada que
 *                          conectar). Distinguible: no filtra correlacion (ya conoce su
 *                          propio registro) y merece un mensaje honesto propio.
 *   - 'owner_unreachable': no hay una via para avisar a quien registro a la persona.
 *                          Distinguible: merece un mensaje honesto propio.
 *   - 'failed'           : no se pudo iniciar (no encontrada, o rechazo previo). Generico,
 *                          sin revelar si el registro existe ni si hubo un "no" (guardrail #1).
 */
const requestResponseSchema = z.object({
  status: z.enum([
    "requested",
    "minor",
    "human_review",
    "self_registered",
    "owner_unreachable",
    "failed",
  ]),
});

/** Respuesta de /reunion/consent: el resultado del consentimiento, sin PII. */
const consentResponseSchema = z.object({
  status: z.enum(["not_found", "rejected", "exchanged", "accepted_waiting"]),
});

/**
 * Registra:
 *   POST /reunion/request  (canal del buscador)    -> { status }
 *   POST /reunion/consent  (canal del registrante, LEGADO Model A) -> { status }
 */
export function registerReunionRoutes(app: FastifyInstance, deps: ReunionDeps): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // POST /reunion/request — el BUSCADOR inicia el reencuentro con una persona (Model B).
  typed.route({
    method: "POST",
    url: "/reunion/request",
    // Operacion SENSIBLE por canal: rate limit estricto (guardrail #6). Es el punto de
    // entrada del flujo: el limite se mantiene aqui.
    config: sensitiveRouteRateLimit,
    schema: {
      body: requestBodySchema,
      response: { 200: requestResponseSchema },
    },
    handler: async (request, reply) => {
      const { channel, personId } = request.body;

      // Contacto + canal del buscador a partir de la PROPIEDAD del canal. Si el canal no
      // existe aun, no hay buscador con quien correlacionar: respondemos generico.
      const [buscadorContactId, buscadorChannelId] = await Promise.all([
        deps.channelLinkRepo.findContactByChannel(channel.plataforma, channel.chatId),
        deps.channelLinkRepo.findChannelIdByChannel(channel.plataforma, channel.chatId),
      ]);
      if (buscadorContactId === null || buscadorChannelId === null) {
        return reply.code(200).send({ status: "failed" });
      }

      const connectDeps: ReunionConnectDeps = {
        matchRepo: deps.matchRepo,
        personRepo: deps.personRepo,
        channelLinkRepo: deps.channelLinkRepo,
        consentRepo: deps.consentRepo,
        relayRepo: deps.relayRepo,
        notificationRepo: deps.notificationRepo,
      };
      const result = await connectReunion(connectDeps, {
        buscadorContactId,
        buscadorChannelId,
        personId,
      });

      if (result.outcome === "minor") {
        return reply.code(200).send({ status: "minor" });
      }
      if (result.outcome === "human_review") {
        return reply.code(200).send({ status: "human_review" });
      }
      if (result.outcome === "self_registered") {
        // El buscador es el mismo que registro a la persona: se lo decimos con honestidad.
        // No filtra correlacion (ya conoce su propio registro).
        return reply.code(200).send({ status: "self_registered" });
      }
      if (result.outcome === "owner_unreachable") {
        // No hay via para avisar a quien la registro: mensaje honesto propio. No abre un
        // oraculo de correlacion/existencia: el buscador ya vio a la persona en sus
        // resultados de busqueda (para llegar aqui hace falta un match correlacionado
        // previo), 'declined_previously' se sigue colapsando en 'failed' mas abajo (un
        // registrante debe ser localizable para siquiera llegar al chequeo de rechazo,
        // asi que un "no" sigue siendo indistinguible de "no encontrada"), y el mensaje
        // no revela identidad alguna.
        return reply.code(200).send({ status: "owner_unreachable" });
      }
      if (
        result.outcome === "not_found" ||
        result.outcome === "declined_previously"
      ) {
        // Generico 'failed': no revelamos si el registro existe, si ya esta gestionado, o
        // si hubo un rechazo previo (guardrail #1: el buscador NO debe poder inferir la
        // existencia del registro ni un "no" firme por un status distinto).
        return reply.code(200).send({ status: "failed" });
      }

      // 'queued': consent abierto (o ya pendiente) y registrante notificado con codigo.
      return reply.code(200).send({ status: "requested" });
    },
  });

  // POST /reunion/consent — LEGADO Model A: el REGISTRANTE responde /conectar o
  // /rechazar por el flujo ANTERIOR a esta conversion. El bot solo llega aqui si el
  // owner-accept Model B (POST /consent/respond-by-channel) devolvio 'none' (sin
  // consent_session pendiente para ese canal).
  typed.route({
    method: "POST",
    url: "/reunion/consent",
    config: sensitiveRouteRateLimit,
    schema: {
      body: consentBodySchema,
      response: { 200: consentResponseSchema },
    },
    handler: async (request, reply) => {
      const { channel, decision } = request.body;

      // Contacto del registrante por la PROPIEDAD de su canal. Sin canal conocido no hay
      // solicitud que correlacionar: respondemos 'not_found' (sin revelar nada).
      const registranteContactId = await deps.channelLinkRepo.findContactByChannel(
        channel.plataforma,
        channel.chatId,
      );
      if (registranteContactId === null) {
        return reply.code(200).send({ status: "not_found" });
      }

      const outcome: ReunionConsentResult = await deps.matchRepo.respondReunion({
        registranteContactId,
        decision,
      });

      if (outcome.outcome === "not_found") {
        return reply.code(200).send({ status: "not_found" });
      }

      if (outcome.outcome === "rejected") {
        // Cerrado sin compartir nada: avisamos amablemente al buscador (si tiene canal).
        if (outcome.buscador.contactId !== null && outcome.buscador.channelId !== null) {
          await deps.notificationRepo.create({
            contact_id: outcome.buscador.contactId,
            channel_id: outcome.buscador.channelId,
            tipo: "info",
            prioridad: "normal",
            payload: {
              mensaje: MENSAJE_RECHAZO_BUSCADOR,
              match_id: outcome.matchId,
            },
          });
        }
        return reply.code(200).send({ status: "rejected" });
      }

      if (outcome.outcome === "exchanged") {
        // DOBLE «SI» (legado Model A): el telefono YA NO se comparte (guardrail #1). El
        // camino legado no abre un relay real; avisamos a ambas partes de forma segura,
        // sin prometer una entrega automatica de contacto que no va a ocurrir aqui.
        const partes = [outcome.buscador, outcome.registrante];
        await Promise.all(
          partes
            .filter((parte) => parte.channelId !== null)
            .map((parte) =>
              deps.notificationRepo.create({
                contact_id: parte.contactId,
                channel_id: parte.channelId as string,
                tipo: "info",
                prioridad: "alta",
                payload: {
                  mensaje: MENSAJE_INTERCAMBIO_SEGURO,
                  match_id: outcome.matchId,
                },
              }),
            ),
        );
        return reply.code(200).send({ status: "exchanged" });
      }

      // 'accepted_waiting': acepto pero (anomalo) el buscador no figura aceptado; no se
      // intercambia. Defensa en profundidad: sin contacto compartido.
      return reply.code(200).send({ status: "accepted_waiting" });
    },
  });
}
