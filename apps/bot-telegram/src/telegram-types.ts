import { z } from "zod";

// Formas MINIMAS del API de Telegram que el adaptador necesita y SANEA.
//
// No modelamos el update entero de Telegram: solo lo que consumimos (mensajes de
// texto de un chat). Validar con zod la entrada externa es guardrail #6: nada que
// venga de la red se usa sin pasar por aqui. Lo que no encaje se ignora con
// seguridad (el bot no rompe ante updates raros: ediciones, fotos, callbacks...).

/** Chat de Telegram: solo nos interesa su id numerico. */
const telegramChatSchema = z.object({
  id: z.number(),
});

/** Mensaje de Telegram: chat + texto opcional (otros campos se ignoran). */
const telegramMessageSchema = z.object({
  chat: telegramChatSchema,
  text: z.string().optional(),
  // Texto al pie de una foto/video: Telegram NO lo pone en `text`, sino en `caption`.
  // Lo leemos para no perder lo que la persona escribe al mandar una foto (caso muy
  // comun: foto del familiar + descripcion). El archivo de la foto aun no se procesa.
  caption: z.string().optional(),
});

/** Emisor de un callback_query: nos interesa su id (fallback de chatId para el rescate). */
const telegramCallbackFromSchema = z.object({
  // FIX 4 (judgment-day, defensivo): Telegram SIEMPRE manda `from.id`, pero si algun
  // caso raro no lo trajera, preferimos tolerarlo (id => undefined) antes que invalidar
  // el update ENTERO y perder tambien el ACK/RESCUE (ver telegramCallbackQuerySchema).
  id: z.number().optional(),
});

/**
 * callback_query de Telegram: llega cuando el usuario TOCA un boton INLINE (menu M-1).
 * Solo modelamos lo que consumimos y SANEAMOS (guardrail #6):
 *   - `id`      : el callback_query_id que necesita el answerCallbackQuery real.
 *   - `data`    : el callback_data del boton (p. ej. "menu:help"). Opcional/limitado.
 *   - `message` : el mensaje al que pertenece el boton (de ahi sale el chat.id).
 *   - `from`    : el usuario; su `id` sirve de fallback del chatId para el rescate.
 *
 * FIX 4 (judgment-day, defensivo): TODOS los campos son opcionales, incluido `id`.
 * Telegram los garantiza en la practica, pero antes de este fix, si alguno faltara, zod
 * invalidaba el update COMPLETO (ni ACK ni RESCUE se intentaban: silencio absoluto). Con
 * el saneo tolerante, un callback_query con forma incompleta sigue siendo un
 * callback_query valido para el resto del pipeline: se intenta el ACK si `id` vino, y
 * SIEMPRE se puede derivar un chatId (message.chat.id o from.id) para el rescate.
 */
const telegramCallbackQuerySchema = z.object({
  id: z.string().optional(),
  data: z.string().optional(),
  from: telegramCallbackFromSchema.optional(),
  message: z
    .object({
      chat: telegramChatSchema,
    })
    .optional(),
});

export type TelegramCallbackQuery = z.infer<typeof telegramCallbackQuerySchema>;

/**
 * Update de Telegram (long polling / getUpdates o webhook). Extraemos `update_id`
 * (para el offset / la dedup), `message` (texto) y `callback_query` (botones inline
 * del menu M-1). Cualquier otro tipo de update se ignora con seguridad.
 */
export const telegramUpdateSchema = z.object({
  update_id: z.number(),
  message: telegramMessageSchema.optional(),
  callback_query: telegramCallbackQuerySchema.optional(),
});

export type TelegramUpdate = z.infer<typeof telegramUpdateSchema>;

/** Respuesta de getUpdates: un sobre con la lista de updates. */
export const getUpdatesResponseSchema = z.object({
  ok: z.boolean(),
  result: z.array(telegramUpdateSchema),
});
