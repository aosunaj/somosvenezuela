-- SomosVenezuela · Migración 0015_rls_schema_migrations
-- Cierra el advisor `rls_disabled_in_public` (nivel ERROR) sobre la única tabla
-- que quedaba sin RLS: public.schema_migrations (el ledger del runner). Es el
-- hallazgo LITERAL del email de seguridad de Supabase.
--
-- RIESGO CERRADO: schema_migrations tenía grants COMPLETOS a anon/authenticated
-- (select/insert/update/delete/...). No es solo fuga de metadata: con la anon key
-- se podía BORRAR filas del ledger (forzar re-ejecución de migraciones) o INSERTAR
-- el nombre de una migración pendiente para que el runner la SALTE — p. ej. impedir
-- que una migración de seguridad se aplique. Integridad del pipeline de deploy.
--
-- SEGURIDAD DEL RUNNER (por qué no rompe el deploy): el runner (packages/db/src/
-- migrate.ts) conecta vía DATABASE_URL y ejecuta `create table if not exists
-- schema_migrations` en cada arranque → su rol de conexión ES el dueño de la tabla
-- (verificado: owner = postgres, force_rls = false). Los dueños están EXENTOS del
-- RLS de su propia tabla (salvo FORCE ROW LEVEL SECURITY, que NO activamos). Además
-- service_role tiene BYPASSRLS. Por tanto INSERT/SELECT del ledger siguen funcionando;
-- solo anon/authenticated quedan denegados.
--
-- Patrón idéntico al de las tablas internas en 0002: RLS deny-all (sin políticas)
-- + revoke de las claves públicas (defensa en profundidad).
--
-- IDEMPOTENCIA: enable RLS y revoke son idempotentes (re-aplicar es no-op). El
-- runner además gatea por el propio ledger.

alter table public.schema_migrations enable row level security;

revoke all on public.schema_migrations from anon, authenticated;
