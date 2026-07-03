// FIX 3 (judgment-day, ALTO): antes, CUALQUIER texto no vacio (un saludo, "1",
// "gracias") disparaba `ai_extract` — una llamada real a Claude. El stack es
// 100% GRATUITO (CLAUDE.md): no tiene sentido gastar cuota de IA en texto que
// evidentemente no describe a nadie.
//
// `isTrivialInput` es una funcion PURA (sin red, sin estado) que decide si un
// texto vale la pena mandarlo a la IA. Se usa en DOS lugares (fuera de este
// archivo): el paso `collecting` del flujo unificado (core) y el cold-start del
// adaptador de Telegram — en ambos, texto trivial sigue el camino CLASICO
// (busqueda por keywords / menu), nunca invoca la IA.
//
// CONSERVADOR A PROPOSITO: ante la duda, se prefiere llamar a la IA de mas
// (nunca de menos) — un falso "no trivial" solo cuesta una llamada; un falso
// "trivial" podria degradar una busqueda real al camino clasico sin IA.

import { BUTTON } from "./conversation/messages.js";
import { MENU_ENTRIES } from "./menu.js";

/** Umbral de longitud para un TOKEN unico "muy corto" (ej. "ok", "ya", "s"). */
const SHORT_TOKEN_MAX_LENGTH = 3;
/** Umbral de longitud para una secuencia de SOLO digitos (ej. "1", "23", numero de lista). */
const SHORT_DIGITS_MAX_LENGTH = 4;

/**
 * Saludos y muletillas comunes (normalizados: minusculas, sin acentos). Frases
 * completas ademas de palabras sueltas, porque la gente suele escribir "buenos
 * dias" o "muchas gracias" en vez de una sola palabra.
 */
const GREETING_PHRASES: ReadonlySet<string> = new Set([
  "hola",
  "holaa",
  "buenas",
  "buenas!",
  "buen dia",
  "buenos dias",
  "buenas tardes",
  "buenas noches",
  "hey",
  "hi",
  "hello",
  "gracias",
  "muchas gracias",
  "muchisimas gracias",
  "ok",
  "okay",
  "vale",
  "dale",
  "si",
  "no",
  "listo",
  "ya",
  "chao",
  "chau",
  "adios",
  "saludos",
]);

/** Quita acentos, pasa a minusculas y recorta espacios/puntuacion final. */
function normalizeTrivialText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[!?.,;:]+$/g, "")
    .trim();
}

/** Etiquetas de los botones del menu (clasico + inline M-1), normalizadas para comparar. */
const MENU_LABELS: ReadonlySet<string> = new Set([
  ...Object.values(BUTTON).map((label) => normalizeTrivialText(label)),
  ...MENU_ENTRIES.map((entry) => normalizeTrivialText(entry.label)),
]);

/** true si `normalized` es una unica secuencia de digitos corta (edad, numero de lista...). */
function isShortDigitsOnly(normalized: string): boolean {
  return /^\d{1,4}$/.test(normalized) && normalized.length <= SHORT_DIGITS_MAX_LENGTH;
}

/** true si `normalized` es UN SOLO token (sin espacios) y muy corto. */
function isSingleShortToken(normalized: string): boolean {
  return (
    normalized.length > 0 &&
    normalized.length <= SHORT_TOKEN_MAX_LENGTH &&
    !normalized.includes(" ")
  );
}

/**
 * Decide si `text` es TRIVIAL: no vale la pena invocar la IA porque,
 * evidentemente, no describe a una persona ni a una mascota. Es trivial si:
 *   - queda vacio tras normalizar,
 *   - es una secuencia corta de solo digitos (edad, opcion de lista...),
 *   - es un unico token muy corto,
 *   - es un saludo/muletilla comun (hola, gracias, ok, si, no...), o
 *   - coincide exactamente con la etiqueta de un boton del menu.
 *
 * PURA: no toca red ni estado. Usarla ANTES de emitir el efecto `ai_extract`.
 */
export function isTrivialInput(text: string): boolean {
  const normalized = normalizeTrivialText(text);
  if (normalized.length === 0) return true;
  if (isShortDigitsOnly(normalized)) return true;
  if (isSingleShortToken(normalized)) return true;
  if (GREETING_PHRASES.has(normalized)) return true;
  if (MENU_LABELS.has(normalized)) return true;
  return false;
}
