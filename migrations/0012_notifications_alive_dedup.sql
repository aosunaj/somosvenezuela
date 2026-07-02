-- SomosVenezuela · Migración 0012_notifications_alive_dedup
-- Issue #16 (follow-up de Spec 06 Slice 2): idempotencia de la entrega de mensajes
-- "estoy vivo" + soporte para el sweep de re-entrega.
--
-- PROBLEMA: markDelivered no era idempotente a nivel de mensaje. Dos matches
-- distintos hacia la misma persona, confirmados casi a la vez y resueltos al MISMO
-- buscador, podían encolar la MISMA notificación de entrega dos veces (ambos flujos
-- leían el mensaje pendiente antes de que ninguno marcara entregado=true).
--
-- FIX: índice único parcial que hace idempotente la entrega A NIVEL DE NOTIFICACIÓN,
-- por (contact_id, alive_message_id) y solo para tipo='mensaje_entregado'. Mantiene el
-- orden notificar-primero-marcar-después (→ NUNCA PERDER) y cubre la CARRERA de
-- confirmaciones concurrentes: dos flujos que entregan el MISMO mensaje al MISMO buscador
-- casi a la vez conviven como notifs 'pendientes' (payload intacto) y el 2do INSERT choca
-- (unique_violation, 23505); el backend lo trata como "ya encolado".
--
-- ALCANCE (sin sobrevender): NO es "exactamente una vez" DURABLE. Ver el bloque SCRUB:
-- una vez enviada+scrubbeada la 1ra notif, el slot del índice queda libre. Si
-- markDelivered falla tras crear la notif y el poller la envía+scrubbea antes de que el
-- sweep reintente, se entrega una 2da vez. Es un duplicado en un camino de fallo raro,
-- aceptado como mal menor (duplicar < perder). Fix durable (columna dedup no scrubbeada)
-- = follow-up del issue #16.
--
-- SEMÁNTICA: `entregado` (en alive_messages) es un booleano GLOBAL por mensaje: el aviso
-- llega al PRIMER buscador cuyo match se confirma; buscadores adicionales de la misma
-- persona NO reciben copia (limitación pre-existente de Slice 2). El contact_id en la
-- clave defiende contra el doble-insert al MISMO buscador en la carrera.
--
-- SCRUB: markSent pone payload=NULL al enviar. Entonces payload->>'alive_message_id'
-- pasa a NULL y, como los NULL son DISTINTOS en un índice único, las filas ya enviadas
-- no colisionan. Por eso la guarda solo sostiene la ventana de la carrera (notif
-- 'pendiente', payload intacto), NO el camino de fallo descrito arriba en ALCANCE.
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
