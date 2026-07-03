// Handler del menu inline del bot Telegram (Slice M, spec-delta nucleo-ux).
//
// Procesa callback_query de Telegram cuando el usuario toca un boton del menu
// inline M-1 (8 entradas). Despacha al flujo correcto usando la maquina de
// conversacion existente o iniciando el flujo unificado U-1.
//
// Retorna true si manejos el callback_query; false si no le corresponde al menu.
// El llamador (handle-update.ts) debe comprobar el resultado y seguir con el
// flujo normal si es false.

import { step, initialState, type ConversationState } from "core";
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
  try {
    await deps.transport.answerCallbackQuery(cq.id);
  } catch {
    // No fatal: si Telegram no recibe el ACK, el icono de carga desaparece solo.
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
 * Despacha la entrada del menu seleccionada al flujo correcto.
 * Usa la maquina existente para las entradas que ya entiende, e inicia el
 * flujo unificado U-1 para las nuevas entradas del menu M-1.
 */
async function dispatchMenuEntry(
  chatId: number,
  entryId: MenuEntryId,
  deps: MenuCallbackDeps,
): Promise<void> {
  const current = (deps.sessions.get(chatId) as ConversationState | undefined) ?? initialState;

  switch (entryId) {
    case MENU_ENTRY_IDS.SEARCH_REGISTER_PERSON: {
      // Inicia el flujo unificado U-1 para personas.
      const unifiedState = initialUnifiedEntryState("person");
      deps.sessions.set(chatId, unifiedState as unknown as ConversationState);
      await deps.transport.sendMessage(
        chatId,
        "Cuentanos sobre la persona que buscas: nombre, apellidos, edad, zona o senas. " +
        "Con cualquier dato que conozcas podemos buscar.",
      );
      break;
    }

    case MENU_ENTRY_IDS.SEARCH_REGISTER_PET: {
      // Inicia el flujo unificado U-1 para mascotas.
      const unifiedState = initialUnifiedEntryState("pet");
      deps.sessions.set(chatId, unifiedState as unknown as ConversationState);
      await deps.transport.sendMessage(
        chatId,
        "Cuentanos sobre la mascota que buscas: nombre, tipo (perro/gato...), raza, zona o senas. " +
        "Con cualquier dato que conozcas podemos buscar.",
      );
      break;
    }

    case MENU_ENTRY_IDS.PERSON_RESCUED: {
      // Rescatada persona: usa el flujo mark_found existente de la maquina.
      const result = step(current, { kind: "command", command: "/rescatado" });
      await sendReplies(chatId, result.replies, deps.transport);
      deps.sessions.set(chatId, result.state);
      break;
    }

    case MENU_ENTRY_IDS.PET_RESCUED: {
      // Rescatada mascota: por ahora redirige al flujo mark_found (PR3+ lo diferenciara).
      const result = step(current, { kind: "command", command: "/rescatado" });
      await sendReplies(chatId, result.replies, deps.transport);
      deps.sessions.set(chatId, result.state);
      break;
    }

    case MENU_ENTRY_IDS.MEETING_POINTS: {
      // Puntos de encuentro: usa el flujo browse_zones existente.
      const result = step(current, { kind: "command", command: "/puntos" });
      await sendReplies(chatId, result.replies, deps.transport);
      deps.sessions.set(chatId, result.state);
      break;
    }

    case MENU_ENTRY_IDS.NEEDS: {
      // Necesidades: usa el flujo browse_needs existente.
      const result = step(current, { kind: "command", command: "/necesidades" });
      await sendReplies(chatId, result.replies, deps.transport);
      deps.sessions.set(chatId, result.state);
      break;
    }

    case MENU_ENTRY_IDS.DELETE_RECORD: {
      // Borrar mi registro: usa el flujo delete existente.
      const result = step(current, { kind: "command", command: "/borrar" });
      await sendReplies(chatId, result.replies, deps.transport);
      deps.sessions.set(chatId, result.state);
      break;
    }

    case MENU_ENTRY_IDS.HELP: {
      // Ayuda: usa el flujo help existente.
      const result = step(current, { kind: "command", command: "/ayuda" });
      await sendReplies(chatId, result.replies, deps.transport);
      deps.sessions.set(chatId, result.state);
      break;
    }
  }
}

/** Envia en orden todas las respuestas de un paso por el transporte. */
async function sendReplies(
  chatId: number,
  replies: readonly { text: string; buttons?: readonly (readonly string[])[] }[],
  transport: TelegramTransport,
): Promise<void> {
  for (const r of replies) {
    await transport.sendMessage(chatId, r.text, r.buttons);
  }
}
