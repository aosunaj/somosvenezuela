-- SomosVenezuela · Migración 0013_consent_channel_pair_idx
-- Follow-up #2 del guard de "consent declinado" (PR #28): índice de soporte para el
-- lookup por par de canales.
--
-- PROBLEMA: por cada intento de reunión Model B (rescatado, pet, reunion) el guard hace
-- DOS consultas contra consent_sessions —findPendingBetween (anti-spam) y
-- findDeclinedBetween (protección del "no")— filtrando por el par direccional
-- (searcher_channel_id, registrant_channel_id) + state, con ORDER BY created_at DESC LIMIT 1.
-- Los únicos índices de la tabla son por match_id (0008), así que ambas queries caían en
-- seq scan sobre consent_sessions. Correcto con pocos datos, pero degrada al crecer la tabla,
-- y es un camino caliente: se ejecuta en TODA solicitud de reunión.
--
-- FIX: índice compuesto (searcher_channel_id, registrant_channel_id, state, created_at desc).
--   · Las dos columnas de canal resuelven el par direccional (igualdades).
--   · state distingue 'pending' vs 'declined' → un solo índice sirve a ambos call-sites.
--   · created_at desc satisface el ORDER BY ... LIMIT 1 sin sort adicional.
-- Total (no parcial) a propósito: los dos estados consultados son distintos según el
-- call-site, así que state va como columna del índice, no como predicado WHERE.
--
-- IDEMPOTENCIA DDL: IF NOT EXISTS para que la migración sea segura de re-aplicar (el runner
-- ya la gatea por el ledger schema_migrations, pero mantenemos la convención del repo).
-- Sin CONCURRENTLY: el runner aplica cada archivo dentro de una transacción por archivo
-- (packages/db/src/migrate.ts), y CREATE INDEX CONCURRENTLY no puede correr en una transacción.
-- consent_sessions es de bajo volumen, así que el lock del CREATE INDEX normal es despreciable.

create index if not exists consent_sessions_channel_pair_idx
  on public.consent_sessions (searcher_channel_id, registrant_channel_id, state, created_at desc);
