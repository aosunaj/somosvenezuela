// NLU extraction schema: what Claude must return for a free-text message.
//
// GUARDRAIL #1 (privacy): the extractor sends the MINIMUM to the model and
// returns a small, validated JSON. NO contact data (phones) is ever part of an
// entity — the prompt redacts phones before the text reaches Claude.
//
// GUARDRAIL #4/#5 ("the AI suggests, humans confirm"): this is a CLASSIFIER
// output with a confidence score. It never confirms anything; the caller (bot)
// decides how to use the suggestion and always keeps a classic fallback.
//
// Domain bounds are REUSED from `core` (age range) so we never diverge from the
// database constraints.

import { z } from "zod";
// `edadSchema` = z.number().int().min(0).max(129).nullable() — mirrors the SQL
// CHECK (edad is null or (edad >= 0 and edad < 130)). Reused verbatim so the
// NLU age bound is a single source of truth with the domain/DB.
import { edadSchema } from "core";

/** Intent detected in the message. Closed enum, mirrors the classic bot flows. */
export const intencionSchema = z.enum(["buscar", "registrar", "desconocida"]);
export type Intencion = z.infer<typeof intencionSchema>;

/** Domain the message is about. `desconocido` when the model cannot tell. */
export const dominioSchema = z.enum(["persona", "mascota", "desconocido"]);
export type Dominio = z.infer<typeof dominioSchema>;

/**
 * Entities extracted from the message. ALL fields are nullish: the model fills
 * only what it actually reads. `.strict()` rejects any invented field.
 *   - `edad` reuses the core age bound (int 0..129 or null).
 *   - `tipo`/`raza` are mostly for the `mascota` domain (species, breed).
 */
const entidadesSchema = z
  .object({
    nombre: z.string().nullish(),
    edad: edadSchema.optional(),
    zona: z.string().nullish(),
    descripcion: z.string().nullish(),
    tipo: z.string().nullish(),
    raza: z.string().nullish(),
  })
  .strict();

/**
 * Full extraction contract. `.strict()` (both here and on `entidades`) means a
 * response with an extra key FAILS validation — the extractor treats that as an
 * `invalid` outcome and falls back, rather than trusting a malformed answer.
 */
export const extractionSchema = z
  .object({
    intencion: intencionSchema,
    dominio: dominioSchema,
    entidades: entidadesSchema,
    confianza: z.number().min(0).max(1),
  })
  .strict();

export type Extraction = z.infer<typeof extractionSchema>;

/**
 * Why an extraction did not succeed. Enumerated so callers can log/telemeter a
 * cheap enum (never the user's text nor the model body — guardrail #1).
 *   - `unavailable`   : no client / no API key (safe degradation).
 *   - `timeout`       : the model did not answer within the short budget.
 *   - `invalid`       : non-JSON or schema violation (extra field, bad edad...).
 *   - `low_confidence`: valid but below the confidence gate.
 *   - `error`         : any unexpected throw from the client/SDK.
 */
export type ExtractionFailureReason =
  | "unavailable"
  | "timeout"
  | "invalid"
  | "low_confidence"
  | "error";

/**
 * Result of an extraction attempt. On failure the caller (bot) falls back to
 * the classic guided flow — extraction is a suggestion, never a requirement.
 */
export type ExtractionOutcome =
  | { readonly ok: true; readonly extraction: Extraction }
  | { readonly ok: false; readonly reason: ExtractionFailureReason };
