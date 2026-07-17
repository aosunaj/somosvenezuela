import type { ConsentRepo, NotificationRepo, AuditRepo, RelayRepo } from "db";

// Servicio de respuesta a consent (accept/decline).
//
// Flujos:
//   accept:
//     - Llama a rpc accept_consent_and_open_relay.
//     - Si both_accepted: consulta getActiveRelay para confirmar que el relay
//       existe (puede ser no_op si el relay ya existía de una accept concurrente).
//       SOLO si hay relay confirmado → notificar apertura de relay (judgment-r3 item 2).
//     - Si accepted_one: confirmar al que aceptó (opcional), nada más.
//     - Si no_op: nada (idempotencia).
//   decline:
//     - NO llama a acceptConsent.
//     - Notifica al otro lado que fue declinado.
//     - Escribe audit de consent_state_change.
//
// PRIVACIDAD: ningún mensaje expone teléfonos, nombres o datos de contacto del OTRO lado.

/** Parte que responde al consent. */
export type ConsentPartyAction = "accept" | "decline";

/**
 * Resultado de respondConsent, para que el llamador (p. ej. el owner-accept loop
 * by-channel) traduzca a un mensaje de cara al usuario SIN re-consultar la BD:
 *   - 'relay_opened' : ambos aceptaron y el relay quedó abierto (confirmado).
 *   - 'waiting'      : solo una parte aceptó (o both_accepted sin relay confirmado
 *                      por una carrera): se espera a la otra parte.
 *   - 'declined'     : la parte declinó; nada se comparte.
 *   - 'noop'         : idempotente (sesión ya resuelta/expirada); sin efecto nuevo.
 */
export const RESPOND_CONSENT_OUTCOME = {
  RELAY_OPENED: "relay_opened",
  WAITING: "waiting",
  DECLINED: "declined",
  NOOP: "noop",
} as const;

export type RespondConsentOutcome =
  (typeof RESPOND_CONSENT_OUTCOME)[keyof typeof RESPOND_CONSENT_OUTCOME];

/** Input para responder a una sesion de consentimiento. */
export interface RespondConsentInput {
  readonly consentId: string;
  readonly party: "searcher" | "registrant";
  readonly action: ConsentPartyAction;
  /** UUID del canal del buscador (para routing de notificaciones). */
  readonly searcherChannelId: string;
  /** UUID del canal del registrante. */
  readonly registrantChannelId: string;
}

/** Dependencias del servicio. */
export interface RespondConsentDeps {
  readonly consentRepo: Pick<ConsentRepo, "acceptConsent" | "declineConsent">;
  readonly notificationRepo: Pick<NotificationRepo, "create">;
  readonly auditRepo: Pick<AuditRepo, "writeConsentStateChange">;
  readonly relayRepo: Pick<RelayRepo, "getActiveRelay">;
}

/**
 * Procesa la respuesta (accept/decline) de una parte a una consent_session.
 * No lanza si hay no_op (idempotente). Lanza si el rpc falla.
 *
 * Devuelve el outcome (RespondConsentOutcome) para que el llamador comunique el
 * estado al usuario sin re-consultar la BD. La ruta /consent/:id/respond ignora
 * el valor (responde { ok: true }); el owner-accept loop by-channel lo usa.
 */
export async function respondConsent(
  deps: RespondConsentDeps,
  input: RespondConsentInput,
): Promise<RespondConsentOutcome> {
  const { consentId, party, action, searcherChannelId, registrantChannelId } = input;
  const otherChannelId = party === "searcher" ? registrantChannelId : searcherChannelId;

  if (action === "decline") {
    // Durabilidad del "no": terminar la sesión en la fila (state='declined') ANTES de
    // notificar, para que el rechazo quede firme aunque la notificación falle. Sin esto
    // la sesión seguiría 'pending' y un /aceptar posterior reconectaría con quien fue
    // rechazado (findPendingByRegistrantChannel la volvería a ofrecer).
    const declineResult = await deps.consentRepo.declineConsent(consentId);

    if (declineResult === "no_op") {
      // BLOCKER fix: la fila YA NO estaba 'pending' (p. ej. un botón de rechazo viejo,
      // LOW-2, tocado sobre una sesión que mientras tanto llegó a 'both_accepted' con
      // relay activo). declineConsent NO tocó la fila — idempotente, sin efecto real:
      // NO notificamos un rechazo falso al otro lado, NI auditamos un decline que no
      // ocurrió (evita corromper el relay activo y violar el guard "no reabre", #28).
      return RESPOND_CONSENT_OUTCOME.NOOP;
    }

    // El que declina → notificar al otro que ya no sigue
    await deps.notificationRepo.create({
      channel_id: otherChannelId,
      tipo: "info",
      prioridad: "normal",
      payload: {
        mensaje: [
          "La otra parte ha declinado la conexión.",
          "Si encontrás más información, podés intentarlo de nuevo.",
        ].join("\n"),
      },
    });

    // Audit best-effort. Estado previo unificado 'pending' (judgment-r3 item 8:
    // no pending_a/pending_b; el doble opt-in lo modelan los booleans).
    await deps.auditRepo.writeConsentStateChange({
      consentId,
      previousState: "pending",
      newState: "declined",
      party,
    }).catch(() => undefined);

    return RESPOND_CONSENT_OUTCOME.DECLINED;
  }

  // action === "accept"
  const rpcResult = await deps.consentRepo.acceptConsent(consentId, party);

  if (rpcResult === "no_op") {
    // Idempotente: sesion ya resuelta, expirada, o segunda accept concurrente tardía.
    return RESPOND_CONSENT_OUTCOME.NOOP;
  }

  if (rpcResult === "accepted_one") {
    // Solo una parte ha aceptado; el otro aún no. No hay relay. Sin notificación de relay.
    // Audit best-effort. El estado de la fila NO cambia: sigue 'pending'; solo se
    // marcó el boolean de esta parte (judgment-r3 item 8: no pending_a/pending_b).
    await deps.auditRepo.writeConsentStateChange({
      consentId,
      previousState: "pending",
      newState: "pending",
      party,
    }).catch(() => undefined);
    return RESPOND_CONSENT_OUTCOME.WAITING;
  }

  // rpcResult === "both_accepted"
  // CRITICAL (judgment-r3 item 2): verificar que el relay realmente fue creado.
  // La función plpgsql usa ON CONFLICT DO NOTHING — el segundo accept concurrente
  // devuelve both_accepted pero NO crea el relay. Comprobar antes de notificar.
  const relay = await deps.relayRepo.getActiveRelay(searcherChannelId);

  if (!relay) {
    // both_accepted pero sin relay confirmado → no notificar apertura de relay.
    // El otro hilo que SÍ tiene el relay ya enviará la notificación. Para el llamador
    // es "esperando": este hilo no abrió el relay observable.
    return RESPOND_CONSENT_OUTCOME.WAITING;
  }

  // Relay confirmado → notificar apertura de relay a AMBAS partes.
  const relayMsg = [
    "¡Estás conectado! Podés escribirte directamente con la otra parte.",
    "Todo lo que escribas aquí se reenviará de forma segura.",
    "Para terminar la conexión, usá /cancelar.",
  ].join("\n");

  await Promise.allSettled([
    deps.notificationRepo.create({
      channel_id: searcherChannelId,
      tipo: "info",
      prioridad: "alta",
      payload: { mensaje: relayMsg },
    }),
    deps.notificationRepo.create({
      channel_id: registrantChannelId,
      tipo: "info",
      prioridad: "alta",
      payload: { mensaje: relayMsg },
    }),
  ]);

  // Audit best-effort. Estado previo unificado 'pending' (judgment-r3 item 8).
  await deps.auditRepo.writeConsentStateChange({
    consentId,
    previousState: "pending",
    newState: "both_accepted",
    party,
  }).catch(() => undefined);

  return RESPOND_CONSENT_OUTCOME.RELAY_OPENED;
}
