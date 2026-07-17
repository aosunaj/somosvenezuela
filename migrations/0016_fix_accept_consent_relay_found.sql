-- SomosVenezuela · Migración 0016_fix_accept_consent_relay_found
-- Arregla un bug CRÍTICO en accept_consent_and_open_relay (Model B): el relay
-- NUNCA se abría, ni siquiera con doble consentimiento. Las familias podían
-- aceptar pero jamás quedaban conectadas.
--
-- CAUSA RAÍZ (confirmada en Postgres 17 real): la versión de 0008 usaba
-- `EXECUTE format('update ... returning ...') ... INTO v_state, ...` (SQL dinámico
-- por %I). Tras un `EXECUTE ... INTO` sobre un UPDATE...RETURNING dinámico,
-- Postgres deja la variable especial `FOUND` en FALSE aunque la fila SÍ se haya
-- actualizado y `v_state` se capture correctamente. Como el cuerpo hacía
-- `if not found then return 'no_op'` justo después, la función SALÍA con 'no_op'
-- ANTES de llegar al `insert into relay_sessions`. Efecto observado en prod:
-- consent_sessions llegaba a state='both_accepted' (el UPDATE persistía) pero
-- relay_sessions quedaba con 0 inserts de por vida; los endpoints devolvían
-- 'waiting'/'noop' en lugar de 'relay_opened'. El bug estuvo enmascarado por el
-- 500 de acceptConsent (repo leía mal el escalar del RPC, fix en migración de
-- código / PR #33); al arreglarse ese 500 quedó al descubierto este.
--
-- ARREGLO: reemplazar el `EXECUTE format(...)` por un UPDATE ESTÁTICO equivalente.
-- Con un UPDATE...RETURNING...INTO estático, `FOUND` y la captura de `v_state`
-- son fiables. La semántica es idéntica a 0008:
--   · marca la columna de la parte que acepta (idempotente por OR),
--   · pasa a 'both_accepted' solo si la OTRA parte ya había aceptado (valores
--     PREVIOS de la fila, evaluados en el mismo UPDATE),
--   · lazy-expiry (expires_at > now()) y guard state='pending' intactos,
--   · abre el relay con ON CONFLICT DO NOTHING (doble-accept concurrente → un
--     único relay; el segundo cae a no_op por el guard state='pending').
--
-- IDEMPOTENCIA: create or replace; re-aplicar es no-op. No toca tablas ni datos.

create or replace function public.accept_consent_and_open_relay(
  p_consent_id uuid,
  p_party      text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state         text;
  v_searcher_ch   uuid;
  v_registrant_ch uuid;
begin
  if p_party not in ('searcher', 'registrant') then
    raise exception 'accept_consent_and_open_relay: p_party debe ser ''searcher'' o ''registrant''';
  end if;

  -- UPDATE estático (no dinámico): FOUND y RETURNING...INTO fiables. Marca la
  -- columna de la parte que acepta y transiciona a both_accepted si la otra parte
  -- ya había aceptado (valores previos de la fila en el mismo UPDATE).
  update public.consent_sessions
  set searcher_accepted   = searcher_accepted   or (p_party = 'searcher'),
      registrant_accepted = registrant_accepted or (p_party = 'registrant'),
      state = case
                when (p_party = 'searcher'   and registrant_accepted)
                  or (p_party = 'registrant' and searcher_accepted)
                then 'both_accepted'
                else state
              end
  where id = p_consent_id
    and state = 'pending'
    and expires_at > now()
  returning state, searcher_channel_id, registrant_channel_id
  into v_state, v_searcher_ch, v_registrant_ch;

  if not found then
    -- Sesión expirada, ya resuelta, o segundo accept concurrente que llegó tarde.
    return 'no_op';
  end if;

  if v_state = 'both_accepted' then
    -- Abrir el relay: UNIQUE(consent_session_id) + ON CONFLICT DO NOTHING garantizan
    -- exactamente un relay aunque dos accepts concurrentes lleguen aquí.
    insert into public.relay_sessions (
      consent_session_id,
      party_a_channel_id,
      party_b_channel_id,
      state
    )
    values (p_consent_id, v_searcher_ch, v_registrant_ch, 'active')
    on conflict (consent_session_id) do nothing;

    return 'both_accepted';
  end if;

  return 'accepted_one';
end;
$$;
