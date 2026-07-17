import { isConnectableEstado } from "core";
import type {
  ChannelLinkRepo,
  ConsentRepo,
  MatchRepo,
  NotificationRepo,
  PersonRepo,
  RelayRepo,
  SecureDeleteRepo,
  SearchRepo,
} from "db";

// Servicio de reporte de persona rescatada — rama ENCONTRADOR ("encontre a esta
// persona", Fase D). Espeja el Model B de MASCOTAS (services/pet-reunion.ts
// connectFoundPet): conecta a quien ENCONTRO a una persona registrada (el buscador/
// finder) con QUIEN LA REGISTRO (el registrante/dueno) de forma AUTOMATICA y sin
// telefono. Antes este flujo no podia conectar (nunca se pasaba el canal del
// dueno); ahora resuelve al dueno desde la persona y auto-conecta cuando es seguro.
//
// GATES OBLIGATORIOS (van a human_review, NUNCA auto-conectan):
//   1. Registrante (persona encontrada) MENOR (isMinorById, conservador).
//   2. Buscador (finder) MENOR, o su contact_id NO se resuelve (fail-closed).
//   3. Registrante con estado FUERA de la allow-list CONNECTABLE_ESTADOS (core, fuente
//      unica de verdad, reusada tambien por reunion-connect.ts y match.ts/
//      respondReunion): casos ya resueltos ('reunida', 'a_salvo'), fallecidos
//      ('fallecida', guardrail #3) y cualquier estado desconocido/null van a revision
//      humana.
// Fuera de esos gates: se AUTO-CONECTA por consentimiento bilateral + relay.
//
// El consentimiento explicito del dueno (/aceptar) + el relay SIN telefono ES la
// puerta humana. NO hay gate de pregunta de verificacion ni de umbral de score aqui:
// el finder identifico a la persona y el dueno confirma en persona.
//
// GUARDRAIL #4: a_salvo NUNCA se fija automaticamente. Este servicio SOLO abre consent
//   y notifica; jamas llama a setEstado. assertEstadoASalvoValido (packages/core) es el
//   gate de dominio para cualquier setter externo.
// PRIVACIDAD (guardrail #1): ningun payload contiene PII (telefono, chat_id real).
//   channel_id son UUIDs internos; al dueno solo le llega el consent_id (codigo).

export type RescatadoOutcome =
  | "queued"
  | "human_review"
  | "consent_pending"
  | "declined_previously"
  | "self_registered"
  | "owner_unreachable";

export interface RescatadoResult {
  readonly outcome: RescatadoOutcome;
  /** Presente cuando outcome='queued': ID de la consent_session abierta (o reusada). */
  readonly consentSessionId?: string;
}

/** Datos necesarios para reportar un rescatado. */
export interface RescatadoInput {
  /** ID de la persona registrada (quien fue encontrada; el registrante/dueno). */
  readonly personId: string;
  /** Canal interno del buscador/finder (quien reporta el rescatado). */
  readonly searcherChannelId: string;
  /**
   * Contact-id real del buscador/finder (no el channel UUID). El gate de menores del
   * lado buscador (isMinorByContactId) DEBE recibir el contact_id real. Si es undefined,
   * el servicio NO omite el chequeo: aplica el branch conservador (buscador no resuelto a
   * adulto positivo → human_review). Tambien se usa como guarda de auto-conexion (finder
   * == dueno).
   */
  readonly searcherContactId?: string;
}

/** Dependencias inyectadas al servicio (subconjunto minimo de cada repo). */
export interface RescatadoDeps {
  readonly personRepo: Pick<PersonRepo, "isMinorById" | "getEstadoById">;
  readonly searchRepo: Pick<SearchRepo, "isMinorByContactId">;
  readonly secureDeleteRepo: Pick<SecureDeleteRepo, "getPersonContactId">;
  readonly channelLinkRepo: Pick<ChannelLinkRepo, "findChannelIdByContact">;
  readonly matchRepo: Pick<MatchRepo, "create">;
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
 * Procesa el reporte de una persona rescatada (encontrada) por el lado ENCONTRADOR.
 *
 * Nunca modifica el estado de la persona (guardrail #4). Aplica los gates obligatorios
 * y, si el caso es seguro, abre una consent_session, PRE-ACEPTA al finder y notifica SOLO
 * al dueno con un codigo (sin PII). Devuelve:
 *   - 'queued'             : consent abierto (o ya pendiente) y dueno notificado; se espera su /aceptar.
 *   - 'human_review'       : gate de menor (registrante o buscador) o fallecida.
 *   - 'declined_previously': el dueno ya rechazo a este finder; no se reabre ni se notifica.
 *   - 'self_registered'    : el finder es el mismo dueno que registro a la persona (nada que conectar).
 *   - 'owner_unreachable'  : el dueno no es localizable (sin contacto o sin canal para avisarle).
 *
 * Un fallo transitorio (red/BD) tras abrir el consent EXPIRA la sesion huerfana y
 * propaga; el adaptador (bot) lo traduce a un mensaje de "reintenta", nunca crashea al
 * usuario.
 */
export async function reportRescatado(
  deps: RescatadoDeps,
  input: RescatadoInput,
): Promise<RescatadoResult> {
  // ── Gate 1: registrante MENOR (guardrail #2 antitrata). Va PRIMERO. ──────────
  const registrantIsMinor = await deps.personRepo.isMinorById(input.personId);
  if (registrantIsMinor) {
    return { outcome: "human_review" };
  }

  // ── Gate 2: buscador MENOR / contact_id no resuelto (fail-closed). ───────────
  // Un channel UUID no es un contact_id: el chequeo usa searcherContactId real. Si no
  // se resuelve a un ADULTO positivo, NO se sigue a auto-conexion.
  if (input.searcherContactId === undefined) {
    return { outcome: "human_review" };
  }
  const searcherIsMinor = await deps.searchRepo.isMinorByContactId(input.searcherContactId);
  if (searcherIsMinor) {
    return { outcome: "human_review" };
  }

  // ── Gate 3: estado del registrante fuera de la allow-list (nunca auto-conecta). ──
  // El estado se resuelve SERVER-SIDE desde la persona (el caller solo manda personId):
  // el gate no puede depender de un campo del input que el bot nunca envia. Allow-list
  // fail-closed: solo 'desaparecida'/'encontrada_viva'/'encontrada_herida' auto-conectan.
  // 'reunida'/'a_salvo' (caso ya resuelto), 'fallecida' (guardrail #3, muerte verificada
  // en rules.ts pero aun asi jamas auto) y null/desconocido van a revision humana.
  const registrantEstado = await deps.personRepo.getEstadoById(input.personId);
  if (!isConnectableEstado(registrantEstado)) {
    return { outcome: "human_review" };
  }

  // ── Resolver al DUENO (registrante) desde la persona. ────────────────────────
  // Contacto dueno de la persona. Sin contacto no hay a quien conectar.
  const ownerContactId = await deps.secureDeleteRepo.getPersonContactId(input.personId);
  if (ownerContactId === null) return { outcome: "owner_unreachable" };

  // Canal preferente (opt_in) del dueno. Sin canal no se le puede notificar.
  const ownerChannelId = await deps.channelLinkRepo.findChannelIdByContact(ownerContactId);
  if (ownerChannelId === null) return { outcome: "owner_unreachable" };

  // Guarda de auto-conexion: si el finder ES el dueno, no hay nada que conectar. No es un
  // gate de seguridad (a diferencia de menor/fallecida) sino una condicion operativa:
  // el propio finder registro a la persona, asi que no hay a quien conectarlo.
  if (input.searcherContactId === ownerContactId) return { outcome: "self_registered" };

  // ── Idempotencia / anti-spam ─────────────────────────────────────────────────
  // Si ya hay una consent_session PENDIENTE entre este finder y este dueno, NO abrimos
  // otra ni volvemos a notificar. La sesion existente sigue su curso; devolvemos 'queued'.
  const existing = await deps.consentRepo.findPendingBetween(
    input.searcherChannelId,
    ownerChannelId,
  );
  if (existing !== null) {
    return { outcome: "queued", consentSessionId: existing.consentId };
  }

  // ── Protección del "no" bilateral ────────────────────────────────────────────
  // Si este finder ya recibió un rechazo firme (state='declined') de este dueño, NO se
  // reabre la conexión ni se vuelve a notificar: al que dijo "no" no se le re-pregunta
  // por el otro automáticamente. findPendingBetween solo ve 'pending', así que este
  // chequeo direccional (searcher→registrant) cierra el hueco. El propio declinante sí
  // puede reabrir por acción afirmativa (invierte los roles y esta búsqueda devuelve null).
  const declined = await deps.consentRepo.findDeclinedBetween(
    input.searcherChannelId,
    ownerChannelId,
  );
  if (declined !== null) {
    return { outcome: "declined_previously" };
  }

  // ── Par YA conectado (relay activo, LOW-1) ───────────────────────────────────
  // Si ya existe un relay ACTIVO entre este finder y este dueno, la conexion ya esta en
  // curso: no abrimos otra consent, no creamos match, no re-notificamos. Guard por relay
  // ACTIVO (no por both_accepted): si el par cerro el relay con /cancelar, un re-reporte
  // legitimo SI debe poder reconectar. Va DESPUES de findDeclinedBetween para no romper la
  // proteccion del "no". Outcome idempotente 'queued', igual que el caso pending (sin
  // consentSessionId: no se abre ninguna consent nueva).
  const activeRelay = await deps.relayRepo.findActiveRelayBetween(
    input.searcherChannelId,
    ownerChannelId,
  );
  if (activeRelay !== null) {
    return { outcome: "queued" };
  }

  // ── Match de la conexion: person_id set, search_id null (sin busqueda formal). ──
  // search_id null lo mantiene FUERA de la cola de revision del operador (gap 7): su
  // unica puerta es el consentimiento bilateral, no un humano en la cola.
  const match = await deps.matchRepo.create({
    person_id: input.personId,
    search_id: null,
    score: 1,
    metodo: "exacto",
  });

  // ── Abrir la sesion de consentimiento bilateral (finder=searcher, dueno=registrante). ──
  const consentId = await deps.consentRepo.openConsentSession({
    matchId: match.id,
    searcherChannelId: input.searcherChannelId,
    registrantChannelId: ownerChannelId,
  });

  // Pre-aceptar al finder y notificar al dueno. Si algo falla DESPUES de abrir el consent,
  // la sesion quedaria PENDIENTE y huerfana: el anti-spam (findPendingBetween) suprimiria
  // para siempre el aviso al dueno en los reintentos. Por eso, ante un fallo aqui,
  // EXPIRAMOS la sesion (best-effort) para que el proximo intento arranque limpio.
  try {
    // PRE-ACEPTAR al finder: su consentimiento es SINCRONO (esta en conversacion). Asi
    // solo el DUENO debera /aceptar para completar el doble si.
    await deps.consentRepo.acceptConsent(consentId, "searcher");

    // Notificar SOLO al dueno, con el codigo de consulta y SIN PII (guardrail #1).
    const ownerMsg = [
      "Hay un reporte de que la persona que registraste podria haber sido encontrada.",
      "Para confirmar el reencuentro, respondi /aceptar.",
      "Si no corresponde, respondi /rechazar.",
      `Codigo de consulta: ${consentId}`,
    ].join("\n");

    await deps.notificationRepo.create({
      channel_id: ownerChannelId,
      tipo: "info",
      prioridad: "alta",
      payload: { mensaje: ownerMsg },
    });
  } catch (err) {
    // Sesion huerfana: expirarla para no bloquear futuros reintentos (best-effort).
    await deps.consentRepo.markConsentExpired(consentId).catch(() => undefined);
    throw err;
  }

  return { outcome: "queued", consentSessionId: consentId };
}
