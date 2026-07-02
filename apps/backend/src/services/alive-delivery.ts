import type { AliveMessagesRepo, NotificationRepo } from "db";

// Entrega de mensajes "estoy vivo" a un buscador. COMPARTIDO por dos caminos:
//   1. POST /matches/:id/confirm (entrega en caliente al confirmar un match).
//   2. El sweep de re-entrega (Work-unit 2): reintenta los que quedaron pendientes.
//
// Un solo sitio construye el payload y decide la entrega, de modo que la lógica
// guardrail-crítica (redacción de menores + privacidad) NO se duplica entre ambos.
//
// IDEMPOTENCIA (issue #16): la migración 0012 añade un índice único parcial sobre
// notifications (contact_id, payload->>'alive_message_id') WHERE tipo='mensaje_entregado'.
// Un segundo intento concurrente de entregar el MISMO mensaje al MISMO buscador choca
// con unique_violation (23505); aquí lo tratamos como "ya encolado" (no como error) y
// marcamos igualmente el mensaje. Orden: crear la notificación PRIMERO, marcar DESPUÉS
// → nunca perder; el índice único → nunca duplicar al mismo buscador.

/**
 * Aviso REDACTADO cuando la persona buscada es MENOR (guardrail #2 antitrata).
 * NUNCA revela la zona ni el contenido/audio del mensaje "estoy vivo": solo informa
 * que existe un mensaje y deriva a una entidad verificada, que confirma la entrega
 * de un menor. Es la variante Option B de la entrega segura para menores.
 */
export const REDACTED_MINOR_MESSAGE =
  "Hay un mensaje relacionado con tu busqueda. Por la proteccion de las personas menores de edad, " +
  "una entidad verificada se pondra en contacto contigo para acompanarte de forma segura. Gracias por confiar en SomosVenezuela.";

/** Codigo Postgres de unique_violation (dispara la guarda de idempotencia). */
const PG_UNIQUE_VIOLATION = "23505";

/**
 * Detecta un unique_violation de Postgres/PostgREST de forma ESTRUCTURAL (por
 * `code`), para no acoplar este servicio al tipo `DbError` de otro paquete.
 */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === PG_UNIQUE_VIOLATION
  );
}

/** Logger mínimo requerido (compatible con `request.log` de Fastify y `app.log`). */
export interface DeliveryLogger {
  error(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Contexto mínimo para entregar a UN buscador. `buscadorContactId` es SIEMPRE no nulo
 * en el punto de entrega (la ruta/el sweep ya descartaron búsquedas anónimas).
 */
export interface AliveDeliveryContext {
  readonly buscadorContactId: string;
  readonly channelId: string | null;
  readonly personId: string;
  readonly isMinor: boolean;
  /** id del match que originó la entrega (referencia interna en el payload). */
  readonly matchId: string;
}

/** Subconjunto de AliveMessage necesario para construir el payload de entrega. */
export interface AliveDeliveryMessage {
  readonly id: string;
  readonly autorNombre: string;
  readonly contenido: string;
  readonly zona: string | null;
}

/**
 * Construye el payload SEGURO de una notificación 'mensaje_entregado'. PURA (sin I/O).
 *
 * GUARDRAIL #2 (antitrata): si la persona buscada es MENOR, redacta — sin zona ni
 * contenido; solo el aviso que deriva a una entidad verificada.
 * GUARDRAIL #1 (privacidad): nunca lleva el teléfono ni el contact_id del buscador;
 * solo el contenido auto-escrito por el autor + ids internos.
 */
export function buildAliveDeliveryPayload(
  msg: AliveDeliveryMessage,
  ctx: AliveDeliveryContext,
): Record<string, unknown> {
  if (ctx.isMinor) {
    return {
      mensaje: REDACTED_MINOR_MESSAGE,
      match_id: ctx.matchId,
      person_id: ctx.personId,
      alive_message_id: msg.id,
      redacted: true as const,
    };
  }
  return {
    mensaje: `Mensaje de ${msg.autorNombre}${msg.zona ? ` (zona: ${msg.zona})` : ""}: ${msg.contenido}`,
    match_id: ctx.matchId,
    person_id: ctx.personId,
    alive_message_id: msg.id,
  };
}

/**
 * Resultado de intentar entregar UN mensaje:
 *   - "delivered": la notificación se encoló en este intento.
 *   - "duplicate": otro flujo ya la había encolado (unique_violation); no es un fallo.
 *   - "failed": fallo transitorio al crear la notificación; queda pendiente para reintento.
 */
export type AliveDeliveryOutcome = "delivered" | "duplicate" | "failed";

export interface AliveDeliveryDeps {
  readonly notificationRepo: Pick<NotificationRepo, "create">;
  readonly aliveMessagesRepo: Pick<AliveMessagesRepo, "markDelivered">;
}

/**
 * Entrega UN mensaje "estoy vivo" a un buscador, de forma IDEMPOTENTE y best-effort.
 * NUNCA lanza: un fallo devuelve "failed" para que el llamador continúe con los demás.
 *
 * Ver la nota de cabecera de este módulo para el modelo de idempotencia (índice único
 * 0012 + orden notificar-antes-de-marcar).
 */
export async function deliverAliveMessage(
  deps: AliveDeliveryDeps,
  msg: AliveDeliveryMessage,
  ctx: AliveDeliveryContext,
  log: DeliveryLogger,
): Promise<AliveDeliveryOutcome> {
  let outcome: AliveDeliveryOutcome;
  try {
    await deps.notificationRepo.create({
      contact_id: ctx.buscadorContactId,
      channel_id: ctx.channelId,
      tipo: "mensaje_entregado",
      prioridad: "alta",
      payload: buildAliveDeliveryPayload(msg, ctx),
    });
    outcome = "delivered";
  } catch (err: unknown) {
    if (!isUniqueViolation(err)) {
      // Fallo transitorio: dejamos el mensaje pendiente (no lo marcamos). El sweep lo
      // reintentará. Observabilidad sin PII (solo ids internos).
      log.error(
        { err, matchId: ctx.matchId, personId: ctx.personId, aliveMessageId: msg.id },
        "alive-messages: failed to deliver message",
      );
      return "failed";
    }
    // Idempotencia: otro flujo concurrente ya encoló ESTA misma entrega al MISMO
    // buscador. No es un fallo; caemos a markDelivered para cerrar el mensaje.
    outcome = "duplicate";
  }

  // Alcanzado tanto en "delivered" como en "duplicate": la entrega existe exactamente
  // una vez. Marcamos el mensaje como entregado.
  try {
    await deps.aliveMessagesRepo.markDelivered(msg.id);
  } catch (err: unknown) {
    // La notificación YA está encolada una vez, pero no pudimos marcar el mensaje. No
    // es fatal: queda entregado=false y el sweep lo reintentará; ese reintento volverá
    // a chocar con el índice único ("duplicate") y reintentará marcar.
    log.error(
      { err, matchId: ctx.matchId, personId: ctx.personId, aliveMessageId: msg.id },
      "alive-messages: notification enqueued but failed to mark delivered",
    );
  }
  return outcome;
}
