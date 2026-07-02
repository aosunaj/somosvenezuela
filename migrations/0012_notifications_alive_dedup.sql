-- SomosVenezuela · Migración 0012_notifications_alive_dedup
-- Issue #16 (follow-up de Spec 06 Slice 2): idempotencia de la entrega de mensajes
-- "estoy vivo" + soporte para el sweep de re-entrega.
--
-- PROBLEMA: markDelivered no era idempotente a nivel de mensaje. Dos matches
-- distintos hacia la misma persona, confirmados casi a la vez y resueltos al MISMO
-- buscador, podían encolar la MISMA notificación de entrega dos veces (ambos flujos
-- leían el mensaje pendiente antes de que ninguno marcara entregado=true).
--
-- FIX: índice único parcial que hace la entrega idempotente A NIVEL DE NOTIFICACIÓN,
-- por (contact_id, alive_message_id) y solo para tipo='mensaje_entregado'. El segundo
-- INSERT concurrente choca (unique_violation, 23505) y el backend lo trata como "ya
-- encolado". Mantiene el orden actual (notificar primero, marcar después → nunca
-- perder) y a la vez elimina el duplicado (nunca duplicar al MISMO buscador).
--
-- SEMÁNTICA (a propósito): la clave incluye contact_id. Dos buscadores DISTINTOS que
-- buscan a la misma persona reciben cada uno su copia — eso es correcto, no es un
-- duplicado. Solo se deduplica el MISMO mensaje al MISMO buscador.
--
-- SCRUB: markSent pone payload=NULL al enviar. Entonces payload->>'alive_message_id'
-- pasa a NULL y, como los NULL son DISTINTOS en un índice único, las filas ya enviadas
-- no colisionan. La guarda solo necesita sostenerse mientras la notificación está
-- 'pendiente' (payload intacto), que es exactamente la ventana de la carrera.
--
-- IDEMPOTENCIA DDL: IF NOT EXISTS para que la migración sea segura de re-aplicar.

CREATE UNIQUE INDEX IF NOT EXISTS notifications_mensaje_entregado_uniq
  ON notifications (contact_id, (payload ->> 'alive_message_id'))
  WHERE tipo = 'mensaje_entregado';

-- Índice auxiliar para el sweep de re-entrega (Work-unit 2): localiza alive_messages
-- pendientes (entregado=false) por persona. Parcial para mantenerlo pequeño.
CREATE INDEX IF NOT EXISTS alive_messages_pending_person_idx
  ON alive_messages (person_id)
  WHERE entregado = false;
