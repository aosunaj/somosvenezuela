-- SomosVenezuela · Migración 0011_notifications_mensaje_entregado
-- Spec 06 Slice 2: async delivery of "estoy vivo" messages when a match is confirmed.
--
-- RATIONALE: The notifications table has an unnamed CHECK constraint on the `tipo`
-- column (auto-named notifications_tipo_check by PostgreSQL) that only allows
-- 'match', 'alerta', 'info'. This migration drops that constraint and adds a new
-- one that also permits 'mensaje_entregado' — the tipo used when delivering an
-- alive-message notification to the searching family ("buscador") at confirm time.
--
-- GUARDRAIL #4 (la IA sugiere, los humanos confirman): delivery only happens here,
-- triggered by POST /matches/:id/confirm after a human confirms the match. Never
-- automatic.
--
-- GUARDRAIL #1 (privacidad): the payload carries only the author's self-authored
-- content + internal ids. Never the buscador's phone or contact_id.
--
-- IDEMPOTENCY: we DROP CONSTRAINT IF EXISTS before re-adding it, so the migration
-- is safe to re-run even if it partially applied (e.g. the drop succeeded but the
-- add did not, or the ledger lost track). The live constraint is named
-- notifications_tipo_check (PostgreSQL's auto-generated name for the tipo CHECK).

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_tipo_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_tipo_check
  CHECK (tipo IN ('match', 'alerta', 'info', 'mensaje_entregado'));
