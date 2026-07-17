import type {
  ConversationState,
  OwnedPerson,
  OwnedPet,
  PublicNeed,
  PublicPerson,
  PublicPet,
  PublicZone,
} from "core";
import type { InlineButton } from "core/menu";

// Puertos (interfaces inyectables) del adaptador de Telegram.
//
// TODO el I/O del bot pasa por estas interfaces: red de Telegram, llamadas al
// backend y persistencia de sesion. Asi el orquestador (handleUpdate) se prueba
// con dobles en memoria, sin red ni token, y la implementacion real vive aparte.
//
// El adaptador NO tiene reglas de negocio: solo transporte, formato y ejecucion
// de efectos. La logica de dialogo entera esta en la maquina de `core`.

// ── Transporte hacia Telegram ────────────────────────────────────────────────

/**
 * Transporte de salida hacia Telegram. Dos formas de teclado, un contrato claro:
 *
 *  - `sendMessage`: mensaje con (opcional) REPLY keyboard — la matriz de filas de
 *    etiquetas que entrega la maquina en `Reply.buttons`. Lo usan TODOS los flujos
 *    de texto (registrar/buscar/confirmar...): NO se tocan en esta fase.
 *  - `sendInlineKeyboard`: mensaje con teclado INLINE (botones con `callback_data`).
 *    Lo usa el menu principal M-1 (`menuInlineButtons()` de core). Telegram entrega
 *    el toque como un `callback_query`, no como texto.
 *  - `answerCallbackQuery`: acuse (ACK) del `callback_query`; apaga el icono de carga
 *    del boton inline. Se llama SIEMPRE que llega un callback (aunque sea desconocido)
 *    para no dejar el spinner girando (invariante: nunca colgado).
 *
 * NUNCA transporta dato de contacto (telefono, contact_id) de otra persona: el `text`
 * proviene de la maquina/menu, que solo formatea la vista publica.
 */
export interface TelegramTransport {
  sendMessage(
    chatId: number,
    text: string,
    buttons?: readonly (readonly string[])[],
  ): Promise<void>;
  /**
   * Envia un mensaje con teclado INLINE. Cada boton lleva un `callbackData` que
   * Telegram devuelve en el `callback_query` cuando el usuario lo toca. Las filas
   * espejan lo que produce `menuInlineButtons()` de core (`InlineButton[][]`).
   */
  sendInlineKeyboard(
    chatId: number,
    text: string,
    rows: readonly (readonly InlineButton[])[],
  ): Promise<void>;
  /**
   * Acusa recibo de un `callback_query` (apaga el spinner del boton inline). El `text`
   * opcional muestra un aviso breve. Best-effort desde la vista del llamador: si falla,
   * el flujo sigue (el icono de carga se apaga solo tras unos segundos).
   */
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
}

// ── Cliente del backend (spec 01) ────────────────────────────────────────────

/** Resultado publico de una busqueda de personas: vista publica + score opcional 0..1. */
export type PublicPersonResult = PublicPerson & { readonly score?: number };

/** Resultado publico de una busqueda de mascotas: vista publica + score opcional 0..1. */
export type PublicPetResult = PublicPet & { readonly score?: number };

/**
 * Estado de la solicitud de reencuentro que el backend devuelve al BUSCADOR. Espeja el
 * `request_reunion` de la maquina de `core`. NO transporta contacto (guardrail #1):
 *   - 'requested'        : se aviso a la otra parte; se espera su respuesta.
 *   - 'minor'            : la persona es menor; requiere entidad verificada (guardrail #2).
 *   - 'human_review'     : el estado de la persona (fallecida, caso ya resuelto, o
 *                          desconocido) impide la auto-conexion (Model B, guardrail #3).
 *   - 'self_registered'  : el buscador es el mismo que registro a la persona (nada que conectar).
 *   - 'owner_unreachable': no hay una via para avisar a quien la registro.
 *   - 'failed'           : no se pudo iniciar. Generico, sin revelar si el registro existe.
 */
export type ReunionRequestStatus =
  | "requested"
  | "minor"
  | "human_review"
  | "self_registered"
  | "owner_unreachable"
  | "failed";

/** Decision del REGISTRANTE ante la solicitud de reencuentro (/conectar | /rechazar). */
export type ReunionDecision = "aceptado" | "rechazado";

/**
 * Resultado del owner-accept loop Model B (POST /consent/respond-by-channel), que
 * el REGISTRANTE dispara con /aceptar o /rechazar. Sin PII:
 *   - 'relay_opened' : ambos aceptaron; quedaron conectados (relay abierto).
 *   - 'waiting'      : el dueño aceptó pero falta la otra parte.
 *   - 'declined'     : el dueño rechazó; nada se comparte.
 *   - 'none'         : no había una consent_session Model B pendiente para este
 *                      canal → el adaptador cae al flujo Model A (sin cambios).
 *   - 'ambiguous'    : el dueño tiene VARIAS pendientes a la vez (LOW-2). El backend NO
 *                      resuelve ninguna a ciegas; el adaptador le muestra un botón inline
 *                      por cada una para que ELIJA cuál aceptar/rechazar.
 */
export type ConsentByChannelOutcome =
  | "relay_opened"
  | "waiting"
  | "declined"
  | "none"
  | "ambiguous";

/**
 * Resumen SIN PII de una consent_session pendiente del dueño (LOW-2). Solo el id de la
 * sesión y su marca de tiempo; con eso el adaptador arma un label estable
 * ("Solicitud 1 · hace 2 h") sin exponer nombres, edad, zona ni teléfono (guardrail #1).
 */
export interface PendingConsentSummary {
  readonly consentId: string;
  readonly createdAt: string;
}

/**
 * Resultado del owner-accept loop by-channel. Cuando `outcome === 'ambiguous'`, `pending`
 * trae la lista (sin PII) de las solicitudes entre las que el dueño debe elegir.
 */
export interface ConsentByChannelResult {
  readonly outcome: ConsentByChannelOutcome;
  /** Solo presente cuando outcome === 'ambiguous'. */
  readonly pending?: readonly PendingConsentSummary[];
  /**
   * MEDIUM fix: solo presente (y en true) cuando outcome === 'ambiguous' y la lista
   * llegó al tope del backend (FIND_ALL_PENDING_LIMIT en db/repos/consent.ts) — hay
   * MÁS solicitudes pendientes que las mostradas en el teclado inline. El adaptador
   * añade un aviso cálido sin PII cuando es true.
   */
  readonly truncated?: boolean;
}

/**
 * Resultado de resolver UNA consent_session por id (POST /consent/:id/respond), cuando el
 * dueño elige una desde el botón inline (LOW-2). Sin PII:
 *   - 'relay_opened' : ambos aceptaron; quedaron conectados.
 *   - 'waiting'      : el dueño aceptó esa solicitud; falta la otra parte.
 *   - 'declined'     : el dueño rechazó esa solicitud.
 *   - 'noop'         : la sesión ya estaba resuelta o declinada (idempotente; NO reabre, #28).
 *   - 'unavailable'  : la sesión ya no existe o no se pudo resolver (mensaje idempotente,
 *                      sin filtrar detalles internos).
 */
export type RespondByIdOutcome =
  | "relay_opened"
  | "waiting"
  | "declined"
  | "noop"
  | "unavailable";

/**
 * Estado que el backend devuelve al REGISTRANTE tras su respuesta. Sin contacto:
 *   - 'not_found'        : no habia una solicitud pendiente para este canal.
 *   - 'rejected'         : rechazo registrado; nada se compartio.
 *   - 'exchanged'        : ambos aceptaron; el contacto se entregara por notificacion.
 *   - 'accepted_waiting' : acepto pero el intercambio aun no procede (caso anomalo).
 */
export type ReunionConsentStatus =
  | "not_found"
  | "rejected"
  | "exchanged"
  | "accepted_waiting";

/**
 * Identidad del canal del usuario, tal como la conoce el adaptador (NO la maquina):
 * la plataforma del bot y el id del chat. El backend usa este vinculo para autorizar
 * el borrado y para entregar notificaciones por el canal correcto.
 *
 * `chatId` viaja SIEMPRE como cadena hacia el backend (Telegram es numerico, WhatsApp
 * es cadena; el contrato unifica a `string`). `telefono` es OPCIONAL y SENSIBLE: solo
 * se usa internamente para notificar, nunca se expone en respuestas publicas.
 */
export interface ChannelIdentity {
  readonly plataforma: "telegram" | "whatsapp";
  readonly chatId: string;
  readonly telefono?: string;
}

/**
 * Error que lanza `deleteByChannel` cuando el backend responde 403: el canal que pide
 * el borrado NO es el dueno del registro. Es un fallo ESPERADO (no un error interno),
 * y el adaptador lo distingue para dar un mensaje claro sin filtrar detalles.
 */
export class NotOwnerError extends Error {
  constructor(message = "El canal no es dueno del registro.") {
    super(message);
    this.name = "NotOwnerError";
  }
}

// ── Relay (F4 selective pre-machine intercept, design v3) ────────────────────

/**
 * Info del relay activo para el canal. Retornado por `getActiveRelay`.
 * Nunca transporta datos de contacto (guardrail #1): solo IDs internos
 * que permiten enrutar la notificacion del mensaje por la cola del backend.
 */
export interface ActiveRelayInfo {
  /** ID de la relay_session activa. */
  readonly relayId: string;
  /** channel_id de la OTRA parte (hacia quien se reenvía el mensaje). */
  readonly otherChannelId: string;
}

/**
 * Datos de una llamada a `forwardRelayMessage` (exportado para tests).
 * El relay forward siempre va a traves de la cola de notifications del backend
 * (NUNCA por Telegram API directo), conforme al contrato del poller.
 */
export interface ForwardRelayCall {
  readonly relayId: string;
  readonly text: string;
  readonly channel: ChannelIdentity;
}

/**
 * Cliente del backend HTTP. Expone solo las operaciones que el adaptador necesita
 * para los flujos de registrar, buscar, borrar y relay de mensajes.
 *
 * JAMAS pide ni procesa `contact_id` de terceros: el vinculo usuario<->canal viaja
 * en `channel` (que el backend persiste en la tabla `channels`), y las vistas
 * publicas que devuelve no traen contacto.
 *
 * RELAY METHODS (F4, design v3):
 * - `getActiveRelay`: comprueba si este canal tiene un relay activo (GET /relay/active).
 *   Devuelve `ActiveRelayInfo | null`. Solo devuelve null si no hay relay, nunca lanza.
 * - `forwardRelayMessage`: envía un mensaje a traves del relay escribiendo en la cola
 *   de notifications del backend (POST /relay/:id/forward). El backend lo entrega al
 *   otro partido por el poller. NUNCA llama a Telegram API directamente.
 * - `closeRelay`: cierra el relay activo para ambas partes (POST /relay/:id/close).
 *   El backend notifica a la otra parte (por la cola) y cierra la relay_session.
 * - `respondConsent`: el canal responde a una solicitud de consentimiento de contacto
 *   (POST /consent/:id/respond). Usado en el flujo de verificacion de identidad.
 * - `requestRelayReveal`: solicita la revelacion bilateral del contacto en un relay
 *   activo (POST /relay/:id/reveal).
 * - `sweepConsent`: tarea de mantenimiento: expira los consent_sessions vencidos
 *   (POST /consent/sweep). Pensado para llamarse desde el ciclo del poller.
 */
export interface BackendClient {
  createPerson(data: unknown): Promise<{ readonly id: string }>;
  registerPerson(
    person: unknown,
    channel: ChannelIdentity,
  ): Promise<{ readonly id: string }>;
  registerPet(
    pet: unknown,
    channel: ChannelIdentity,
  ): Promise<{ readonly id: string }>;
  deleteByChannel(personId: string, channel: ChannelIdentity): Promise<void>;
  markFoundByChannel(personId: string, channel: ChannelIdentity): Promise<void>;
  /**
   * Marca una MASCOTA como encontrada con vida solo si el canal que lo pide es su dueno
   * (POST /pets/:id/found-by-channel). Espeja `markFoundByChannel`; el backend autoriza
   * por canal y reutiliza `NotOwnerError` (403). Slice 1 de mascotas.
   */
  markPetFoundByChannel(petId: string, channel: ChannelIdentity): Promise<void>;
  /**
   * Lista los registros que el DUENO creo desde su canal, para que elija cual
   * marcar/borrar SIN pegar codigos (POST /persons/mine-by-channel). Devuelve la
   * vista del dueno (`OwnedPerson`): SIN contacto (guardrail #1). Canal desconocido o
   * sin registros => lista vacia.
   */
  listMyPersons(channel: ChannelIdentity): Promise<readonly OwnedPerson[]>;
  /**
   * Lista las MASCOTAS que el DUENO creo desde su canal (POST /pets/mine-by-channel).
   * Espeja `listMyPersons`: devuelve la vista del dueno (`OwnedPet`), SIN contacto
   * (guardrail #1). Canal desconocido o sin mascotas => lista vacia.
   */
  listMyPets(channel: ChannelIdentity): Promise<readonly OwnedPet[]>;
  /**
   * Busca personas en el backend (POST /searches).
   * `es_menor` se incluye cuando la maquina recibio una respuesta explicita del
   * usuario (paso 'menor', R2-4a). El backend lo confirma server-side de forma
   * conservadora (judgment-r3 item 5).
   */
  searchPersons(
    query: string,
    zona?: string,
    channel?: ChannelIdentity,
    descripcion?: string,
    es_menor?: boolean,
  ): Promise<readonly PublicPersonResult[]>;
  searchPets(
    query: string,
    zona?: string,
  ): Promise<readonly PublicPetResult[]>;
  /**
   * REENCUENTRO: el BUSCADOR (por su canal) inicia la conexion con una persona elegida
   * (POST /reunion/request). El backend pide el consentimiento de la otra parte. NO se
   * comparte contacto aqui: devuelve solo el estado para que la maquina lo traduzca.
   */
  requestReunion(
    personId: string,
    channel: ChannelIdentity,
  ): Promise<ReunionRequestStatus>;
  /**
   * REENCUENTRO: el REGISTRANTE (por su canal) acepta o rechaza la solicitud pendiente
   * (POST /reunion/consent). El backend correlaciona por el contacto del canal. El
   * contacto, si ambos aceptan, llega despues por notificacion (nunca en esta respuesta).
   */
  reunionConsent(
    decision: ReunionDecision,
    channel: ChannelIdentity,
  ): Promise<ReunionConsentStatus>;
  /**
   * OWNER-ACCEPT LOOP (Model B): el REGISTRANTE acepta una consent_session pendiente
   * por su canal (POST /consent/respond-by-channel, action 'accept'). El backend la
   * correlaciona por la propiedad del canal y ejecuta el doble opt-in. Devuelve el
   * outcome para el mensaje al usuario. 'none' = no había sesión Model B → el
   * adaptador cae al flujo Model A. 'ambiguous' = varias pendientes (LOW-2): `pending`
   * trae la lista sin PII para que el dueño elija. NUNCA transporta contacto (guardrail #1).
   */
  acceptConsentByChannel(channel: ChannelIdentity): Promise<ConsentByChannelResult>;
  /**
   * OWNER-ACCEPT LOOP (Model B): el REGISTRANTE rechaza la consent_session pendiente
   * (POST /consent/respond-by-channel, action 'reject'). 'none' = no había sesión
   * Model B → el adaptador cae al flujo Model A. 'ambiguous' = varias pendientes (LOW-2).
   * Sin contacto (guardrail #1).
   */
  rejectConsentByChannel(channel: ChannelIdentity): Promise<ConsentByChannelResult>;
  /**
   * LOW-2: el dueño resuelve UNA consent_session ESPECÍFICA por su id (POST
   * /consent/:id/respond), elegida desde el botón inline cuando tenía varias pendientes.
   * El backend deriva server-side que el canal es el REGISTRANTE (B5: nunca confía en el
   * rol que declare el cliente) y ejecuta el doble opt-in. Devuelve el outcome para el
   * mensaje al usuario; ante una sesión ya resuelta/declinada o inexistente devuelve
   * 'noop'/'unavailable' (mensaje idempotente, NUNCA reabre un "no", #28). Sin contacto.
   */
  respondConsentById(
    consentId: string,
    decision: ReunionDecision,
    channel: ChannelIdentity,
  ): Promise<RespondByIdOutcome>;
  listZones(): Promise<readonly PublicZone[]>;
  listNeeds(): Promise<readonly PublicNeed[]>;
  // ── Relay methods (F4, design v3) ─────────────────────────────────────────
  /** Consulta si el canal tiene un relay activo. Nunca lanza; null = sin relay. */
  getActiveRelay(channel: ChannelIdentity): Promise<ActiveRelayInfo | null>;
  /**
   * Reenvía un mensaje de texto a traves del relay. Escribe en la cola de
   * notifications del backend; el poller lo entrega. NUNCA llama a Telegram API.
   * guardrail #1: el `text` ya fue escaneado por `scanRelayContent` antes de llegar.
   */
  forwardRelayMessage(
    relayId: string,
    text: string,
    channel: ChannelIdentity,
  ): Promise<void>;
  /** Cierra el relay para ambas partes. El backend notifica a la otra. */
  closeRelay(relayId: string, channel: ChannelIdentity): Promise<void>;
  /** Acepta o rechaza un consent_session pendiente (flujo de verificacion). */
  respondConsent(
    consentId: string,
    decision: "aceptado" | "rechazado",
    channel: ChannelIdentity,
  ): Promise<void>;
  /** Solicita la revelacion bilateral del contacto en el relay activo. */
  requestRelayReveal(relayId: string, channel: ChannelIdentity): Promise<void>;
  /** Sweep de consent_sessions vencidos (tarea de mantenimiento del poller). */
  sweepConsent(): Promise<void>;
  /**
   * Reporte de persona encontrada (Slice D): el BUSCADOR informa que encontro a
   * alguien registrado en el sistema. El backend verifica guards (menor, fallecida,
   * consent-race) y encola la notificacion al REGISTRANTE para confirmar.
   *
   * GUARDRAIL #4: el backend NUNCA fija a_salvo automaticamente.
   * PRIVACIDAD: solo se pasa el id publico de la persona; sin PII de contacto.
   */
  reportRescatado(personId: string, channel: ChannelIdentity): Promise<RescatadoStatus>;
  /**
   * Conexion de MASCOTA encontrada (Slice 2): el FINDER (por su canal) informa que
   * encontro una mascota registrada y el backend la conecta con el DUENO de forma
   * AUTOMATICA (consentimiento bilateral + relay). NO se comparte contacto aqui: el
   * backend abre la sesion, pre-acepta al finder y notifica al dueno con un codigo.
   *
   * PRIVACIDAD: solo se pasa el id publico de la mascota; sin PII de contacto.
   */
  connectFoundPet(petId: string, channel: ChannelIdentity): Promise<ConnectFoundPetStatus>;
}

/**
 * Estado que devuelve el backend tras un reporte de rescatado (POST /rescatado).
 * Sin datos de contacto (guardrail #1).
 */
export type RescatadoStatus =
  | "queued"
  | "human_review"
  | "consent_pending"
  | "self_registered"
  | "owner_unreachable"
  | "failed";

/**
 * Estado que el backend devuelve al FINDER tras iniciar la conexion de una mascota
 * encontrada (POST /pets/:id/found-connect). Espeja `connect_found_pet` de la maquina.
 * Sin contacto (guardrail #1):
 *   - 'requested'   : se abrio la conexion y se aviso al dueno; se espera su respuesta.
 *   - 'unavailable' : no se pudo contactar al dueno (sin dueno, sin canal, o auto-conexion).
 *   - 'failed'      : no se pudo iniciar (fallo transitorio). Mensaje generico.
 */
export type ConnectFoundPetStatus = "requested" | "unavailable" | "failed";

// ── Almacen de sesiones ──────────────────────────────────────────────────────

/**
 * Persistencia del `ConversationState` (serializable) entre mensajes del mismo
 * chat. La maquina es pura: el estado del dialogo lo guarda el adaptador aqui,
 * indexado por `chatId`. Chats distintos no comparten estado.
 */
export interface SessionStore {
  get(chatId: number): ConversationState | undefined;
  set(chatId: number, state: ConversationState): void;
}
