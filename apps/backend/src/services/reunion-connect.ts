import { isConnectableEstado } from "core";
import type {
  ChannelLinkRepo,
  ConsentRepo,
  MatchRepo,
  NotificationRepo,
  PersonRepo,
  RelayRepo,
} from "db";

// Servicio de CONEXION de reencuentro persona<->persona (conversion Model A -> Model B).
//
// Espeja el Model B de PERSONA rescatada (services/rescatado.ts reportRescatado): el
// BUSCADOR elige una persona de sus resultados de busqueda y este servicio la conecta
// con QUIEN LA REGISTRO (el registrante/dueno) de forma AUTOMATICA y SIN telefono. Antes
// (Modelo A) el doble "si" hacia viajar el telefono de cada parte en el payload de la
// notificacion de intercambio (`encolarIntercambio`, routes/reunion.ts); eso DESAPARECE.
//
// A diferencia de rescatado/pet-reunion, aqui el match YA EXISTE (lo crea el pipeline de
// matching cuando el buscador registra su busqueda): este servicio NO crea un match
// nuevo, solo lo CORRELACIONA (matchRepo.findReunionCandidate, de solo lectura — no muta
// las columnas Modelo A `consentimiento_*`/`reunion_estado`, que quedan como legado).
//
// GATES OBLIGATORIOS (van a minor/human_review, NUNCA auto-conectan):
//   1. GATE DE MENORES (historico del reencuentro, preservado tal cual esta en
//      produccion hoy: edad<18 O fila en `minors`; edad NULL NO bloquea). NO se
//      endurece aqui (ver ReunionCandidate.isMinor en packages/db/repos/match.ts).
//   2. GATE DE ESTADO (guardrail #3): la persona buscada debe estar en la allow-list
//      CONNECTABLE_ESTADOS (core, fuente unica de verdad, reusada tambien por
//      rescatado.ts y match.ts/respondReunion). Cualquier otro valor (resuelto:
//      'reunida'/'a_salvo'; fallecido: 'fallecida'; o desconocido/null) va a revision
//      humana, NUNCA auto-conecta.
//
// Fuera de esos gates: se AUTO-CONECTA por consentimiento bilateral + relay, igual que
// rescatado/pet-reunion. El consentimiento del buscador es SINCRONO (esta en
// conversacion): se PRE-ACEPTA; solo el REGISTRANTE debera /aceptar para completar el
// doble si (ese loop ya existe: POST /consent/respond-by-channel).
//
// PRIVACIDAD (guardrail #1): ningun payload contiene PII (telefono, chat_id real). Al
// registrante solo le llega el consent_id (codigo de consulta).

export type ReunionConnectOutcome =
  | "queued"
  | "minor"
  | "human_review"
  | "declined_previously"
  | "self_registered"
  | "owner_unreachable"
  | "not_found";

export interface ReunionConnectResult {
  readonly outcome: ReunionConnectOutcome;
  /** Presente cuando outcome='queued': ID de la consent_session abierta (o reusada). */
  readonly consentSessionId?: string;
}

/** Datos necesarios para conectar un reencuentro persona<->persona. */
export interface ReunionConnectInput {
  /** Contacto del buscador (resuelto desde su canal por la ruta). SENSIBLE. */
  readonly buscadorContactId: string;
  /** Canal interno del buscador (para abrir la consent_session y el anti-spam). */
  readonly buscadorChannelId: string;
  /** Persona candidata elegida por el buscador. */
  readonly personId: string;
}

/** Dependencias inyectadas al servicio (subconjunto minimo de cada repo). */
export interface ReunionConnectDeps {
  readonly matchRepo: Pick<MatchRepo, "findReunionCandidate">;
  readonly personRepo: Pick<PersonRepo, "getEstadoById">;
  readonly channelLinkRepo: Pick<ChannelLinkRepo, "findChannelIdByContact">;
  readonly consentRepo: Pick<
    ConsentRepo,
    | "openConsentSession"
    | "acceptConsent"
    | "findPendingBetween"
    | "findDeclinedBetween"
    | "markConsentExpired"
  >;
  readonly relayRepo: Pick<RelayRepo, "findActiveRelayBetween">;
  readonly notificationRepo: Pick<NotificationRepo, "create">;
}

/**
 * Procesa la solicitud de reencuentro del BUSCADOR (Model B, sin telefono).
 *
 * Nunca modifica el estado de la persona. Aplica los gates obligatorios y, si el caso
 * es seguro, abre una consent_session, PRE-ACEPTA al buscador y notifica SOLO al
 * registrante con un codigo (sin PII). Devuelve:
 *   - 'queued'         : consent abierto (o ya pendiente); se espera el /aceptar del
 *                        registrante.
 *   - 'minor'           : gate de menores (historico del reencuentro).
 *   - 'human_review'   : estado fuera de la allow-list (fallecida, caso ya resuelto, o
 *                        desconocido/null).
 *   - 'declined_previously': el registrante ya rechazo a este buscador; no se reabre.
 *   - 'self_registered' : el buscador es el mismo registrante de la persona (nada que conectar).
 *   - 'owner_unreachable': el registrante no es localizable (sin contacto o sin canal).
 *   - 'not_found'       : no hay un match correlacionado entre este buscador y esta
 *                        persona.
 *
 * Un fallo transitorio (red/BD) tras abrir el consent EXPIRA la sesion huerfana y
 * propaga; el adaptador (bot) lo traduce a un mensaje de "reintenta", nunca crashea al
 * usuario.
 */
export async function connectReunion(
  deps: ReunionConnectDeps,
  input: ReunionConnectInput,
): Promise<ReunionConnectResult> {
  // ── Correlacion + Gate 1: menores (historico del reencuentro, preservado). ───
  const candidate = await deps.matchRepo.findReunionCandidate({
    buscadorContactId: input.buscadorContactId,
    personId: input.personId,
  });
  if (candidate === null) {
    return { outcome: "not_found" };
  }
  if (candidate.isMinor) {
    return { outcome: "minor" };
  }

  // ── Gate 2: estado de la persona fuera de la allow-list (nunca auto-conecta). ──
  const estado = await deps.personRepo.getEstadoById(input.personId);
  if (!isConnectableEstado(estado)) {
    return { outcome: "human_review" };
  }

  // ── Resolver al REGISTRANTE (dueno de la persona). ───────────────────────────
  const registrantContactId = candidate.registrantContactId;
  if (registrantContactId === null) return { outcome: "owner_unreachable" };

  const registrantChannelId =
    await deps.channelLinkRepo.findChannelIdByContact(registrantContactId);
  if (registrantChannelId === null) return { outcome: "owner_unreachable" };

  // Guarda de auto-conexion: si el buscador ES el registrante, no hay nada que conectar.
  if (input.buscadorContactId === registrantContactId) return { outcome: "self_registered" };

  // ── Idempotencia / anti-spam ─────────────────────────────────────────────────
  const existing = await deps.consentRepo.findPendingBetween(
    input.buscadorChannelId,
    registrantChannelId,
  );
  if (existing !== null) {
    return { outcome: "queued", consentSessionId: existing.consentId };
  }

  // ── Protección del "no" bilateral ────────────────────────────────────────────
  // Si este buscador ya recibió un rechazo firme (state='declined') de este registrante,
  // NO se reabre la conexión ni se re-notifica. Aquí el hueco es doble: findPendingBetween
  // solo ve 'pending', Y el guard de findReunionCandidate (match.ts, reunion_estado=
  // 'inactiva') NO cubre los rechazos Model B (Model B nunca muta reunion_estado). Este
  // chequeo direccional (searcher→registrant) es la única defensa. El declinante puede
  // reabrir invirtiendo los roles (esta búsqueda devuelve null en ese sentido).
  const declined = await deps.consentRepo.findDeclinedBetween(
    input.buscadorChannelId,
    registrantChannelId,
  );
  if (declined !== null) {
    return { outcome: "declined_previously" };
  }

  // ── Par YA conectado (relay activo, LOW-1) ───────────────────────────────────
  // Si ya existe un relay ACTIVO entre este buscador y este registrante, la conexion ya
  // esta en curso: no abrimos otra consent ni re-notificamos. Guard por relay ACTIVO (no
  // por both_accepted): si el par cerro el relay con /cancelar, un re-reporte legitimo SI
  // debe poder reconectar. Va DESPUES de findDeclinedBetween para no romper la proteccion
  // del "no". Outcome idempotente 'queued', igual que el caso pending (sin
  // consentSessionId: no se abre ninguna consent nueva).
  const activeRelay = await deps.relayRepo.findActiveRelayBetween(
    input.buscadorChannelId,
    registrantChannelId,
  );
  if (activeRelay !== null) {
    return { outcome: "queued" };
  }

  // ── Abrir la sesion de consentimiento bilateral (buscador=searcher, registrante). ──
  const consentId = await deps.consentRepo.openConsentSession({
    matchId: candidate.matchId,
    searcherChannelId: input.buscadorChannelId,
    registrantChannelId,
  });

  // Pre-aceptar al buscador y notificar al registrante. Si algo falla DESPUES de abrir
  // el consent, la sesion quedaria PENDIENTE y huerfana: el anti-spam (findPendingBetween)
  // suprimiria para siempre el aviso al registrante en los reintentos. Por eso, ante un
  // fallo aqui, EXPIRAMOS la sesion (best-effort) para que el proximo intento arranque
  // limpio.
  try {
    // PRE-ACEPTAR al buscador: su consentimiento es SINCRONO (esta en conversacion).
    // Asi solo el REGISTRANTE debera /aceptar para completar el doble si.
    await deps.consentRepo.acceptConsent(consentId, "searcher");

    // Notificar SOLO al registrante, con el codigo de consulta y SIN PII (guardrail #1).
    const registranteMsg = [
      "Alguien esta buscando a una persona que registraste y quiere reunirse con ella.",
      "Para confirmar el reencuentro, respondi /aceptar.",
      "Si no corresponde, respondi /rechazar.",
      `Codigo de consulta: ${consentId}`,
    ].join("\n");

    await deps.notificationRepo.create({
      channel_id: registrantChannelId,
      tipo: "info",
      prioridad: "alta",
      payload: { mensaje: registranteMsg },
    });
  } catch (err) {
    // Sesion huerfana: expirarla para no bloquear futuros reintentos (best-effort).
    await deps.consentRepo.markConsentExpired(consentId).catch(() => undefined);
    throw err;
  }

  return { outcome: "queued", consentSessionId: consentId };
}
