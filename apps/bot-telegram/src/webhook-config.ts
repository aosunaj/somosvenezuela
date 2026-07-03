// Construccion del cuerpo de setWebhook (aislada para poder testearla sin arrancar el bot).
//
// CLAVE (A4): drop_pending_updates:false. En hosting gratuito (Render) el servicio se
// duerme tras ~15 min sin trafico; el POST del webhook que lo despierta ES, muchas veces,
// el propio /start del usuario. Con drop_pending_updates:true ese /start se descartaba al
// re-registrar el webhook en el arranque y el usuario quedaba sin respuesta. En false, la
// cola pendiente se entrega (la idempotencia por update_id, A3, evita el doble proceso).

/**
 * Arma el cuerpo de la llamada a `setWebhook`. `allowed_updates` incluye ahora
 * "callback_query": sin el, Telegram NUNCA entrega los toques de los botones INLINE
 * del menu M-1 por webhook, y el handler del menu queda inalcanzable. `secret_token`
 * solo se incluye si hay secreto.
 */
export function buildSetWebhookBody(
  url: string,
  secret?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    url,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: false,
  };
  if (secret !== undefined) body["secret_token"] = secret;
  return body;
}
