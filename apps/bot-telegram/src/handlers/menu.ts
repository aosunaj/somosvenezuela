// Handler del menu inline del bot Telegram (Slice M, spec-delta nucleo-ux).
//
// Procesa callback_query de Telegram cuando el usuario toca un boton del menu
// inline M-1 (8 entradas). Despacha al flujo correcto usando la maquina de
// conversacion existente o iniciando el flujo unificado U-1.
//
// Retorna true si manejos el callback_query; false si no le corresponde al menu.
// El llamador (handle-update.ts) debe comprobar el resultado y seguir con el
// flujo normal si es false.

import type { ConversationState } from "core";
import {
  resolveMenuCallbackData,
  MENU_ENTRY_IDS,
  type MenuEntryId,
} from "core/menu";
import { initialUnifiedEntryState, type UnifiedEntryState } from "core/unified-entry";
import type { TelegramTransport } from "../ports.js";
import { telegramUpdateSchema, type TelegramCallbackQuery } from "../telegram-types.js";

/** Prefijo de callbackData para entradas del menu inline. */
export const MENU_CALLBACK_PREFIX = "menu:" as const;

/**
 * Aviso "proximamente" para "Mascota rescatada" (Fase D). Aun no existe paridad de
 * mascota (repos/rutas/esquemas: ver PetRepo, sin markFound/listByContact). Bug
 * corregido: antes este boton compartia el case con PERSON_RESCUED y despachaba
 * /rescatado, marcando por error a una PERSONA cuando se tocaba "Mascota rescatada".
 * Ahora responde este aviso y NUNCA toca datos de persona alguna.
 */
const PET_RESCUED_SOON =
  "Muy pronto vas a poder marcar aqui a una mascota como encontrada. " +
  "Por ahora, si necesitas avisarnos, escribe /ayuda.";

/** Tipo de estado que el handler puede persistir en el session store. */
type PersistableState = ConversationState | UnifiedEntryState;

/** Dependencias inyectables del handler del menu. */
export interface MenuCallbackDeps {
  /** Transporte de Telegram (incluye answerCallbackQuery real, parte del puerto). */
  readonly transport: TelegramTransport;
  /** Store de sesion del bot. */
  readonly sessions: {
    get(chatId: number): PersistableState | undefined;
    set(chatId: number, state: PersistableState): void;
  };
  /**
   * Ejecuta un comando de la maquina (/puntos, /borrar, /ayuda...) por el MISMO pipeline
   * que el texto: step -> envia replies -> ejecuta el efecto -> re-inyecta el resultado ->
   * envia la respuesta final -> persiste el estado. Inyectado por el orquestador para que
   * el handler del menu no acople al backend ni duplique la ejecucion de efectos.
   */
  readonly runMachineCommand: (chatId: number, command: string) => Promise<void>;
  /**
   * FIX 1 (judgment-day): true si el llamador (handle-update.ts) YA mando el ACK de este
   * callback_query, ANTES de tomar el ChatLock (para que el spinner no espere una tarea
   * lenta en curso del mismo chat). Por defecto false/undefined: el handler ACKea aqui
   * mismo, como antes (comportamiento previo para quien lo llama de forma aislada, p. ej.
   * los tests unitarios de este handler).
   */
  readonly skipAck?: boolean;
}

/**
 * Analiza un update de Telegram buscando un callback_query, saneado con zod
 * (guardrail #6). Devuelve null si el update no trae un callback_query.
 */
function parseCallbackQuery(rawUpdate: unknown): TelegramCallbackQuery | null {
  const parsed = telegramUpdateSchema.safeParse(rawUpdate);
  if (!parsed.success) return null;
  return parsed.data.callback_query ?? null;
}

/**
 * Procesa un update de Telegram buscando un callback_query del menu inline M-1.
 *
 * GARANTIA (invariante "nunca colgado"): TODO callback_query recibe answerCallbackQuery
 * (aunque sea desconocido), para que el icono de carga del boton nunca gire para siempre.
 *
 * Retorna true si el callback era una entrada conocida del menu y fue despachada.
 * Retorna false si no era un callback_query, o si era uno desconocido (ya acusado): en
 * ese caso el llamador sigue, y la red de seguridad de processUpdate envia RESCUE.
 */
export async function handleMenuCallbackQuery(
  rawUpdate: unknown,
  deps: MenuCallbackDeps,
): Promise<boolean> {
  const cq = parseCallbackQuery(rawUpdate);
  if (cq === null) return false;

  // ACUSE SIEMPRE, antes de cualquier otra decision: apaga el spinner del boton aunque
  // el callback sea de una entrada desconocida o de otra funcion futura. Best-effort.
  //
  // FIX 1: si `handle-update.ts` ya mando este ACK ANTES del ChatLock (`skipAck`), no lo
  // repetimos (evita un doble answerCallbackQuery sin motivo). Si no vino con `skipAck`
  // (p. ej. quien llama a este handler de forma aislada), se comporta como antes.
  //
  // FIX 4 (defensivo): `cq.id` puede faltar si el saneo tolera una forma inesperada del
  // callback_query (ver telegram-types.ts). Sin `id` no hay como acusar (Telegram lo
  // exige), asi que solo lo intentamos si vino.
  if (deps.skipAck !== true && cq.id !== undefined) {
    try {
      await deps.transport.answerCallbackQuery(cq.id);
    } catch {
      // No fatal: si Telegram no recibe el ACK, el icono de carga desaparece solo.
    }
  }

  const data = cq.data;
  if (data === undefined || !data.startsWith(MENU_CALLBACK_PREFIX)) return false;

  const entryId = resolveMenuCallbackData(data);
  if (entryId === null) return false;

  // chatId desde el mensaje del boton o, como fallback, desde el emisor del callback.
  const chatId = cq.message?.chat.id ?? cq.from?.id;
  if (chatId === undefined) return false;

  // Despacha al flujo correspondiente.
  await dispatchMenuEntry(chatId, entryId, deps);
  return true;
}

/**
 * Despacha la entrada del menu seleccionada al flujo correcto:
 *  - Persona / Mascota: inician el flujo unificado U-1 (el estado lo maneja luego el
 *    handler de unified-entry con el siguiente texto).
 *  - El resto: delegan en `runMachineCommand`, que ejecuta el comando de la maquina por
 *    el MISMO pipeline que el texto (incluida la ejecucion del efecto y su persistencia).
 *    Asi los botones de puntos/necesidades/borrar/rescatado —que emiten un efecto y antes
 *    respondian CERO mensajes— ahora si arrancan su flujo y responden.
 */
async function dispatchMenuEntry(
  chatId: number,
  entryId: MenuEntryId,
  deps: MenuCallbackDeps,
): Promise<void> {
  switch (entryId) {
    case MENU_ENTRY_IDS.SEARCH_REGISTER_PERSON:
      // Inicia el flujo unificado U-1 para personas.
      deps.sessions.set(chatId, initialUnifiedEntryState("person"));
      await deps.transport.sendMessage(
        chatId,
        "Cuentanos sobre la persona que buscas: nombre, apellidos, edad, zona o senas. " +
          "Con cualquier dato que conozcas podemos buscar.",
      );
      return;

    case MENU_ENTRY_IDS.SEARCH_REGISTER_PET:
      // Inicia el flujo unificado U-1 para mascotas.
      deps.sessions.set(chatId, initialUnifiedEntryState("pet"));
      await deps.transport.sendMessage(
        chatId,
        "Cuentanos sobre la mascota que buscas: nombre, tipo (perro/gato...), raza, zona o senas. " +
          "Con cualquier dato que conozcas podemos buscar.",
      );
      return;

    case MENU_ENTRY_IDS.PERSON_RESCUED:
      // Rescatado: usa el flujo mark_found (pregunta primero -> lista mis registros
      // -> elegir -> confirmar), por el MISMO pipeline que el texto.
      await deps.runMachineCommand(chatId, "/rescatado");
      return;

    case MENU_ENTRY_IDS.PET_RESCUED:
      // Aun no hay paridad de mascota: avisamos "proximamente" SIN tocar la maquina
      // de persona (bug corregido, ver PET_RESCUED_SOON arriba).
      await deps.transport.sendMessage(chatId, PET_RESCUED_SOON);
      return;

    case MENU_ENTRY_IDS.MEETING_POINTS:
      // Puntos de encuentro: emite list_zones y muestra las zonas.
      await deps.runMachineCommand(chatId, "/puntos");
      return;

    case MENU_ENTRY_IDS.NEEDS:
      // Necesidades: emite list_needs y muestra las necesidades por zona.
      await deps.runMachineCommand(chatId, "/necesidades");
      return;

    case MENU_ENTRY_IDS.DELETE_RECORD:
      // Borrar mi registro: lista mis registros (por canal) para elegir cual borrar.
      await deps.runMachineCommand(chatId, "/borrar");
      return;

    case MENU_ENTRY_IDS.HELP:
      // Ayuda: muestra el mensaje de ayuda y reofrece el menu.
      await deps.runMachineCommand(chatId, "/ayuda");
      return;
  }
}
