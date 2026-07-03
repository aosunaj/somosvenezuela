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

/** Timeout por defecto (ms) si `BACKEND_TIMEOUT_MS` no esta configurado. */
export const DEFAULT_BACKEND_TIMEOUT_MS = 12_000;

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
