import type { DbClient } from "../client.js";
import { DbError } from "../errors.js";

// Repositorio de consentimiento bilateral y relay de contacto.
//
// Todas las operaciones atómicas sensibles (abrir relay, cerrar relay + borrar
// contacto, anonimizar auditoría) se ejecutan via plpgsql functions (`rpc()`) para
// garantizar atomicidad real en una sola transacción de BD (R2-1). El cliente
// supabase-js no puede abrir transacciones multi-sentencia directamente.
//
// PRIVACIDAD (guardrail #1): este repositorio NUNCA expone números de teléfono
// ni PII. Los channel_id son UUIDs internos; el contacto en claro solo viaja
// en la notificación punto a punto tras el doble consentimiento.

// ── Tipos públicos ──────────────────────────────────────────────────────────

/**
 * Estados válidos de consent_sessions.state.
 *
 * ÚNICA fuente de verdad para el conjunto de estados permitido por el CHECK de la
 * migración 0008 (`consent_sessions_state_check`). El estado inicial es 'pending'
 * (NO pending_a/pending_b): la progresión del doble opt-in la modelan los booleans
 * searcher_accepted / registrant_accepted (judgment-r3 item 8).
 *
 * Si esta lista deja de coincidir con el CHECK de 0008, los INSERT/UPDATE fallarían
 * en producción; el test de contrato espeja este conjunto contra el SQL real.
 */
export const CONSENT_SESSION_STATES = {
  PENDING: "pending",
  BOTH_ACCEPTED: "both_accepted",
  DECLINED: "declined",
  EXPIRED: "expired",
  FAILED_VERIFICATION: "failed_verification",
} as const;

export type ConsentSessionState =
  (typeof CONSENT_SESSION_STATES)[keyof typeof CONSENT_SESSION_STATES];

/** Resultado de la llamada a accept_consent_and_open_relay. */
export type ConsentRpcResult = "both_accepted" | "accepted_one" | "no_op";

/**
 * Resultado de declineConsent: espeja ConsentRpcResult para que el servicio trate
 * accept/decline de forma simetrica.
 *   - 'declined' : la fila ESTABA 'pending' y el UPDATE la terminó de verdad.
 *   - 'no_op'    : la fila YA NO estaba 'pending' (ya declinada/aceptada/expirada) —
 *                  el UPDATE no afectó ninguna fila. Evita que un botón de rechazo
 *                  viejo (LOW-2) corrompa una sesión ya 'both_accepted' con relay
 *                  activo (BLOCKER: ver declineConsent).
 */
export type DeclineConsentResult = "declined" | "no_op";

/**
 * Tope de filas de findAllPendingByRegistrantChannel (FIX MEDIUM). Sin cota, un
 * terremoto con N buscadores reportando al mismo dueño generaría N botones inline
 * sin límite (riesgo de exceder límites de la API de Telegram / UX degradada). 20 es
 * un tope holgado para un teclado inline legible; las MÁS ANTIGUAS (las que más
 * llevan esperando) se muestran primero (orden ASC).
 */
export const FIND_ALL_PENDING_LIMIT = 20;

/** Fila devuelta por close_relays_and_delete_contact (RETURNS TABLE). */
export interface CloseRelayRow {
  relay_id: string;
  other_channel_id: string;
}

/** Parte que está aceptando el consentimiento. */
export type ConsentParty = "searcher" | "registrant";

/**
 * Canales de las dos partes de una consent_session. Devuelto por getConsentParties
 * para que la ruta /consent/:id/respond derive SERVER-SIDE qué parte es el canal que
 * llama (B5): nunca se confía en que el cliente declare su rol. channel_id son UUIDs
 * internos; jamás PII.
 */
export interface ConsentParties {
  readonly searcherChannelId: string;
  readonly registrantChannelId: string;
}

/**
 * Referencia mínima a una consent_session pendiente, devuelta por las búsquedas
 * by-channel del owner-accept loop (Model B). Solo el id de la sesión; jamás PII.
 */
export interface PendingConsentRef {
  readonly consentId: string;
}

/**
 * Detalle SIN PII de una consent_session pendiente, para que el dueño ELIJA cuál
 * resolver cuando tiene varias a la vez (LOW-2). Solo el id de la sesión y su
 * marca de tiempo de creación: con eso el bot arma un label estable ("Solicitud 1 ·
 * hace 2 h") sin exponer nombres, edad, zona ni teléfono (guardrail #1). El tipo de
 * entidad (persona/mascota) NO se incluye: derivarlo exigiría un join a tablas con
 * PII vía match_id, y el tiempo basta para desambiguar de forma segura.
 */
export interface PendingConsentDetail {
  readonly consentId: string;
  readonly createdAt: string;
}

// ── Interfaz del repositorio ────────────────────────────────────────────────

/** Input para crear una consent_session. */
export interface OpenConsentSessionInput {
  readonly matchId: string;
  readonly searcherChannelId: string;
  readonly registrantChannelId: string;
  /** Expiry in hours. Defaults to 72 if not provided. */
  readonly ttlHours?: number;
}

/**
 * Minimum expired consent session shape returned by getExpiredPendingConsents.
 * Used by sweepExpiredConsents (judgment-r3 item 11).
 */
export interface ExpiredConsentSession {
  readonly id: string;
  readonly searcherChannelId: string;
  readonly registrantChannelId: string;
}

export interface ConsentRepo {
  /**
   * Crea una nueva consent_session para el match dado.
   * Retorna el id de la sesion creada.
   * Esto NO usa plpgsql: la creacion es una escritura simple INSERT
   * (la atomicidad del doble opt-in la gestiona accept_consent_and_open_relay).
   */
  openConsentSession(input: OpenConsentSessionInput): Promise<string>;

  /**
   * Llama a accept_consent_and_open_relay(p_consent_id, p_party).
   *
   * La función plpgsql ejecuta en una sola transacción:
   *   - Marca la parte como aceptada (searcher_accepted / registrant_accepted).
   *   - Si ambas aceptaron: crea el relay con ON CONFLICT DO NOTHING.
   *   - Si la sesión expiró, ya está resuelta, o el segundo accept concurrente
   *     llega tarde: devuelve 'no_op'.
   *
   * judgment-r3 items 6 y 8: SQL dinámico usa %I; estado = 'pending' + booleans.
   *
   * @returns ConsentRpcResult — el backend notifica solo si 'both_accepted'.
   */
  acceptConsent(consentId: string, party: ConsentParty): Promise<ConsentRpcResult>;

  /**
   * Llama a close_relays_and_delete_contact(p_contact_id).
   *
   * La función plpgsql (R2-1b) atomically:
   *   1. Busca relays activos del contacto.
   *   2. Para cada relay: cierra (state='closed') e inserta notificación al otro lado.
   *   3. Anonimiza las filas de auditoría (NULL en contact_id columns).
   *   4. Borra el contacto (cascade: channels, consent_sessions, relay_sessions).
   *
   * Returns the closed relay rows so the caller knows whom was notified
   * (judgment-r3 item 7: RETURNS TABLE(relay_id uuid, other_channel_id uuid)).
   *
   * NOTE: deletePersonAndOwner in secure-delete.ts must call this AFTER deleting
   * the person row (persons.contact_id is SET NULL, not CASCADE).
   */
  closeRelaysAndDeleteContact(contactId: string): Promise<CloseRelayRow[]>;

  /**
   * Anonymizes the contact_id columns of an auto_connection_audit row.
   * Allowed by the partial immutability trigger (R2-3): only contact_id nulling
   * is permitted; any structural update is blocked by the trigger.
   *
   * In normal operations this is called INSIDE close_relays_and_delete_contact
   * (atomically). This app-layer method is exposed for edge-case manual erasure.
   */
  anonymizeAuditContact(auditRowId: string): Promise<void>;

  /**
   * Returns consent_sessions where state = 'pending' AND expires_at < now().
   * Used by sweepExpiredConsents (judgment-r3 item 11). 'pending' is the only
   * non-terminal state (judgment-r3 item 8: no pending_a/pending_b).
   *
   * Returns only the fields needed by the sweep: id, searcher_channel_id,
   * registrant_channel_id (both camelCase in the return type).
   */
  getExpiredPendingConsents(): Promise<ExpiredConsentSession[]>;

  /**
   * Sets state='expired' for the given consent_session id.
   * Called by sweepExpiredConsents after collecting expired sessions.
   * Best-effort: the sweep catches per-session errors and continues.
   */
  markConsentExpired(consentId: string): Promise<void>;

  /**
   * Sets state='declined' (TERMINAL) for the given consent_session id — el "no" de
   * una parte queda firme y durable. Sin esto la fila seguiría 'pending' y
   * findPendingByRegistrantChannel la volvería a ofrecer a un /aceptar posterior,
   * reconectando con la parte que fue rechazada.
   *
   * BLOCKER corregido: el UPDATE lleva `AND state='pending'` (espeja la guarda de
   * accept_consent_and_open_relay). Sin esta guarda, un botón de rechazo VIEJO
   * (LOW-2, `csnt:rej:<id>`) tocado DESPUÉS de que la sesión ya avanzó a
   * 'both_accepted' (relay activo) la flipeaba a 'declined' sin tocar el relay:
   * dejaba el relay activo pero la fila declinada, notificaba un rechazo FALSO al
   * otro lado, y `findDeclinedBetween` bloqueaba el par para siempre (viola #28).
   *
   * @returns 'declined' si la fila SÍ estaba 'pending' y el UPDATE la afectó;
   *   'no_op' si ya no estaba 'pending' (ninguna fila afectada) — idempotente, el
   *   llamador NO debe notificar ni auditar como si hubiera declinado de verdad.
   */
  declineConsent(consentId: string): Promise<DeclineConsentResult>;

  /**
   * Devuelve los channel_id (searcher/registrant) de la consent_session dada, o null
   * si no existe. La ruta /consent/:id/respond lo usa para derivar SERVER-SIDE qué
   * parte es el canal que responde, sin confiar en lo que declare el cliente (B5).
   * SELECT searcher_channel_id, registrant_channel_id FROM consent_sessions WHERE id=.
   */
  getConsentParties(consentId: string): Promise<ConsentParties | null>;

  /**
   * Busca la consent_session PENDIENTE más reciente donde el canal dado es el
   * REGISTRANTE y aún no aceptó. La usa el owner-accept loop (Model B): cuando el
   * dueño responde /aceptar por comando global, el backend correlaciona su canal
   * con la sesión pendiente sin que el cliente declare el consent_id.
   *
   * SELECT id FROM consent_sessions
   *   WHERE registrant_channel_id = channelId
   *     AND state = 'pending' AND registrant_accepted = false
   *   ORDER BY created_at DESC LIMIT 1.
   *
   * Devuelve null si no hay ninguna (el llamador cae al flujo Model A). Solo el id;
   * nunca PII.
   */
  findPendingByRegistrantChannel(channelId: string): Promise<PendingConsentRef | null>;

  /**
   * Devuelve TODAS las consent_sessions PENDIENTES donde el canal dado es el
   * REGISTRANTE y aún no aceptó, ordenadas por created_at ASC (la más antigua
   * primero). Espeja `findPendingByRegistrantChannel` pero SIN colapsar N pendientes
   * a la más nueva: el owner-accept loop (LOW-2) las cuenta para decidir si resolver
   * sin fricción (una sola) o pedir al dueño que ELIJA cuál (varias). Un dueño puede
   * tener varias pending: varios finders reportan a la misma persona/mascota, o
   * registró varias entidades; todas comparten registrant_channel_id.
   *
   * SELECT id, created_at FROM consent_sessions
   *   WHERE registrant_channel_id = channelId
   *     AND state = 'pending' AND registrant_accepted = false
   *   ORDER BY created_at ASC
   *   LIMIT FIND_ALL_PENDING_LIMIT.
   *
   * Devuelve cada una como PendingConsentDetail (id + createdAt); nunca PII. Tope
   * FIND_ALL_PENDING_LIMIT (MEDIUM fix): sin cota, el teclado inline del bot
   * (consentChoiceKeyboard) generaría un botón por cada pending sin límite.
   */
  findAllPendingByRegistrantChannel(channelId: string): Promise<PendingConsentDetail[]>;

  /**
   * Busca la consent_session PENDIENTE más reciente entre un par de canales
   * (searcher = quien inicia, registrant = a quien se notifica). Anti-spam de
   * connectFoundPet: si ya hay una conexión de mascota pendiente entre el mismo
   * finder y el mismo dueño, NO se abre otra ni se vuelve a notificar.
   *
   * SELECT id FROM consent_sessions
   *   WHERE searcher_channel_id = searcherChannelId
   *     AND registrant_channel_id = registrantChannelId
   *     AND state = 'pending'
   *   ORDER BY created_at DESC LIMIT 1.
   *
   * Devuelve null si no hay ninguna. Solo el id; nunca PII.
   */
  findPendingBetween(
    searcherChannelId: string,
    registrantChannelId: string,
  ): Promise<PendingConsentRef | null>;

  /**
   * Busca la consent_session DECLINADA (state='declined', terminal) más reciente entre
   * un par de canales (searcher = quien inicia, registrant = a quien se notificó).
   *
   * Protección del "no" bilateral: si el mismo searcher ya recibió un rechazo firme del
   * mismo registrant, los flujos de conexión (rescatado/pet/reunion) NO abren otra sesión
   * ni vuelven a notificar. `findPendingBetween` solo ve las sesiones 'pending', así que
   * un "no" declinado quedaba invisible al chequeo pre-create; esta búsqueda cierra ese
   * hueco. Direccional (searcher→registrant): al que dijo "no" no se le re-pregunta, pero
   * él sí puede reabrir por acción afirmativa propia (invierte los roles).
   *
   * SELECT id FROM consent_sessions
   *   WHERE searcher_channel_id = searcherChannelId
   *     AND registrant_channel_id = registrantChannelId
   *     AND state = 'declined'
   *   ORDER BY created_at DESC LIMIT 1.
   *
   * Devuelve null si no hay ninguna. Solo el id; nunca PII.
   */
  findDeclinedBetween(
    searcherChannelId: string,
    registrantChannelId: string,
  ): Promise<PendingConsentRef | null>;
}

// ── Implementación ──────────────────────────────────────────────────────────

/** Creates the consent/relay repository bound to a Supabase service client. */
export function createConsentRepo(client: DbClient): ConsentRepo {
  return {
    async openConsentSession(input: OpenConsentSessionInput): Promise<string> {
      const ttlHours = input.ttlHours ?? 72;
      const expiresAt = new Date(Date.now() + ttlHours * 3_600_000).toISOString();

      const { data, error } = await client
        .from("consent_sessions")
        .insert({
          match_id: input.matchId,
          searcher_channel_id: input.searcherChannelId,
          registrant_channel_id: input.registrantChannelId,
          // Estado inicial ÚNICO 'pending' (judgment-r3 item 8): el CHECK de 0008 NO
          // admite pending_a/pending_b. La progresión la modelan los booleans.
          state: CONSENT_SESSION_STATES.PENDING,
          searcher_accepted: false,
          registrant_accepted: false,
          expires_at: expiresAt,
        })
        .select("id")
        .single<{ id: string }>();

      if (error) {
        throw new DbError(`openConsentSession falló: ${error.message}`, error.code);
      }
      if (!data) {
        throw new DbError("openConsentSession: INSERT no devolvió fila.");
      }
      return data.id;
    },

    async acceptConsent(
      consentId: string,
      party: ConsentParty,
    ): Promise<ConsentRpcResult> {
      // accept_consent_and_open_relay está declarada RETURNS text (escalar): devuelve
      // 'no_op' | 'accepted_one' | 'both_accepted'. Para una función escalar, PostgREST
      // responde el valor PELADO y supabase-js lo expone directamente en `data` (un
      // string) — NO envuelto en una fila. Por eso NO se usa `.select()` aquí (eso es
      // para RETURNS TABLE, como closeRelaysAndDeleteContact). El código previo hacía
      // `.select()` y leía `data[0].result`, que en un escalar es undefined → lanzaba
      // "respuesta vacía" y devolvía 500 AUNQUE el UPDATE de la BD sí se aplicaba
      // (searcher/registrant_accepted quedaba en true, relay abierto): el flujo Model B
      // completo estaba roto en prod. Ver rpc.test.ts (forma escalar real).
      const { data, error } = await (client.rpc("accept_consent_and_open_relay", {
        p_consent_id: consentId,
        p_party: party,
      }) as unknown as Promise<{
        data: ConsentRpcResult | null;
        error: { message: string; code?: string } | null;
      }>);

      if (error) {
        throw new DbError(`accept_consent_and_open_relay falló: ${error.message}`, error.code);
      }

      if (!data) {
        throw new DbError("accept_consent_and_open_relay: respuesta vacía de la BD");
      }

      return data;
    },

    async closeRelaysAndDeleteContact(contactId: string): Promise<CloseRelayRow[]> {
      const { data, error } = await (client
        .rpc("close_relays_and_delete_contact", {
          p_contact_id: contactId,
        })
        .select() as unknown as Promise<{ data: CloseRelayRow[] | null; error: { message: string; code?: string } | null }>);

      if (error) {
        throw new DbError(
          `close_relays_and_delete_contact falló: ${error.message}`,
          error.code,
        );
      }

      return data ?? [];
    },

    async anonymizeAuditContact(auditRowId: string): Promise<void> {
      // Partial-trigger-safe update: ONLY nulls the two contact_id columns.
      // Any other column change would be rejected by auto_connection_audit_guard().
      const { error } = await client
        .from("auto_connection_audit")
        .update({
          searcher_contact_id: null,
          registrant_contact_id: null,
        })
        .eq("id", auditRowId);

      if (error) {
        throw new DbError(`anonymizeAuditContact falló: ${error.message}`, error.code);
      }
    },

    async getExpiredPendingConsents(): Promise<ExpiredConsentSession[]> {
      // SELECT id, searcher_channel_id, registrant_channel_id
      // FROM consent_sessions
      // WHERE state = 'pending' AND expires_at < now()
      //
      // judgment-r3 item 8: 'pending' es el ÚNICO estado no terminal; pending_a/
      // pending_b no existen en el CHECK de 0008, así que filtramos por 'pending'.
      //
      // NOTE: we pass now() as a string because supabase-js's .eq()/.lt() take a
      // value comparable to the column type; ISO timestamp works for timestamptz.
      const now = new Date().toISOString();
      const { data, error } = await (client
        .from("consent_sessions")
        .select("id, searcher_channel_id, registrant_channel_id")
        .eq("state", CONSENT_SESSION_STATES.PENDING)
        .lt("expires_at", now) as unknown as Promise<{
        data: Array<{
          id: string;
          searcher_channel_id: string;
          registrant_channel_id: string;
        }> | null;
        error: { message: string; code?: string } | null;
      }>);

      if (error) {
        throw new DbError(`getExpiredPendingConsents falló: ${error.message}`, error.code);
      }

      return (data ?? []).map((row) => ({
        id: row.id,
        searcherChannelId: row.searcher_channel_id,
        registrantChannelId: row.registrant_channel_id,
      }));
    },

    async markConsentExpired(consentId: string): Promise<void> {
      // UPDATE consent_sessions SET state='expired' WHERE id=consentId
      const { error } = await (client
        .from("consent_sessions")
        .update({ state: CONSENT_SESSION_STATES.EXPIRED })
        .eq("id", consentId) as unknown as Promise<{
        data: null;
        error: { message: string; code?: string } | null;
      }>);

      if (error) {
        throw new DbError(`markConsentExpired falló: ${error.message}`, error.code);
      }
    },

    async declineConsent(consentId: string): Promise<DeclineConsentResult> {
      // UPDATE consent_sessions SET state='declined'
      // WHERE id=consentId AND state='pending'
      //
      // El filtro `state='pending'` es la guarda del BLOCKER: sin él, un decline
      // sobre una fila que ya avanzó (p. ej. 'both_accepted' con relay activo)
      // la corrompería igual. `.select("id")` (solo tras `.update()`) hace que
      // Supabase devuelva las filas REALMENTE afectadas por el UPDATE; si viene
      // vacío, el filtro `state='pending'` no matcheó nada → no_op.
      const { data, error } = await (client
        .from("consent_sessions")
        .update({ state: CONSENT_SESSION_STATES.DECLINED })
        .eq("id", consentId)
        .eq("state", CONSENT_SESSION_STATES.PENDING)
        .select("id") as unknown as Promise<{
        data: Array<{ id: string }> | null;
        error: { message: string; code?: string } | null;
      }>);

      if (error) {
        throw new DbError(`declineConsent falló: ${error.message}`, error.code);
      }

      return (data?.length ?? 0) > 0 ? "declined" : "no_op";
    },

    async getConsentParties(consentId: string): Promise<ConsentParties | null> {
      // SELECT searcher_channel_id, registrant_channel_id
      // FROM consent_sessions WHERE id = consentId
      //
      // Lectura mínima para que la ruta correlacione el canal que responde con su
      // rol (searcher/registrant) SIN exponer PII: ambos son UUIDs internos (B5).
      const { data, error } = await client
        .from("consent_sessions")
        .select("searcher_channel_id, registrant_channel_id")
        .eq("id", consentId)
        .maybeSingle<{
          searcher_channel_id: string;
          registrant_channel_id: string;
        }>();

      if (error) {
        throw new DbError(`getConsentParties falló: ${error.message}`, error.code);
      }
      if (!data) return null;

      return {
        searcherChannelId: data.searcher_channel_id,
        registrantChannelId: data.registrant_channel_id,
      };
    },

    async findPendingByRegistrantChannel(
      channelId: string,
    ): Promise<PendingConsentRef | null> {
      // SELECT id FROM consent_sessions
      // WHERE registrant_channel_id = channelId
      //   AND state = 'pending' AND registrant_accepted = false
      // ORDER BY created_at DESC LIMIT 1
      //
      // 'pending' es el ÚNICO estado no terminal (judgment-r3 item 8). El filtro
      // registrant_accepted=false evita re-procesar un "sí" ya emitido por el dueño.
      const { data, error } = await client
        .from("consent_sessions")
        .select("id")
        .eq("registrant_channel_id", channelId)
        .eq("state", CONSENT_SESSION_STATES.PENDING)
        .eq("registrant_accepted", false)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle<{ id: string }>();

      if (error) {
        throw new DbError(`findPendingByRegistrantChannel falló: ${error.message}`, error.code);
      }
      if (!data) return null;

      return { consentId: data.id };
    },

    async findAllPendingByRegistrantChannel(
      channelId: string,
    ): Promise<PendingConsentDetail[]> {
      // SELECT id, created_at FROM consent_sessions
      // WHERE registrant_channel_id = channelId
      //   AND state = 'pending' AND registrant_accepted = false
      // ORDER BY created_at ASC
      //
      // Mismos filtros que findPendingByRegistrantChannel; la diferencia es que NO
      // colapsa a una (sin .maybeSingle()): devuelve todas (hasta el tope) para que el
      // dueño elija cuál resolver (LOW-2). Orden ASC → label estable "Solicitud 1, 2, ...".
      // LIMIT FIND_ALL_PENDING_LIMIT (MEDIUM fix): cota dura al tamaño del teclado inline.
      const { data, error } = await (client
        .from("consent_sessions")
        .select("id, created_at")
        .eq("registrant_channel_id", channelId)
        .eq("state", CONSENT_SESSION_STATES.PENDING)
        .eq("registrant_accepted", false)
        .order("created_at", { ascending: true })
        .limit(FIND_ALL_PENDING_LIMIT) as unknown as Promise<{
        data: Array<{ id: string; created_at: string }> | null;
        error: { message: string; code?: string } | null;
      }>);

      if (error) {
        throw new DbError(
          `findAllPendingByRegistrantChannel falló: ${error.message}`,
          error.code,
        );
      }

      return (data ?? []).map((row) => ({
        consentId: row.id,
        createdAt: row.created_at,
      }));
    },

    async findPendingBetween(
      searcherChannelId: string,
      registrantChannelId: string,
    ): Promise<PendingConsentRef | null> {
      // SELECT id FROM consent_sessions
      // WHERE searcher_channel_id = searcherChannelId
      //   AND registrant_channel_id = registrantChannelId
      //   AND state = 'pending'
      // ORDER BY created_at DESC LIMIT 1
      //
      // Anti-spam: si el finder ya tiene una conexión pendiente con el mismo dueño,
      // el llamador (connectFoundPet) NO abre otra ni re-notifica. 'pending' es el
      // único estado no terminal (judgment-r3 item 8).
      const { data, error } = await client
        .from("consent_sessions")
        .select("id")
        .eq("searcher_channel_id", searcherChannelId)
        .eq("registrant_channel_id", registrantChannelId)
        .eq("state", CONSENT_SESSION_STATES.PENDING)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle<{ id: string }>();

      if (error) {
        throw new DbError(`findPendingBetween falló: ${error.message}`, error.code);
      }
      if (!data) return null;

      return { consentId: data.id };
    },

    async findDeclinedBetween(
      searcherChannelId: string,
      registrantChannelId: string,
    ): Promise<PendingConsentRef | null> {
      // SELECT id FROM consent_sessions
      // WHERE searcher_channel_id = searcherChannelId
      //   AND registrant_channel_id = registrantChannelId
      //   AND state = 'declined'
      // ORDER BY created_at DESC LIMIT 1
      //
      // Protección del "no" bilateral: espeja findPendingBetween cambiando SOLO el filtro
      // de estado a 'declined' (terminal). Un rechazo firme searcher→registrant suprime la
      // reapertura automática por la otra parte; el declinante sí puede reabrir invirtiendo
      // los roles (searcher/registrant), en cuyo caso esta búsqueda devuelve null.
      const { data, error } = await client
        .from("consent_sessions")
        .select("id")
        .eq("searcher_channel_id", searcherChannelId)
        .eq("registrant_channel_id", registrantChannelId)
        .eq("state", CONSENT_SESSION_STATES.DECLINED)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle<{ id: string }>();

      if (error) {
        throw new DbError(`findDeclinedBetween falló: ${error.message}`, error.code);
      }
      if (!data) return null;

      return { consentId: data.id };
    },
  };
}
