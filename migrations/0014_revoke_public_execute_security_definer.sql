-- SomosVenezuela · Migración 0014_revoke_public_execute_security_definer
-- Blindaje: quitar EXECUTE a PUBLIC/anon/authenticated de las funciones
-- SECURITY DEFINER expuestas en el esquema public. Cierra el advisor de Supabase
-- `anon_security_definer_function_executable` / `authenticated_...`.
--
-- CAUSA RAÍZ: en Postgres toda función nace con un grant EXECUTE por defecto a
-- PUBLIC. Las migraciones 0003/0004/0008 concedieron EXECUTE a `service_role`
-- (intención explícita: "solo backend"), pero NUNCA revocaron ese default a
-- PUBLIC. Resultado: las cinco funciones eran invocables por cualquiera con la
-- anon key vía /rest/v1/rpc/<fn>, y al ser SECURITY DEFINER corren como el owner
-- (postgres) → SE SALTAN el RLS de las tablas. El RLS deny-all de 0002/0008 no
-- protege esta superficie.
--
-- IMPACTO REAL cerrado (guardrails #1, #2, #4):
--   · accept_consent_and_open_relay → abrir el relay aceptando el consentimiento
--     en nombre de una parte, enumerando consent_id → rompe el doble consentimiento.
--   · close_relays_and_delete_contact → cerrar relays y borrar contactos arbitrarios
--     (erasure/DoS).
--   · auto_connection_audit_guard → función de trigger que jamás debe ser callable.
--   · search_persons_public / search_pets_public → leen solo vistas *_public (sin
--     PII ni menores); anon era intencional (0003/0004) pero la web ya no usa la
--     anon key (habla con el backend Fastify), así que se cierran también: mínima
--     superficie expuesta (principio "privacidad primero").
--
-- SIN IMPACTO FUNCIONAL: verificado que web (apps/web/src/api/*) y bots hablan
-- solo con el backend vía fetch(VITE_BACKEND_URL); packages/db usa service_role
-- (BYPASSRLS). Nadie legítimo llama a estas RPC con la anon key.
--
-- IDEMPOTENCIA: REVOKE es naturalmente idempotente (revocar un grant inexistente
-- es no-op, no error). El runner además gatea por el ledger schema_migrations.
-- Mantenemos service_role con su grant explícito intacto (no lo tocamos).

-- ── Funciones sensibles del flujo de reencuentro (Model B) ─────────────────
revoke execute on function public.accept_consent_and_open_relay(uuid, text)
  from public, anon, authenticated;

revoke execute on function public.close_relays_and_delete_contact(uuid)
  from public, anon, authenticated;

-- ── Función de trigger: nunca debe ser invocable directamente ──────────────
revoke execute on function public.auto_connection_audit_guard()
  from public, anon, authenticated;

-- ── Búsqueda pública difusa: solo la usa el backend (service_role) ─────────
revoke execute on function public.search_persons_public(text, text)
  from public, anon, authenticated;

revoke execute on function public.search_pets_public(text, text)
  from public, anon, authenticated;
