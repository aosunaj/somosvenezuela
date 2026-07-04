// Builds the extractor prompt. PURE and testable (no SDK, no network).
//
// GUARDRAIL #1: phone numbers are REDACTED from the user text BEFORE it is put
// into the prompt, so a contact number never travels to Claude (a THIRD PARTY).
//
// FIX 2 (judgment-day, CRITICAL): this redaction has its OWN regex, deliberately
// NOT shared with `core`'s `PHONE_REGEX` (used by the relay intercept / guardrails
// scan), because that pattern has a DIFFERENT semantics (a narrower, Venezuela-
// specific shape) and misses common real-world formats — verified to leak
// straight through to Claude: "(0412) 123-4567", "0412-123-45-67" (4 groups),
// "0412 123 45 67", "mi wsp es 0412 123 45 67". Sending a message to Claude is
// sending it to a THIRD PARTY, so the rule here is: SOBRE-REDACTAR (over-redact).
// Any sequence that LOOKS like a plausible phone number — 7 or more digits in
// total, however they are grouped/separated — gets redacted. We deliberately do
// NOT redact ages or other short numbers (2-4 digits): those carry no PII risk
// and the owner explicitly asked to leave them untouched.
import type { NluPrompt } from "./client.js";

/**
 * Broad candidate detector for phone-like spans. Matches one or more digit
 * groups of 1-4 digits (the granularity of every common phone-formatting
 * convention: area code, exchange, line), optionally prefixed with `+` or
 * wrapped in parentheses, joined by ANY run of non-letter characters — space,
 * dot, hyphen, comma, slash, middle-dot, en/em dash, or nothing at all (so a
 * fully-contiguous number like "04121234567" is also captured).
 *
 * FIX 3 (judgment-day pre-prod gate, CRITICAL): the separator class used to be
 * a FIXED set `[\s.\-]`. Any number grouped by a character outside it (comma,
 * slash, ·, –, —, …) split into sub-7-digit chunks and LEAKED verbatim to
 * Claude. Enumerating separators is a losing game, so the rule is now the real
 * one: a phone number is digits joined by anything that is NOT a letter
 * (`[^\d\p{L}]`, u-flag). A letter is what ENDS a phone span, so prose (ages,
 * "8 años") is untouched.
 *
 * OVER-INCLUSIVE ON PURPOSE: a bare age like "47" also matches this shape (it
 * is, after all, 1-4 digits) — but `redactPhones` below only redacts a match
 * when it clears `PHONE_MIN_DIGITS`, so short numbers are never touched.
 */
const PHONE_CANDIDATE_REGEX = /\+?\(?\d{1,4}\)?(?:[^\d\p{L}]*\(?\d{1,4}\)?)*/gu;

/**
 * Minimum total digit count (separators excluded) for a candidate span to be
 * treated as a plausible phone number and redacted. 7 digits covers every
 * Venezuelan format seen in practice (0412-XXXXXXX and friends, +58 xxx xxx
 * xxxx) while explicitly excluding ages and other short numbers (2-4 digits),
 * which must NOT be redacted (over-redacting those would gut the extraction).
 *
 * KNOWN TRADE-OFF (accepted, mirrors `scanRelayContent`'s own conservative
 * design): a long non-phone digit sequence (e.g. a written-out date) could
 * also clear this threshold and get redacted. False positives here are a
 * privacy-safe outcome; a missed phone number reaching a third party (Claude)
 * is not — guardrail #1 always resolves ties toward blocking, never leaking.
 */
const PHONE_MIN_DIGITS = 7;

/** Placeholder left in place of any redacted phone number. */
const REDACTION_PLACEHOLDER = "[teléfono omitido]";

/** Counts only the digit characters in `text` (separators do not count). */
function countDigits(text: string): number {
  return (text.match(/\d/g) ?? []).length;
}

/**
 * Replaces every phone-like sequence in `text` with a neutral marker.
 * Conservative by design (guardrail #1: over-redact rather than leak a
 * contact number to Claude, a third party). Text without a plausible phone
 * number (or containing only short numbers, like ages) is returned unchanged.
 */
export function redactPhones(text: string): string {
  return text.replace(PHONE_CANDIDATE_REGEX, (match) =>
    countDigits(match) >= PHONE_MIN_DIGITS ? REDACTION_PLACEHOLDER : match,
  );
}

// System instruction: pins the JSON contract and the closed enums. Kept in
// neutral Spanish because the messages it classifies are Spanish. It never asks
// for contact data (guardrail #1) and asks the model to lower confidence when
// unsure (guardrail #4/#5: the AI suggests, it does not assert).
const SYSTEM_PROMPT = [
  "Sos un clasificador de mensajes de una plataforma de emergencia que busca",
  "personas y mascotas desaparecidas. Dado el mensaje de una persona, devolvés",
  "SOLO un objeto JSON válido con esta forma exacta (sin texto adicional):",
  "",
  "{",
  '  "intencion": "buscar" | "registrar" | "desconocida",',
  '  "dominio": "persona" | "mascota" | "desconocido",',
  '  "entidades": {',
  '    "nombre": string | null,',
  '    "edad": entero 0..129 | null,',
  '    "zona": string | null,',
  '    "descripcion": string | null,',
  '    "tipo": string | null,',
  '    "raza": string | null',
  "  },",
  '  "confianza": número entre 0 y 1',
  "}",
  "",
  "Reglas:",
  '- "intencion": "buscar" si la persona busca a alguien; "registrar" si reporta',
  "  a un desaparecido propio; \"desconocida\" si no queda claro.",
  '- "dominio": "persona" o "mascota" según a quién se refiere; "desconocido" si',
  "  no se puede determinar.",
  "- Completá SOLO las entidades que el mensaje menciona; el resto va en null.",
  '- "tipo" y "raza" aplican sobre todo a mascotas (especie y raza).',
  "- NUNCA incluyas teléfonos ni datos de contacto en las entidades.",
  "- Si tenés dudas, bajá la confianza. No inventes datos.",
  "- Respondé únicamente con el JSON, sin explicaciones.",
].join("\n");

/**
 * Builds the `{ system, user }` prompt for the extractor. The user text is
 * redacted of phones first, so no contact number reaches the model.
 */
export function buildExtractionPrompt(text: string): NluPrompt {
  const safeText = redactPhones(text);
  return {
    system: SYSTEM_PROMPT,
    user: `Mensaje del usuario:\n${safeText}`,
  };
}
