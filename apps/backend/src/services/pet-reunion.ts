import type { PlataformaCanal } from "core";
import type {
  ChannelLinkRepo,
  ConsentRepo,
  MatchRepo,
  NotificationRepo,
  RelayRepo,
  SecureDeleteRepo,
} from "db";

// Servicio de CONEXION de mascota encontrada (Slice 2 de mascotas).
//
// Espeja el reencuentro Model B de PERSONAS (consent_sessions + relay), pero para
// mascotas y con estas diferencias clave (todas de diseno, aprobadas):
//   - SIN gate de menor: una mascota no tiene edad ni refuerzo en `minors`.
//   - SIN cola de operador / revision humana: el consentimiento bilateral es la unica
//     puerta. Se PRE-ACEPTA al finder (searcher); solo el DUENO debe /aceptar.
//   - SIN busqueda formal: el match se crea con pet_id y search_id=null (no se
//     persiste una fila `searches` ficticia).
//   - SIN revelar contacto: al DUENO solo le llega un CODIGO de consulta (consent_id).
//     El telefono se intercambia despues, solo por el reveal bilateral explicito
//     (/compartir_contacto), igual que en personas (guardrail #1).
//
// PRIVACIDAD (guardrail #1): ningun payload contiene PII (telefono, chat_id real).
// channel_id son UUIDs internos; el mensaje al dueno lleva solo el consent_id.

/** Estado de la conexion, tal como lo traduce el bot a un mensaje calido. */
export type ConnectFoundPetStatus =
  | "requested"
  | "unavailable"
  | "declined_previously"
  | "failed";

/** Identidad de canal de quien ENCONTRO la mascota (el finder). */
export interface FinderChannel {
  readonly plataforma: PlataformaCanal;
  readonly chatId: string;
}

/** Dependencias inyectadas al servicio (subconjunto minimo de cada repo). */
export interface ConnectFoundPetDeps {
  readonly channelLinkRepo: Pick<ChannelLinkRepo, "ensureChannel" | "findChannelIdByContact">;
  readonly secureDeleteRepo: Pick<SecureDeleteRepo, "getPetContactId">;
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

/** Entrada: la mascota encontrada + el canal de quien la encontro. */
export interface ConnectFoundPetInput {
  readonly petId: string;
  readonly finderChannel: FinderChannel;
}

/** Resultado del servicio. */
export interface ConnectFoundPetResult {
  readonly status: ConnectFoundPetStatus;
}

/**
 * Conecta a quien ENCONTRO una mascota con su DUENO de forma AUTOMATICA y sin
 * telefono: abre una consent_session, pre-acepta al finder y notifica SOLO al dueno
 * con un codigo de consulta (sin PII). El dueno responde /aceptar o /rechazar.
 *
 * Devuelve:
 *   - 'requested'           : consent abierto y dueno notificado; se espera su respuesta.
 *   - 'unavailable'         : no hay a quien avisar (mascota sin dueno, dueno sin canal, o el
 *                             finder es el propio dueno). Copy honesta, sin promesa de reintento.
 *   - 'declined_previously' : el dueno ya rechazo a este finder; no se reabre ni se notifica.
 *   - 'failed'              : fallo transitorio (red/BD). Nunca propaga la excepcion.
 */
export async function connectFoundPet(
  deps: ConnectFoundPetDeps,
  input: ConnectFoundPetInput,
): Promise<ConnectFoundPetResult> {
  try {
    // 1) Resolver/crear el canal del finder (la busqueda de mascota es un GET publico,
    //    asi que el finder aun no estaba persistido). Nos da su channel_id + contact_id.
    const { channelId: finderChannelId, contactId: finderContactId } =
      await deps.channelLinkRepo.ensureChannel({
        plataforma: input.finderChannel.plataforma,
        chatId: input.finderChannel.chatId,
      });

    // 2) Contacto DUENO de la mascota. Sin contacto no hay a quien conectar.
    const ownerContactId = await deps.secureDeleteRepo.getPetContactId(input.petId);
    if (ownerContactId === null) return { status: "unavailable" };

    // 3) Canal preferente (opt_in) del dueno. Sin canal no se le puede notificar.
    const ownerChannelId = await deps.channelLinkRepo.findChannelIdByContact(ownerContactId);
    if (ownerChannelId === null) return { status: "unavailable" };

    // 4) Guarda de auto-conexion: si el finder ES el dueno, no hay nada que conectar.
    if (finderContactId === ownerContactId) return { status: "unavailable" };

    // 4b) ANTI-SPAM / IDEMPOTENCIA: si ya hay una consent_session PENDIENTE entre este
    //     finder y este dueno, NO abrimos otra ni volvemos a notificar. Sin esto, un
    //     finder podria disparar "alguien encontro tu mascota" en bucle al dueno. La
    //     sesion existente sigue su curso; devolvemos 'requested' (ya se solicito).
    const existing = await deps.consentRepo.findPendingBetween(finderChannelId, ownerChannelId);
    if (existing !== null) return { status: "requested" };

    // 4c) PROTECCIÓN DEL "NO" BILATERAL: si este finder ya recibió un rechazo firme
    //     (state='declined') de este dueño, NO se reabre ni se re-notifica. findPendingBetween
    //     solo ve 'pending', así que este chequeo direccional (searcher→registrant) cierra el
    //     hueco. El propio declinante sí puede reabrir invirtiendo los roles (devuelve null).
    const declined = await deps.consentRepo.findDeclinedBetween(finderChannelId, ownerChannelId);
    if (declined !== null) return { status: "declined_previously" };

    // 4d) YA CONECTADOS (LOW-1): si ya existe un relay ACTIVO entre este finder y este
    //     dueno, la conexion ya esta en curso. No abrimos otra consent, no creamos match, no
    //     re-notificamos. Guard por relay ACTIVO (no por both_accepted): si el par cerro el
    //     relay con /cancelar, un re-reporte legitimo SI debe poder reconectar (both_accepted
    //     persiste aunque el relay se cierre, y suprimiria reconexiones legitimas). Va
    //     DESPUES de findDeclinedBetween para no romper la proteccion del "no" (un declinado
    //     sigue cortando antes). Outcome idempotente 'requested', igual que el caso pending.
    const activeRelay = await deps.relayRepo.findActiveRelayBetween(finderChannelId, ownerChannelId);
    if (activeRelay !== null) return { status: "requested" };

    // 5) Match de la conexion: pet_id set, search_id null (sin busqueda ficticia).
    const match = await deps.matchRepo.create({
      pet_id: input.petId,
      search_id: null,
      score: 1,
      metodo: "exacto",
    });

    // 6) Abrir la sesion de consentimiento bilateral (finder=searcher, dueno=registrante).
    const consentId = await deps.consentRepo.openConsentSession({
      matchId: match.id,
      searcherChannelId: finderChannelId,
      registrantChannelId: ownerChannelId,
    });

    // 7-8) Pre-aceptar al finder y notificar al dueno. Si algo falla DESPUES de abrir el
    //   consent, la sesion quedaria PENDIENTE y huerfana: el anti-spam (findPendingBetween)
    //   suprimiria para siempre el aviso al dueno en los reintentos, mientras al finder se le
    //   dice "requested". Por eso, ante un fallo aqui, EXPIRAMOS la sesion (best-effort) para
    //   que el proximo intento arranque limpio y vuelva a avisar al dueno.
    try {
      // 7) PRE-ACEPTAR al finder: su consentimiento es SINCRONO (esta en conversacion).
      //    Asi solo el DUENO debera /aceptar para completar el doble si.
      await deps.consentRepo.acceptConsent(consentId, "searcher");

      // 8) Notificar SOLO al dueno, con el codigo de consulta y SIN PII (guardrail #1).
      const ownerMsg = [
        "Alguien encontro una mascota que podria ser la que registraste.",
        "Si queres conectar con quien la encontro, responde /aceptar.",
        "Si no corresponde, responde /rechazar.",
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

    return { status: "requested" };
  } catch {
    // Fallo transitorio (red/BD): nunca propagamos ni colgamos a la persona.
    return { status: "failed" };
  }
}
