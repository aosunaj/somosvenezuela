import { fetchWithTimeout, resolveTimeoutMs } from "./fetch-with-timeout.js";
import type { InlineButton } from "core/menu";
import type { TelegramTransport } from "./ports.js";

// Implementacion real del transporte: habla con el Bot API de Telegram via fetch.
//
// El token NUNCA se loggea ni se expone: se usa solo para construir la URL del
// endpoint y se mantiene privado en la instancia. Los errores de red se propagan
// como excepcion para que el llamador decida (long polling reintenta; en webhook la
// red de seguridad de handle-update envia RESCUE). Nunca dejamos al usuario colgado.
//
// TODA peticion lleva timeout (fetchWithTimeout): si la API de Telegram se cuelga, la
// llamada corta a tiempo en vez de bloquear ~5 min (undici default) al procesar el update.

const TELEGRAM_API_BASE = "https://api.telegram.org";

/** Teclado de respuesta (etiquetas de texto) de la maquina -> reply_markup de Telegram. */
interface ReplyKeyboardMarkup {
  readonly keyboard: readonly { readonly text: string }[][];
  readonly resize_keyboard: true;
  readonly one_time_keyboard: true;
}

/** Boton inline en el formato exacto del Bot API (text + callback_data). */
interface InlineKeyboardButton {
  readonly text: string;
  readonly callback_data: string;
}

/** Teclado inline (botones con callback_data) -> reply_markup de Telegram. */
interface InlineKeyboardMarkup {
  readonly inline_keyboard: readonly (readonly InlineKeyboardButton[])[];
}

export class HttpTelegramTransport implements TelegramTransport {
  // Base con token (/bot<token>); NUNCA se imprime. Los endpoints se derivan de aqui.
  readonly #baseUrl: string;
  readonly #timeoutMs: number;

  constructor(token: string, timeoutMs?: number) {
    this.#baseUrl = `${TELEGRAM_API_BASE}/bot${token}`;
    // Timeout de red para las llamadas a la API de Telegram. Por defecto del entorno.
    this.#timeoutMs = timeoutMs ?? resolveTimeoutMs();
  }

  async sendMessage(
    chatId: number,
    text: string,
    buttons?: readonly (readonly string[])[],
  ): Promise<void> {
    const body: Record<string, unknown> = { chat_id: chatId, text };
    if (buttons !== undefined && buttons.length > 0) {
      body["reply_markup"] = this.#toReplyMarkup(buttons);
    }
    await this.#post("sendMessage", body);
  }

  async sendInlineKeyboard(
    chatId: number,
    text: string,
    rows: readonly (readonly InlineButton[])[],
  ): Promise<void> {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text,
      reply_markup: this.#toInlineMarkup(rows),
    };
    await this.#post("sendMessage", body);
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text !== undefined) body["text"] = text;
    await this.#post("answerCallbackQuery", body);
  }

  /** POST comun a un metodo del Bot API; propaga el fallo SIN filtrar el token. */
  async #post(method: string, body: Record<string, unknown>): Promise<void> {
    const res = await fetchWithTimeout(
      `${this.#baseUrl}/${method}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      this.#timeoutMs,
    );
    if (!res.ok) {
      // No incluimos el cuerpo de la respuesta (podria llevar la URL con token).
      throw new Error(`Telegram ${method} fallo con estado ${res.status}`);
    }
  }

  /** Convierte la matriz de etiquetas en un teclado de respuesta de Telegram. */
  #toReplyMarkup(buttons: readonly (readonly string[])[]): ReplyKeyboardMarkup {
    return {
      keyboard: buttons.map((row) => row.map((label) => ({ text: label }))),
      resize_keyboard: true,
      one_time_keyboard: true,
    };
  }

  /** Convierte las filas de InlineButton (core) al inline_keyboard del Bot API. */
  #toInlineMarkup(rows: readonly (readonly InlineButton[])[]): InlineKeyboardMarkup {
    return {
      inline_keyboard: rows.map((row) =>
        row.map((b) => ({ text: b.text, callback_data: b.callbackData })),
      ),
    };
  }
}
