import {
  initialState,
  isGlobalCommand,
  isTrivialInput,
  step,
  RESCUE,
  type ConversationInput,
  type ConversationState,
  type Effect,
  type EffectResult,
  type StepResult,
} from "core";
import { scanRelayContent } from "core/utils/scanRelayContent";
import { detectDomainFromText, initialUnifiedEntryState } from "core/unified-entry";
import type { InlineButton } from "core/menu";
import { sendReplies } from "./send-replies.js";
import { telegramUpdateSchema } from "./telegram-types.js";
import type {
  BackendClient,
  ChannelIdentity,
  ConsentByChannelOutcome,
  PendingConsentSummary,
  RespondByIdOutcome,
  ReunionConsentStatus,
  ReunionDecision,
  SessionStore,
  TelegramTransport,
} from "./ports.js";
import { handleMenuCallbackQuery } from "./handlers/menu.js";
import {
  handleUnifiedEntryUpdate,
  type UnifiedEntryAiDeps,
  type UnifiedEntryHandlerDeps,
} from "./handlers/unified-entry.js";
import type { ChatLock, UpdateDeduplicator } from "./update-guards.js";

/** Plataforma fija de este adaptador (el backend la usa para el vinculo del canal). */
const PLATAFORMA = "telegram" as const;

// Orquestador del adaptador: pega la maquina de `core` con Telegram y el backend.
//
// Responsabilidad UNICA (sin reglas de negocio):
//   1. Sanear el update de Telegram y mapearlo a ConversationInput.
//   2. Correr la maquina (step) y enviar sus `replies` por el transporte.
//   3. Si la maquina pide un `effect`, ejecutarlo contra el backend y re-inyectar
//      el resultado como `effect_result`, enviando luego la respuesta final.
//   4. Persistir el ConversationState entre mensajes del mismo chat.
//
// RELAY INTERCEPT (F4, design v3) — ANTES de la maquina, solo para kind:'text':
//   Si hay relay activo, escanear con scanRelayContent (guardrail #1: bloqueo de
//   telefonos) y, si pasa, reenviar por la cola del backend (NUNCA Telegram API).
//   Si el scan detecta un numero: bloquear y avisar al emisor.
//   Comandos van SIEMPRE a la maquina (F4 bypass). /cancelar con relay activo:
//   cierra el relay y notifica a ambas partes antes de pasar a la maquina.
//
// Toda la logica de dialogo (que pedir, como validar, cuando confirmar) vive en
// la maquina; aqui solo hay transporte, formato y ejecucion de efectos.

/** Dependencias inyectables del orquestador (todo el I/O detras de interfaces). */
export interface UpdateDeps {
  readonly transport: TelegramTransport;
  readonly backend: BackendClient;
  readonly sessions: SessionStore;
  /**
   * A3: dedup por update_id (opcional; se inyecta en produccion). Ausente => sin
   * filtrado (comportamiento previo), util para tests que no lo ejercitan.
   */
  readonly dedup?: UpdateDeduplicator;
  /** A3: lock por chatId para serializar escrituras del mismo chat (opcional). */
  readonly locks?: ChatLock;
  /**
   * Fase C: capa de IA (NLU) OPCIONAL. Ausente o con `client: null` → la IA queda
   * desactivada y el bot se comporta EXACTAMENTE como hoy (fail-open). Cuando hay
   * cliente, el flujo unificado propone intencion/entidades para confirmacion humana.
   */
  readonly ai?: UnifiedEntryAiDeps;
}

/**
 * Arma las deps del handler unificado a partir de las deps del orquestador. El
 * backend se adapta a las lecturas que el handler necesita (busquedas que degradan a
 * lista vacia; suscripcion al caso). La capa de IA se propaga si esta configurada.
 */
function unifiedEntryDeps(deps: UpdateDeps): UnifiedEntryHandlerDeps {
  return {
    transport: deps.transport,
    sessions: deps.sessions as {
      get(chatId: number): unknown;
      set(chatId: number, state: unknown): void;
    },
    backend: {
      searchPersonsUnified: async (query: string) => {
        try {
          return await deps.backend.searchPersons(query);
        } catch {
          return [];
        }
      },
      searchPetsUnified: async (query: string) => {
        try {
          return await deps.backend.searchPets(query);
        } catch {
          return [];
        }
      },
      subscribeToCase: async (_caseId: string, _domain: string) => ({ ok: true }),
    },
    ...(deps.ai !== undefined ? { ai: deps.ai } : {}),
  };
}

/** True si la sesion esta en el menu/idle (no hay flujo activo). */
function isIdleSession(state: unknown): boolean {
  return (
    state === undefined ||
    (typeof state === "object" &&
      state !== null &&
      (state as Record<string, unknown>)["flow"] === "idle")
  );
}

// Mensaje amable ante un fallo de busqueda (no filtra detalles internos).
const SEARCH_FAILED =
  "No pudimos completar la busqueda ahora mismo. Por favor, intentalo de nuevo en un momento.";

// Guia cuando llega contenido SIN texto utilizable (foto sola, sticker, ubicacion...).
// No lo descartamos en silencio: dejariamos a la persona colgada sin respuesta. Las
// fotos aun no se guardan; pedimos la descripcion en texto para poder continuar.
const NO_TEXT_CONTENT =
  "Por ahora solo puedo leer mensajes de texto. Si querias enviar una foto, escribe la " +
  "descripcion en un mensaje y seguimos. (Pronto podras adjuntar fotos.)";

/** Comandos universales que la maquina entiende, normalizados por el adaptador. */
const COMMANDS: Record<string, string> = {
  "/start": "/start",
  "/ayuda": "/ayuda",
  "/help": "/ayuda",
  "/cancelar": "/cancelar",
  "/cancel": "/cancelar",
};

// REENCUENTRO — comandos GLOBALES del REGISTRANTE. Responden a una notificacion PUSH
// ("alguien busca a quien registraste; /conectar o /rechazar"). Se manejan FUERA de la
// maquina de conversacion: la notificacion es push y la sesion del bot es in-memory por
// chat, asi que NO hay un estado de sesion que correlacione. El backend correlaciona la
// solicitud pendiente por la PROPIEDAD del canal (plataforma + chatId). Por eso estos
// comandos no pasan por `step`: van directos al backend con el canal.
const REUNION_ACCEPT_COMMANDS: ReadonlySet<string> = new Set(["/conectar", "/aceptar"]);
const REUNION_REJECT_COMMANDS: ReadonlySet<string> = new Set(["/rechazar", "/rechazo"]);

// Mensajes de cara al usuario para la respuesta del registrante (espanol calido).
const REUNION_ACCEPT_REQUESTED =
  "Gracias. Si la otra parte tambien acepta, les pondremos en contacto para reunirse. " +
  "Nadie comparte su contacto sin el si de ambos.";
// LEGADO Model A: ya NO promete un envio automatico del contacto (ese intercambio
// directo fue ELIMINADO, guardrail #1). Copy HONESTA: por ahora no se puede completar
// el contacto de forma automatica en este caso; no se inventa un equipo humano.
const REUNION_ACCEPT_EXCHANGED =
  "Ambas partes aceptaron conectarse. Por ahora no podemos completar el contacto de forma automatica en este caso. Gracias por confiar en SomosVenezuela.";
const REUNION_REJECTED =
  "Entendido. No compartiremos tu contacto. Gracias por avisarnos.";
const REUNION_NOTHING_PENDING =
  "No tienes ninguna solicitud de conexion pendiente ahora mismo. Si necesitas algo mas, escribe /ayuda.";
const REUNION_CONSENT_FAILED =
  "No pudimos registrar tu respuesta ahora mismo. Por favor, intentalo de nuevo en un momento.";

// OWNER-ACCEPT LOOP (Model B): mensajes cuando el REGISTRANTE (dueno) responde a una
// consent_session pendiente (p. ej. mascota encontrada). Sin PII (guardrail #1).
const CONSENT_BY_CHANNEL_CONNECTED =
  "Listo, quedaron conectados. En un momento podran escribirse por aqui de forma segura.";
const CONSENT_BY_CHANNEL_WAITING = REUNION_ACCEPT_REQUESTED;
const CONSENT_BY_CHANNEL_DECLINED = REUNION_REJECTED;

// LOW-2: cuando el dueno tiene VARIAS solicitudes pendientes a la vez, no resolvemos
// ninguna a ciegas: le mostramos un boton por cada una para que ELIJA cual. Textos sin
// PII (guardrail #1): el label de cada boton es solo "Solicitud N + tiempo relativo".
const CONSENT_AMBIGUOUS_ACCEPT =
  "Tienes varias solicitudes de conexion pendientes. Elegi cual quieres aceptar tocando una:";
const CONSENT_AMBIGUOUS_REJECT =
  "Tienes varias solicitudes de conexion pendientes. Elegi cual quieres rechazar tocando una:";
// Respuesta idempotente cuando la solicitud elegida ya no esta pendiente (otra persona la
// resolvio, expiro, o fue un "no" firme que no se reabre, #28). Amable, sin filtrar internos.
const CONSENT_RESOLVED_IDEMPOTENT =
  "Esa solicitud ya fue atendida o ya no esta disponible. Si necesitas algo mas, escribe /ayuda.";

// MEDIUM fix: cuando el backend indica `truncated` (la lista llego al tope
// FIND_ALL_PENDING_LIMIT), avisamos que hay MAS solicitudes de las que se muestran.
// Sin PII (guardrail #1): ningun numero exacto de solicitudes ni datos de las mismas.
const CONSENT_AMBIGUOUS_TRUNCATED_NOTE =
  "\n\nTienes mas solicitudes ademas de estas; por ahora te mostramos las mas antiguas.";

/** Prefijo de callback_data para la eleccion de una solicitud concreta (LOW-2). */
const CONSENT_CALLBACK_PREFIX = "csnt:";
// Forma del callback_data: csnt:acc:<consentId> | csnt:rej:<consentId>. El UUID (36) mas
// el prefijo (9) cabe holgado en el limite de 64 bytes de Telegram.
const CONSENT_CALLBACK_RE = /^csnt:(acc|rej):(.+)$/;

// Mensajes del relay (espanol neutral, guardrail #1: sin datos de la otra parte).
const RELAY_FORWARDED = "Mensaje enviado.";
const RELAY_CLOSED_SELF =
  "Conversacion cerrada. Si quieres conectar de nuevo, inicia una nueva busqueda.";
const RELAY_CLOSE_FAILED =
  "No pudimos cerrar la conversacion ahora mismo. Por favor, intentalo de nuevo.";

// REVEAL BILATERAL: /compartir_contacto — solicita compartir el contacto con la otra parte.
// El intercambio solo ocurre cuando AMBAS partes lo pidieron (guardrail #1).
const RELAY_REVEAL_REQUESTED =
  "Solicitud enviada. Compartiremos el contacto cuando la otra persona tambien lo acepte.";
const RELAY_REVEAL_NO_RELAY =
  "No tienes ninguna conexion activa ahora mismo. Si necesitas ayuda, escribe /ayuda.";
const RELAY_REVEAL_FAILED =
  "No pudimos procesar tu solicitud ahora mismo. Por favor, intentalo de nuevo en un momento.";

/**
 * Punto de entrada del adaptador. Aplica dos guardas de robustez (A3) ANTES de procesar:
 *  1. Idempotencia por update_id: descarta reintentos del mismo update (sin reprocesar
 *     efectos). El chequeo es SINCRONO para ser seguro ante reintentos concurrentes de
 *     Telegram tras un cold start.
 *  2. Lock por chatId: serializa el procesamiento del mismo chat para que un doble-tap de
 *     "Confirmar" no dispare dos escrituras (doble create).
 * Ambas guardas son opcionales: si no se inyectan (tests), el comportamiento es el previo.
 *
 * FIX 1 (judgment-day, invariante de Fase B): el ACK de un callback_query (apaga el
 * spinner del boton) se manda AQUI, ANTES del ChatLock. Antes de este fix, el ACK vivia
 * dentro de `handleMenuCallbackQuery`, que corre DENTRO de `processUpdate`, que corre
 * DENTRO de `locks.run(chatId, ...)`: si el mismo chat tenia una tarea LENTA en curso
 * (busqueda/registro con cold start ~30s), el callback quedaba encolado detras del lock
 * y el spinner giraba hasta que esa tarea terminara. El ACK es rapido, idempotente y NO
 * depende del estado de la conversacion: no hay razon para serializarlo con el resto del
 * chat. El DESPACHO del callback (que efecto dispara, que responde) SI sigue dentro del
 * lock (mas abajo, en `dispatch` -> `handleMenuCallbackQuery`), porque eso si puede
 * escribir estado y necesita la misma exclusion mutua que el resto de los updates.
 */
export async function handleUpdate(rawUpdate: unknown, deps: UpdateDeps): Promise<void> {
  const updateId = extractUpdateId(rawUpdate);
  if (deps.dedup !== undefined && updateId !== null && !deps.dedup.markIfNew(updateId)) {
    // Update ya procesado (reintento de Telegram): se descarta sin reprocesar efectos.
    return;
  }

  // ACK temprano del callback_query (ver FIX 1 arriba): fuera del lock, best-effort. Si
  // falla aqui, `handleMenuCallbackQuery` (dentro del lock, mas abajo) lo reintenta, asi
  // el spinner igual se apaga tarde o temprano.
  const earlyCallbackQueryId = extractCallbackQueryId(rawUpdate);
  let ackedEarly = false;
  if (earlyCallbackQueryId !== null) {
    try {
      await deps.transport.answerCallbackQuery(earlyCallbackQueryId);
      ackedEarly = true;
    } catch {
      // Best-effort: el reintento (no condicionado a `ackedEarly`) sigue mas abajo.
    }
  }

  const chatId = rescueChatId(rawUpdate);
  if (deps.locks !== undefined && chatId !== null) {
    await deps.locks.run(chatId, () => processUpdate(rawUpdate, deps, ackedEarly));
    return;
  }
  await processUpdate(rawUpdate, deps, ackedEarly);
}

/** Extrae el `update_id` de cualquier update saneado (para la dedup). */
function extractUpdateId(rawUpdate: unknown): number | null {
  const parsed = telegramUpdateSchema.safeParse(rawUpdate);
  return parsed.success ? parsed.data.update_id : null;
}

/**
 * Extrae el `id` del `callback_query` de un update saneado, o `null` si el update no
 * trae uno (o si le falta el `id`; FIX 4 hace el saneo tolerante ante esa forma rara).
 */
function extractCallbackQueryId(rawUpdate: unknown): string | null {
  const parsed = telegramUpdateSchema.safeParse(rawUpdate);
  if (!parsed.success) return null;
  return parsed.data.callback_query?.id ?? null;
}

/**
 * Procesa un update envolviendo el despacho con una RED DE SEGURIDAD final: si el update
 * trae contenido real de un chat de usuario y, tras procesarlo, NO se emitio ninguna
 * respuesta, envia un mensaje de rescate para no dejar a la persona colgada. Los updates
 * legitimamente ignorables (sin `message`) no disparan el rescate.
 *
 * `ackedEarly` (FIX 1): true si `handleUpdate` ya mando el ACK del callback_query ANTES
 * del ChatLock. Se propaga a `dispatch` para que `handleMenuCallbackQuery` no lo repita.
 */
async function processUpdate(
  rawUpdate: unknown,
  deps: UpdateDeps,
  ackedEarly = false,
): Promise<void> {
  // Contamos las respuestas emitidas envolviendo el transporte. Todos los caminos de
  // `dispatch` (y sus sub-handlers) envian por esta instancia, asi que el contador es fiable.
  let sentCount = 0;
  const countingTransport: TelegramTransport = {
    sendMessage: async (
      chatId: number,
      text: string,
      buttons?: readonly (readonly string[])[],
    ): Promise<void> => {
      sentCount += 1;
      await deps.transport.sendMessage(chatId, text, buttons);
    },
    // El menu inline TAMBIEN es una respuesta visible: cuenta para la red de seguridad.
    sendInlineKeyboard: async (chatId, text, rows): Promise<void> => {
      sentCount += 1;
      await deps.transport.sendInlineKeyboard(chatId, text, rows);
    },
    // El ACK del callback (apagar el spinner) NO es un mensaje al usuario: NO cuenta.
    answerCallbackQuery: async (callbackQueryId, text): Promise<void> => {
      await deps.transport.answerCallbackQuery(callbackQueryId, text);
    },
  };

  try {
    await dispatch(rawUpdate, { ...deps, transport: countingTransport }, ackedEarly);
  } catch (error) {
    // RED DE SEGURIDAD FINAL: si `dispatch` (o cualquier `sendMessage` que dispare
    // dentro, p. ej. por un timeout de `fetchWithTimeout` o un `!res.ok` de la API de
    // Telegram) lanza sin haber sido atrapado en un nivel mas interno, NO dejamos a
    // la persona en silencio absoluto. Solo registramos (sin PII) e intentamos, best
    // effort, enviar RESCUE.
    //
    // TRADE-OFF DELIBERADO (invariante innegociable): NO reejecutamos el efecto que
    // pudo haber quedado a mitad de camino, ni desmarcamos el `update_id` del dedup
    // ni liberamos el lock del chat antes de tiempo: reintentar automaticamente aqui
    // arriesgaria una escritura DOBLE (doble registro), que en una plataforma de
    // busqueda de personas es peor que pedirle a la persona que reintente. Si el
    // fallo ocurrio ANTES de cualquier escritura, la persona recibe RESCUE en vez de
    // un reintento automatico: es aceptable, y nunca peor que el silencio total que
    // habia antes de este fix.
    console.error(
      "[bot-telegram] Fallo no atrapado procesando un update; se intenta enviar RESCUE.",
      String(error),
    );
    const chatId = rescueChatId(rawUpdate);
    if (chatId !== null) {
      try {
        await deps.transport.sendMessage(chatId, RESCUE);
      } catch {
        // Best-effort: si tambien falla el envio de rescate, no hay mas margen aqui;
        // el error original ya quedo registrado arriba.
      }
    }
    return;
  }

  if (sentCount > 0) return;
  const chatId = rescueChatId(rawUpdate);
  if (chatId !== null) {
    // FIX 3 (judgment-day): tambien best-effort, en simetria con el RESCUE del catch de
    // arriba. Con la Fase B, mas caminos de callback llegan a esta rama (p. ej. un
    // callback_query desconocido que no dispara ninguna respuesta); si este envio
    // tambien fallara, no queremos que la excepcion escape de `processUpdate` sin atrapar.
    try {
      await deps.transport.sendMessage(chatId, RESCUE);
    } catch {
      // Best-effort: si tambien falla el envio de rescate, no hay mas margen aqui.
    }
  }
}

/**
 * Devuelve el chatId cuando el update trae contenido real de un chat de usuario que
 * merece una respuesta de rescate: un `message` O un `callback_query` (toque de un
 * boton inline del menu M-1). Para un callback usamos `message.chat.id` y, si no
 * viene (mensaje viejo o inaccesible), caemos a `from.id`. Asi un callback que falle
 * NUNCA deja al usuario en silencio ni con el spinner girando para siempre.
 *
 * Devuelve `null` para updates legitimamente ignorables sin `message` ni
 * `callback_query` (edited_message, my_chat_member, channel_post...). Reusa el schema
 * de saneo (guardrail #6).
 */
function rescueChatId(rawUpdate: unknown): number | null {
  const parsed = telegramUpdateSchema.safeParse(rawUpdate);
  if (!parsed.success) return null;
  const { message, callback_query } = parsed.data;
  if (message !== undefined) return message.chat.id;
  if (callback_query !== undefined) {
    return callback_query.message?.chat.id ?? callback_query.from?.id ?? null;
  }
  return null;
}

/**
 * Procesa un update crudo de Telegram de principio a fin. No lanza ante updates
 * raros (los ignora) ni ante fallos del backend (responde un mensaje amable).
 *
 * `ackedEarly` (FIX 1): true si `handleUpdate` ya mando el ACK del callback_query antes
 * del ChatLock; se pasa como `skipAck` a `handleMenuCallbackQuery` para no repetirlo.
 */
async function dispatch(
  rawUpdate: unknown,
  deps: UpdateDeps,
  ackedEarly = false,
): Promise<void> {
  // 0) Menu inline (callback_query): intercept ANTES de parsear mensaje.
  //    handleMenuCallbackQuery retorna true si lo manejo; false si no aplica.
  //
  // MenuCallbackDeps.sessions uses a wider PersistableState union that includes
  // UnifiedEntryState in addition to ConversationState. We bridge via an adapter
  // that satisfies the wider type. The cast in get() is safe: ConversationState
  // is always a valid PersistableState. The set() cast is also safe because the
  // menu handler only ever writes back a state that originated from the machine
  // OR from `SEARCH_REGISTER_PERSON`/`SEARCH_REGISTER_PET`, que escriben un
  // `UnifiedEntryState` fresco (`initialUnifiedEntryState`), tambien valido en
  // `PersistableState`.
  if (
    await handleMenuCallbackQuery(rawUpdate, {
      transport: deps.transport,
      sessions: {
        get: (chatId: number) => deps.sessions.get(chatId) as ReturnType<
          Parameters<typeof handleMenuCallbackQuery>[1]["sessions"]["get"]
        >,
        set: (chatId: number, state: ReturnType<
          Parameters<typeof handleMenuCallbackQuery>[1]["sessions"]["get"]
        >) => {
          deps.sessions.set(chatId, state as Parameters<typeof deps.sessions.set>[1]);
        },
      },
      // Los botones del menu que arrancan un flujo de la maquina se ejecutan por el
      // MISMO pipeline que el texto (step -> replies -> efecto -> re-inyeccion). Asi
      // dispatchMenuEntry deja de ser codigo muerto: los efectos SI corren y persisten.
      runMachineCommand: (chatId: number, command: string) =>
        runConversation(chatId, { kind: "command", command }, deps),
      // FIX 1: si `handleUpdate` ya ACKeo este callback_query ANTES del ChatLock, no lo
      // repetimos aqui (evita un doble answerCallbackQuery sin motivo).
      skipAck: ackedEarly,
    })
  )
    return;

  // 0b) Eleccion de una solicitud concreta (LOW-2): callback_query con prefijo `csnt:`.
  //     El dueno toco uno de los botones que le mostramos cuando tenia varias pendientes.
  //     Se maneja aqui, antes de parsear el mensaje (un callback no trae message.text).
  if (await handleConsentCallbackQuery(rawUpdate, deps)) return;

  // 1) Sanear: lo que no sea un mensaje de un chat se ignora con seguridad.
  const parsed = telegramUpdateSchema.safeParse(rawUpdate);
  if (!parsed.success) return;

  const message = parsed.data.message;
  if (message === undefined) return;

  const chatId = message.chat.id;
  // Telegram pone el texto al pie de una foto en `caption`, no en `text`. Tomamos lo
  // primero disponible para no perder lo que la persona escribio al mandar una foto.
  const content = message.text ?? message.caption;
  if (content === undefined) {
    // Contenido sin texto (foto sola, sticker, ubicacion...): guiamos en vez de
    // descartar en silencio, para no dejar a la persona colgada sin respuesta.
    await deps.transport.sendMessage(chatId, NO_TEXT_CONTENT);
    return;
  }

  // REENCUENTRO: /conectar | /rechazar del REGISTRANTE se atienden ANTES de la maquina
  // (comandos globales, sin estado de sesion). Si lo manejamos aqui, terminamos.
  if (await handleReunionConsent(chatId, content, deps)) return;

  // REVEAL BILATERAL (PR7): /compartir_contacto — solicitar reveal de contacto en relay activo.
  // Comando global fuera de la maquina: requiere relay activo. El intercambio solo ocurre
  // cuando AMBAS partes lo pidieron (guardrail #1: el telefono nunca viaja hasta entonces).
  if (await handleCompartirContacto(chatId, content, deps)) return;

  // FIX 2 (judgment-day): TODO comando global reconocido por la maquina de `core`
  // (/start, /ayuda, /cancelar y tambien /borrar, /rescatado, /puntos, /necesidades...
  // via `isGlobalCommand`, que espeja `CMD_TO_FLOW`) debe llegar SIEMPRE a la maquina
  // para SALIR de cualquier flujo, aunque la sesion este en unified_entry. Antes de este
  // fix, la lista local (`GLOBAL_RESET_COMMANDS`) solo tenia /ayuda y /cancelar: cualquier
  // OTRO comando global se tragaba como texto de busqueda dentro de unified_entry en vez
  // de sacar a la persona del flujo. `/start` sale por aqui igual que el resto: la maquina
  // responde `toMenu(WELCOME)`, que el adaptador emite como el menu inline unificado.
  const isGlobalReset = isGlobalCommand(globalCommand(content));

  // Flujo unificado U-1: si la sesion esta en ese flujo, el handler lo maneja (salvo que
  // sea un comando global de salida, que debe ir a la maquina).
  if (!isGlobalReset && (await handleUnifiedEntryUpdate(rawUpdate, unifiedEntryDeps(deps))))
    return;

  const input = toInput(content);
  const channel: ChannelIdentity = { plataforma: PLATAFORMA, chatId: String(chatId) };

  // F4 RELAY INTERCEPT — solo para kind:'text'; comandos van siempre a la maquina.
  if (input.kind === "text") {
    if (await handleRelayIntercept(chatId, channel, input.text, deps)) return;
  } else {
    // Comando /cancelar: verificar si hay relay activo para cerrarlo antes de maquina.
    const verb = parseCommandVerb(content);
    if (verb === "/cancelar") {
      if (await handleCancelarRelay(chatId, channel, deps)) return;
    }
  }

  // ── COLD-START IA (Fase C, decision del owner) ────────────────────────────
  // Si la sesion esta en idle y llega TEXTO libre (no comando) y HAY cliente IA,
  // arrancamos el flujo unificado (que ira a `extracting`) para entender el mensaje.
  // SIN cliente IA (o sin clave), NO se toca nada: idle + texto sigue mostrando el
  // menu por la maquina (comportamiento EXACTO de hoy). Va tras el relay-intercept
  // (un relay activo gana) y solo para texto libre.
  //
  // FIX 3 (judgment-day, ALTO): si el texto es TRIVIAL (saludo, "1", "gracias"...),
  // NO arrancamos el flujo unificado — mostramos el menu clasico, sin gastar una
  // llamada a la IA en algo que evidentemente no describe a nadie (stack gratuito).
  //
  // FIX 4 (judgment-day, MEDIO): el dominio inicial ya NO se fija a ciegas en
  // "person" — `detectDomainFromText` mira palabras clave de mascota en el
  // mensaje, asi que si la IA degrada mas adelante la busqueda clasica cae en el
  // dominio correcto (antes: "se perdio mi perro" buscaba en la tabla de personas).
  if (
    input.kind === "text" &&
    deps.ai?.client != null &&
    isIdleSession(deps.sessions.get(chatId)) &&
    !isTrivialInput(input.text)
  ) {
    deps.sessions.set(
      chatId,
      initialUnifiedEntryState(detectDomainFromText(input.text)) as unknown as ConversationState,
    );
    if (await handleUnifiedEntryUpdate(rawUpdate, unifiedEntryDeps(deps))) return;
  }

  await runConversation(chatId, input, deps);
}

// ── Relay intercept (F4, design v3) ─────────────────────────────────────────

/**
 * Maneja un mensaje de texto cuando hay un relay activo.
 * Retorna true si el mensaje fue procesado por el relay (reenvio o bloqueo).
 * Retorna false si no hay relay activo (el flujo normal de la maquina continua).
 *
 * guardrail #1: el scan de telefono es BLOQUEANTE. Si se detecta un numero:
 *   - NO se reenvía nada.
 *   - Se avisa al emisor con el mensaje de seguridad del scanRelayContent.
 */
async function handleRelayIntercept(
  chatId: number,
  channel: ChannelIdentity,
  text: string,
  deps: UpdateDeps,
): Promise<boolean> {
  let relay;
  try {
    relay = await deps.backend.getActiveRelay(channel);
  } catch {
    relay = null;
  }
  if (relay === null) return false;

  // Scan BLOQUEANTE de contenido (judgment-r3 item 12).
  const scan = scanRelayContent(text);
  if (!scan.ok) {
    await deps.transport.sendMessage(chatId, scan.reason);
    return true;
  }

  // Reenviar el mensaje por la cola del backend (NUNCA Telegram API directa).
  try {
    await deps.backend.forwardRelayMessage(relay.relayId, text, channel);
    await deps.transport.sendMessage(chatId, RELAY_FORWARDED);
  } catch {
    await deps.transport.sendMessage(
      chatId,
      "No pudimos enviar el mensaje ahora mismo. Por favor, intentalo de nuevo.",
    );
  }
  return true;
}

/**
 * Maneja /cancelar cuando hay un relay activo para este canal.
 * Retorna true si el relay fue cerrado (y el comando fue manejado por el relay).
 * Retorna false si no hay relay activo (la maquina debe manejar /cancelar normalmente).
 */
async function handleCancelarRelay(
  chatId: number,
  channel: ChannelIdentity,
  deps: UpdateDeps,
): Promise<boolean> {
  let relay;
  try {
    relay = await deps.backend.getActiveRelay(channel);
  } catch {
    relay = null;
  }
  if (relay === null) return false;

  try {
    await deps.backend.closeRelay(relay.relayId, channel);
    await deps.transport.sendMessage(chatId, RELAY_CLOSED_SELF);
  } catch {
    await deps.transport.sendMessage(chatId, RELAY_CLOSE_FAILED);
  }
  return true;
}

/**
 * Atiende el comando /compartir_contacto: solicita el reveal bilateral del contacto
 * en el relay activo de este canal. Retorna true si el comando fue atendido.
 *
 * Solo funciona si hay un relay activo. El intercambio de contacto solo ocurre cuando
 * AMBAS partes lo piden (guardrail #1): aqui solo se registra la solicitud del canal
 * que llama; el backend notifica al otro lado y entrega el teléfono si ambos acordaron.
 */
async function handleCompartirContacto(
  chatId: number,
  content: string,
  deps: UpdateDeps,
): Promise<boolean> {
  const verb = parseCommandVerb(content);
  if (verb !== "/compartir_contacto") return false;

  const channel: ChannelIdentity = { plataforma: PLATAFORMA, chatId: String(chatId) };

  // Verificar que hay un relay activo para este canal.
  let relay;
  try {
    relay = await deps.backend.getActiveRelay(channel);
  } catch {
    relay = null;
  }

  if (relay === null) {
    await deps.transport.sendMessage(chatId, RELAY_REVEAL_NO_RELAY);
    return true;
  }

  // Solicitar el reveal bilateral al backend.
  try {
    await deps.backend.requestRelayReveal(relay.relayId, channel);
    await deps.transport.sendMessage(chatId, RELAY_REVEAL_REQUESTED);
  } catch {
    await deps.transport.sendMessage(chatId, RELAY_REVEAL_FAILED);
  }
  return true;
}

/** Extrae el verbo de un comando del texto (ej. '/cancelar @bot args' -> '/cancelar'). */
function parseCommandVerb(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return "";
  return trimmed.split(/\s+/)[0]?.split("@")[0]?.toLowerCase() ?? "";
}

/**
 * Devuelve el comando GLOBAL normalizado del texto (aplicando alias como /help->/ayuda,
 * /cancel->/cancelar), o "" si el texto no es un comando. Usa el mismo mapa `COMMANDS`
 * que `toInput`, para que la deteccion de comandos globales coincida con la maquina.
 */
function globalCommand(content: string): string {
  const verb = parseCommandVerb(content);
  if (verb === "") return "";
  return COMMANDS[verb] ?? verb;
}

// ── Reunion consent (commands /conectar | /rechazar) ─────────────────────────

/**
 * Atiende los comandos GLOBALES de reencuentro del registrante (/conectar | /rechazar).
 * Devuelve `true` si el contenido era uno de esos comandos (y ya se respondio), o
 * `false` si no lo era (para que siga el flujo normal de la maquina).
 *
 * No usa la sesion: el backend correlaciona la solicitud pendiente por la PROPIEDAD del
 * canal. El contacto, si ambos aceptan, llega despues por notificacion (nunca aqui).
 */
async function handleReunionConsent(
  chatId: number,
  content: string,
  deps: UpdateDeps,
): Promise<boolean> {
  const verb = content.trim().split(/\s+/)[0]?.split("@")[0]?.toLowerCase() ?? "";
  const isAccept = REUNION_ACCEPT_COMMANDS.has(verb);
  const isReject = REUNION_REJECT_COMMANDS.has(verb);
  if (!isAccept && !isReject) return false;

  const channel: ChannelIdentity = { plataforma: PLATAFORMA, chatId: String(chatId) };

  // MODEL B FIRST (owner-accept loop): el mismo /aceptar|/rechazar debe cerrar una
  // consent_session pendiente (p. ej. mascota encontrada) donde este canal es el
  // REGISTRANTE. Si el backend encuentra y resuelve una, respondemos el mensaje
  // correcto y TERMINAMOS. Solo si NO habia sesion Model B ('none') caemos al flujo
  // Model A de reencuentro LEGADO: ese camino YA NO revela ningun telefono (el
  // intercambio directo fue eliminado, guardrail #1). Ante un fallo del Model B
  // tambien caemos al Model A: nunca dejamos al usuario sin respuesta (guardrail #1).
  try {
    const result = isAccept
      ? await deps.backend.acceptConsentByChannel(channel)
      : await deps.backend.rejectConsentByChannel(channel);
    if (result.outcome === "ambiguous") {
      // LOW-2: el dueno tiene VARIAS pendientes. NO resolvemos ninguna a ciegas: le
      // mostramos un boton por cada una (label sin PII) para que ELIJA cual. El toque
      // vuelve como callback_query `csnt:acc|rej:<id>` (handleConsentCallbackQuery).
      const pending = result.pending ?? [];
      if (pending.length > 0) {
        const baseMsg = isAccept ? CONSENT_AMBIGUOUS_ACCEPT : CONSENT_AMBIGUOUS_REJECT;
        // MEDIUM fix: si el backend truncó la lista (tope FIND_ALL_PENDING_LIMIT), avisar
        // sin PII que hay más solicitudes ademas de las mostradas.
        const msg =
          result.truncated === true ? baseMsg + CONSENT_AMBIGUOUS_TRUNCATED_NOTE : baseMsg;
        await deps.transport.sendInlineKeyboard(
          chatId,
          msg,
          consentChoiceKeyboard(pending, isAccept),
        );
        return true;
      }
      // Anomalia (ambiguous sin lista): no resolvemos a ciegas; caemos al Model A honesto.
    } else if (result.outcome !== "none") {
      await deps.transport.sendMessage(chatId, consentByChannelMessage(result.outcome));
      return true;
    }
  } catch {
    // Model B no disponible: caemos al Model A (comportamiento previo).
  }

  // MODEL A (reencuentro de personas, LEGADO): ya NO revela ningun telefono; el
  // intercambio directo de contacto fue eliminado de esta ruta (guardrail #1).
  const decision = isAccept ? "aceptado" : "rechazado";
  try {
    const status = await deps.backend.reunionConsent(decision, channel);
    await deps.transport.sendMessage(chatId, reunionConsentMessage(status));
  } catch {
    // Fallo del backend: mensaje generico, sin filtrar detalles internos (guardrail #1/#6).
    await deps.transport.sendMessage(chatId, REUNION_CONSENT_FAILED);
  }
  return true;
}

/** Traduce el outcome del owner-accept loop (Model B) a un mensaje calido. */
function consentByChannelMessage(
  outcome: Exclude<ConsentByChannelOutcome, "none" | "ambiguous">,
): string {
  switch (outcome) {
    case "relay_opened":
      return CONSENT_BY_CHANNEL_CONNECTED;
    case "waiting":
      return CONSENT_BY_CHANNEL_WAITING;
    case "declined":
      return CONSENT_BY_CHANNEL_DECLINED;
  }
}

/**
 * Atiende el callback_query de eleccion de una solicitud concreta (LOW-2): el dueno toco
 * uno de los botones `csnt:acc|rej:<id>` que le mostramos cuando tenia varias pendientes.
 * Resuelve ESA sesion por su id (POST /consent/:id/respond) y responde el mensaje correcto.
 *
 * Devuelve `true` si el callback era una eleccion de solicitud (ya respondida), o `false`
 * si no le corresponde (otro prefijo o forma desconocida): el llamador sigue y la red de
 * seguridad de processUpdate envia RESCUE. El ACK del spinner ya lo hizo `handleUpdate`
 * (o el handler del menu como retry), asi que aqui solo resolvemos y respondemos.
 */
async function handleConsentCallbackQuery(
  rawUpdate: unknown,
  deps: UpdateDeps,
): Promise<boolean> {
  const parsed = telegramUpdateSchema.safeParse(rawUpdate);
  if (!parsed.success) return false;
  const cq = parsed.data.callback_query;
  if (cq === undefined) return false;

  const data = cq.data;
  if (data === undefined || !data.startsWith(CONSENT_CALLBACK_PREFIX)) return false;

  const choice = parseConsentCallback(data);
  if (choice === null) return false; // prefijo csnt: pero forma desconocida → RESCUE.

  const chatId = cq.message?.chat.id ?? cq.from?.id;
  if (chatId === undefined) return false;

  const channel: ChannelIdentity = { plataforma: PLATAFORMA, chatId: String(chatId) };
  let outcome: RespondByIdOutcome;
  try {
    outcome = await deps.backend.respondConsentById(
      choice.consentId,
      choice.decision,
      channel,
    );
  } catch {
    // Nunca dejamos al usuario colgado: un fallo se trata como idempotente/no disponible.
    outcome = "unavailable";
  }
  await deps.transport.sendMessage(chatId, respondByIdMessage(outcome));
  return true;
}

/**
 * Parsea el callback_data de una eleccion de solicitud: `csnt:acc:<id>` → aceptado,
 * `csnt:rej:<id>` → rechazado. Devuelve null si no encaja (forma desconocida).
 */
function parseConsentCallback(
  data: string,
): { readonly decision: ReunionDecision; readonly consentId: string } | null {
  const match = CONSENT_CALLBACK_RE.exec(data);
  if (match === null) return null;
  const action = match[1];
  const consentId = match[2];
  if (consentId === undefined || consentId.length === 0) return null;
  return {
    decision: action === "acc" ? "aceptado" : "rechazado",
    consentId,
  };
}

/**
 * Arma el teclado inline de eleccion: un boton por solicitud pendiente. El label NO lleva
 * PII (guardrail #1): solo el ordinal y el tiempo relativo desde que llego la solicitud.
 */
function consentChoiceKeyboard(
  pending: readonly PendingConsentSummary[],
  isAccept: boolean,
): InlineButton[][] {
  const action = isAccept ? "acc" : "rej";
  return pending.map((p, index) => [
    {
      text: `Solicitud ${index + 1} - ${relativeTime(p.createdAt)}`,
      callbackData: `${CONSENT_CALLBACK_PREFIX}${action}:${p.consentId}`,
    },
  ]);
}

/** Tiempo relativo humano y sin PII a partir de un timestamp ISO (para el label del boton). */
function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "hace un momento";
  const diffMs = Date.now() - then;
  if (diffMs < 60_000) return "recien";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  const days = Math.floor(hours / 24);
  return `hace ${days} d`;
}

/** Traduce el resultado de resolver una solicitud por id (LOW-2) a un mensaje calido. */
function respondByIdMessage(outcome: RespondByIdOutcome): string {
  switch (outcome) {
    case "relay_opened":
      return CONSENT_BY_CHANNEL_CONNECTED;
    case "waiting":
      return CONSENT_BY_CHANNEL_WAITING;
    case "declined":
      return CONSENT_BY_CHANNEL_DECLINED;
    case "noop":
    case "unavailable":
      return CONSENT_RESOLVED_IDEMPOTENT;
  }
}

/** Traduce el estado del consentimiento del registrante a un mensaje calido. */
function reunionConsentMessage(status: ReunionConsentStatus): string {
  switch (status) {
    case "exchanged":
      return REUNION_ACCEPT_EXCHANGED;
    case "accepted_waiting":
      return REUNION_ACCEPT_REQUESTED;
    case "rejected":
      return REUNION_REJECTED;
    case "not_found":
      return REUNION_NOTHING_PENDING;
  }
}

/** Mapea el texto del usuario a una entrada de la maquina (texto o comando). */
function toInput(text: string): ConversationInput {
  const trimmed = text.trim();
  if (trimmed.startsWith("/")) {
    // El comando puede venir con argumentos o con @nombrebot; tomamos el verbo.
    const verb = trimmed.split(/\s+/)[0]?.split("@")[0]?.toLowerCase() ?? trimmed;
    const command = COMMANDS[verb] ?? verb;
    return { kind: "command", command };
  }
  return { kind: "text", text };
}

/**
 * Corre la maquina con una entrada, envia las respuestas, y si hay un efecto lo
 * ejecuta y vuelve a correr la maquina con el `effect_result`. Persiste el estado
 * final una sola vez al terminar.
 */
async function runConversation(
  chatId: number,
  input: ConversationInput,
  deps: UpdateDeps,
): Promise<void> {
  const current = deps.sessions.get(chatId) ?? initialState;
  const result = step(current, input);

  await sendReplies(chatId, result.replies, deps.transport);

  if (result.effect === undefined) {
    deps.sessions.set(chatId, result.state);
    return;
  }

  // Hay un efecto: lo ejecutamos y re-inyectamos su resultado en la maquina.
  // La identidad del canal (plataforma + chatId como cadena) viaja al backend para
  // vincular registros/busquedas al usuario y autorizar su borrado.
  const channel: ChannelIdentity = { plataforma: PLATAFORMA, chatId: String(chatId) };
  await runEffect(chatId, channel, result, deps);
}

/**
 * Ejecuta el efecto pedido por la maquina contra el backend y re-inyecta el
 * `effect_result`. La maquina emite entonces la respuesta final, que enviamos.
 */
async function runEffect(
  chatId: number,
  channel: ChannelIdentity,
  pending: StepResult,
  deps: UpdateDeps,
): Promise<void> {
  const effect = pending.effect;
  if (effect === undefined) {
    deps.sessions.set(chatId, pending.state);
    return;
  }

  const effectResult = await executeEffect(effect, channel, deps.backend);
  if (effectResult === null) {
    // Fallo del backend ya comunicado al usuario; volvemos a idle sin re-inyectar.
    await deps.transport.sendMessage(chatId, SEARCH_FAILED);
    deps.sessions.set(chatId, initialState);
    return;
  }

  // Re-inyectamos el resultado: la maquina produce ahora la respuesta final.
  const finalResult = step(pending.state, {
    kind: "effect_result",
    result: effectResult,
  });
  await sendReplies(chatId, finalResult.replies, deps.transport);
  deps.sessions.set(chatId, finalResult.state);
}

/**
 * Llama al backend segun el efecto y devuelve el `EffectResult` a re-inyectar.
 * Devuelve `null` SOLO cuando el fallo no se puede representar como resultado de
 * la maquina (p. ej. la busqueda lanza); en ese caso el llamador responde amable.
 *
 * NUNCA pide ni procesa `contact_id`: registrar/buscar mandan lo que arma la maquina
 * (sin contacto de terceros) y las busquedas reciben la vista publica. El vinculo
 * usuario<->canal viaja en `channel` para que el backend autorice el borrado y pueda
 * notificar despues por el canal correcto.
 */
async function executeEffect(
  effect: Effect,
  channel: ChannelIdentity,
  backend: BackendClient,
): Promise<EffectResult | null> {
  switch (effect.type) {
    case "create_person": {
      try {
        // Registro VINCULADO al canal: el backend persiste channel + opt_in.
        // Devolvemos el id para que la maquina se lo entregue al usuario (derecho
        // al borrado, principio #5). El id NO es PII de contacto (guardrail #1).
        const { id } = await backend.registerPerson(effect.data, channel);
        return { type: "create_person", ok: true, id };
      } catch {
        // Fallo de alta: la maquina sabe re-pedir confirmacion con REGISTER_FAILED.
        // No propagamos el detalle interno del error (guardrail #1/#6).
        return { type: "create_person", ok: false };
      }
    }
    case "create_pet": {
      try {
        // Alta de mascota VINCULADA al canal: el backend persiste channel + opt_in.
        // Devolvemos el id de la mascota (no es PII de contacto) para el borrado.
        const { id } = await backend.registerPet(effect.data, channel);
        return { type: "create_pet", ok: true, id };
      } catch {
        // Fallo de alta: la maquina re-pide confirmacion con REGISTER_PET_FAILED.
        return { type: "create_pet", ok: false };
      }
    }
    case "search_persons": {
      try {
        // Pasamos el canal para vincular al buscador (lo notificaremos si hay match).
        // `zona` y `descripcion` son los campos estructurados que el matcher pondera.
        // `es_menor` se deriva de la edad declarada (edad < 18 => menor) o, si la
        // edad se omitio, de la respuesta explicita al paso 'menor' (R2-4a). Es una
        // señal del buscador, no el gate de menores (ese usa el registro propio).
        const results = await backend.searchPersons(
          effect.query,
          effect.zona,
          channel,
          effect.descripcion,
          effect.es_menor,
        );
        return { type: "search_persons", results };
      } catch {
        // La maquina no modela "busqueda fallida"; lo gestiona el adaptador (null).
        return null;
      }
    }
    case "search_pets": {
      try {
        const results = await backend.searchPets(effect.query, effect.zona);
        return { type: "search_pets", results };
      } catch {
        // Igual que personas: el fallo de busqueda lo gestiona el adaptador (null).
        return null;
      }
    }
    case "list_my_persons": {
      try {
        // El dueno lista SUS registros para marcar/borrar (autoriza por canal). La
        // respuesta es la vista del dueno (sin contacto). El fallo lo gestiona el
        // adaptador (null -> mensaje generico, igual que las demas lecturas).
        const persons = await backend.listMyPersons(channel);
        return { type: "list_my_persons", persons };
      } catch {
        return null;
      }
    }
    case "list_my_pets": {
      try {
        // El dueno lista SUS mascotas para marcar (autoriza por canal). Espeja
        // list_my_persons: vista del dueno (sin contacto), fallo -> null.
        const pets = await backend.listMyPets(channel);
        return { type: "list_my_pets", pets };
      } catch {
        return null;
      }
    }
    case "list_zones": {
      try {
        // Lectura publica del mapa (sin contacto). El fallo lo gestiona el adaptador.
        const zones = await backend.listZones();
        return { type: "list_zones", zones };
      } catch {
        return null;
      }
    }
    case "list_needs": {
      try {
        const needs = await backend.listNeeds();
        return { type: "list_needs", needs };
      } catch {
        return null;
      }
    }
    case "delete_person": {
      try {
        // El backend autoriza con el vinculo del canal (solo el dueno puede borrar).
        await backend.deleteByChannel(effect.personId, channel);
        return { type: "delete_person", ok: true };
      } catch {
        // 403 (no es el dueno) y cualquier otro fallo se modelan IGUAL como ok:false:
        // la maquina muestra DELETE_FAILED sin revelar si el registro existe ni de
        // quien es (guardrail #1: no confirmar pertenencia a un tercero).
        return { type: "delete_person", ok: false };
      }
    }
    case "mark_found": {
      try {
        // El backend autoriza con el vinculo del canal (solo el dueno puede marcar).
        await backend.markFoundByChannel(effect.personId, channel);
        return { type: "mark_found", ok: true };
      } catch {
        // 403 (no es el dueno) y cualquier otro fallo se modelan IGUAL como ok:false:
        // la maquina muestra MARK_FOUND_FAILED sin revelar si el registro existe ni
        // de quien es (guardrail #1: no confirmar pertenencia a un tercero).
        return { type: "mark_found", ok: false };
      }
    }
    case "mark_found_pet": {
      try {
        // El backend autoriza con el vinculo del canal (solo el dueno puede marcar).
        // Espeja mark_found para mascotas (Slice 1).
        await backend.markPetFoundByChannel(effect.petId, channel);
        return { type: "mark_found_pet", ok: true };
      } catch {
        // 403 (no es el dueno) y cualquier otro fallo se modelan IGUAL como ok:false:
        // la maquina muestra MARK_FOUND_PET_FAILED sin revelar si el registro existe
        // ni de quien es (guardrail #1).
        return { type: "mark_found_pet", ok: false };
      }
    }
    case "request_reunion": {
      try {
        // El BUSCADOR inicia el reencuentro con la persona elegida. El backend pide el
        // consentimiento de la otra parte; NO se comparte contacto. Pasamos el canal
        // para que el backend correlacione al buscador por su propiedad del canal.
        const status = await backend.requestReunion(effect.personId, channel);
        return { type: "request_reunion", status };
      } catch {
        // Cualquier fallo se modela como 'failed': mensaje generico, sin revelar si el
        // registro existe ni de quien es (guardrail #1).
        return { type: "request_reunion", status: "failed" };
      }
    }
    case "report_rescatado": {
      try {
        // El BUSCADOR reporta haber encontrado a una persona YA REGISTRADA (Fase D,
        // rama "lo encontré"). Reusa el mismo POST /rescatado. El backend resuelve al
        // DUENO desde la persona y AUTO-CONECTA por consentimiento bilateral + relay
        // (Model B), sin telefono, cuando el caso es seguro (outcome 'queued'); un caso
        // gateado va a human_review, self_registered o owner_unreachable. Sin dato de
        // contacto (guardrail #1).
        const status = await backend.reportRescatado(effect.personId, channel);
        return { type: "report_rescatado", status };
      } catch {
        // Cualquier fallo se modela como 'failed': mensaje generico, sin revelar si el
        // registro existe ni de quien es (guardrail #1).
        return { type: "report_rescatado", status: "failed" };
      }
    }
    case "connect_found_pet": {
      try {
        // El FINDER conecta con el DUENO de la mascota encontrada (Slice 2). El backend
        // abre la sesion, pre-acepta al finder y notifica al dueno con un codigo; NO se
        // comparte contacto. Pasamos el canal para correlacionar al finder por su canal.
        const status = await backend.connectFoundPet(effect.petId, channel);
        return { type: "connect_found_pet", status };
      } catch {
        // El cliente ya traduce los fallos a 'failed'; este catch es defensa extra:
        // cualquier fallo se modela como 'failed' (mensaje generico, guardrail #1).
        return { type: "connect_found_pet", status: "failed" };
      }
    }
  }
}

export type { ConversationState };
