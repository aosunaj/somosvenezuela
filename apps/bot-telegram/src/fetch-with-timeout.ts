import process from "node:process";

// Timeout para TODA llamada de red del bot (backend + Telegram API).
//
// PROBLEMA: undici (el fetch de Node) usa un timeout por defecto muy alto (~300s).
// En hosting gratuito (Render) el backend puede estar dormido y tardar decenas de
// segundos en despertar (cold start). Sin un timeout propio, una peticion colgada
// deja al usuario esperando hasta 5 minutos y su mensaje se descarta en silencio.
//
// SOLUCION: cada peticion lleva un AbortSignal con timeout. Al vencer, `fetch`
// rechaza con un error de aborto que se propaga como CUALQUIER otro error de red;
// el llamador (executeEffect / los handlers) ya lo traduce a ok:false / null y el
// usuario recibe el mensaje de "no se pudo, intenta de nuevo". Nunca queda colgado.

// FIX 3 (judgment-day): el cold start REAL del backend en el plan gratuito de Render
// tarda cerca de un minuto (ver render.yaml). Con 12s de timeout, la primera llamada
// tras dormir el servicio siempre fallaba antes de que el backend llegara a responder.
/** Timeout por defecto (ms) si `BACKEND_TIMEOUT_MS` no esta configurado. */
export const DEFAULT_BACKEND_TIMEOUT_MS = 30_000;

/**
 * Resuelve el timeout de red desde el entorno. Lee `BACKEND_TIMEOUT_MS`; si falta o
 * no es un entero positivo valido, cae al valor por defecto (nunca rompe el arranque).
 */
export function resolveTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env["BACKEND_TIMEOUT_MS"];
  if (raw === undefined) return DEFAULT_BACKEND_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_BACKEND_TIMEOUT_MS;
}

/**
 * `fetch` con timeout. Adjunta un `AbortSignal.timeout(timeoutMs)` a la peticion; al
 * vencer, la promesa se rechaza (TimeoutError) y el error viaja como cualquier fallo
 * de red. NO traga el error: el llamador es quien lo traduce a ok:false / null.
 */
export function fetchWithTimeout(
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  timeoutMs: number = resolveTimeoutMs(),
): Promise<Response> {
  return fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/** Margen (ms) sumado al long-poll para derivar su propio timeout de red. */
const LONG_POLL_TIMEOUT_MARGIN_MS = 10_000;

/**
 * Deriva el timeout de red para una llamada de LONG POLLING (p. ej. `getUpdates`) a
 * partir de sus segundos de espera del lado servidor (`longPollSeconds`). DEBE ser
 * mayor que el propio long-poll: si usaramos el timeout por defecto (pensado para
 * llamadas cortas), cortariamos el poll legitimo en CADA ciclo en vez de solo ante
 * un fallo real de red (conexion colgada sin respuesta de Telegram). Se calcula a
 * partir de la constante del long-poll (nunca un numero suelto) para que ambos
 * valores queden atados si cambia el timeout del lado servidor.
 */
export function resolveLongPollTimeoutMs(
  longPollSeconds: number,
  marginMs: number = LONG_POLL_TIMEOUT_MARGIN_MS,
): number {
  return longPollSeconds * 1000 + marginMs;
}
