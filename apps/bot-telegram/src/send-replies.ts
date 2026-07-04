import type { Reply } from "core";
import { menuInlineButtons } from "core/menu";
import type { TelegramTransport } from "./ports.js";

// Envio de las `replies` de la maquina hacia Telegram, con UNA sola regla de emision
// del menu principal (Fase B):
//
//   - Una reply marcada con `mainMenu` ES el menu principal M-1: se emite como teclado
//     INLINE unificado (`menuInlineButtons()`), con el propio texto de la reply. Asi
//     TODO punto que vuelve al menu (fin de flujo, /start, /cancelar, texto libre en
//     idle...) muestra el MISMO menu inline, en vez del reply keyboard viejo con
//     "Registrar"/"Buscar" separados.
//   - El resto de replies (pasos de los flujos: registrar/buscar/confirmar...) se envian
//     igual que antes, como mensaje con su reply keyboard de texto (`Reply.buttons`).
//
// El marcador es ADITIVO: WhatsApp y cualquier adaptador que lo ignore siguen enviando
// `Reply.buttons` (el reply keyboard de `menuButtons()`), sin cambio de comportamiento.

/** Envia en orden todas las respuestas de un paso por el transporte de Telegram. */
export async function sendReplies(
  chatId: number,
  replies: readonly Reply[],
  transport: TelegramTransport,
): Promise<void> {
  for (const r of replies) {
    if (r.mainMenu === true) {
      await transport.sendInlineKeyboard(chatId, r.text, menuInlineButtons());
    } else {
      await transport.sendMessage(chatId, r.text, r.buttons);
    }
  }
}
