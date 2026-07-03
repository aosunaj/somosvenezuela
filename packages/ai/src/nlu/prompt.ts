// Builds the extractor prompt. PURE and testable (no SDK, no network).
//
// GUARDRAIL #1: phone numbers are REDACTED from the user text BEFORE it is put
// into the prompt, so a contact number never travels to Claude. We reuse the
// shared phone pattern from `core` (single source of truth) rather than
// re-inventing a regex here.

// `PHONE_REGEX` is the same conservative pattern used by the relay intercept and
// guardrails:scan. It has no global flag; we build a global copy for `.replace`.
import { PHONE_REGEX } from "core/utils/scanRelayContent";
import type { NluPrompt } from "./client.js";

// Global variant of the shared pattern so `String.replace` redacts EVERY phone,
// not just the first. Reuses `PHONE_REGEX.source` — no divergent regex.
const PHONE_REDACTION = new RegExp(PHONE_REGEX.source, "g");

/** Placeholder left in place of any redacted phone number. */
const REDACTION_PLACEHOLDER = "[teléfono omitido]";

/**
 * Replaces every phone-like sequence in `text` with a neutral marker. Reuses the
 * core detection pattern; conservative by design (guardrail #1: block, never
 * leak). Text without phones is returned unchanged.
 */
export function redactPhones(text: string): string {
  return text.replace(PHONE_REDACTION, REDACTION_PLACEHOLDER);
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
