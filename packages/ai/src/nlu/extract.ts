// extractIntent: the safe NLU entry point. PURE (deps injected) and it NEVER
// throws and NEVER hangs.
//
// GOLDEN RULE: on ANY failure/timeout/invalid output it returns a failure
// ExtractionOutcome so the bot degrades to the classic guided flow. It captures
// every throw (try/catch), enforces a short timeout, validates the model output
// with the strict schema, and applies a confidence gate.
//
// PRIVACY: it does not log the user text nor the model body (guardrail #1); the
// caller may log the returned `{ ok, reason }` enum only.

import { buildExtractionPrompt } from "./prompt.js";
import {
  NluUnavailableError,
  type ClaudeNluClient,
  type NluPrompt,
} from "./client.js";
import { extractionSchema, type ExtractionOutcome } from "./schema.js";

/** Short default request budget in ms (env `AI_TIMEOUT_MS` on the real client). */
const DEFAULT_TIMEOUT_MS = 2500;
/** Default confidence gate: below this the suggestion is not trusted. */
const DEFAULT_CONFIDENCE_MIN = 0.6;

/** What to extract from: the raw user message (may still contain phones). */
export interface ExtractIntentRequest {
  readonly text: string;
}

/**
 * Injected dependencies. `client` may be null/undefined — treated as
 * `unavailable` (safe degradation). `timeoutMs`/`confidenceMin` have sensible
 * defaults.
 */
export interface ExtractIntentDeps {
  readonly client: ClaudeNluClient | null | undefined;
  readonly timeoutMs?: number;
  readonly confidenceMin?: number;
}

/** Internal marker: the request budget elapsed before the model answered. */
class NluTimeoutError extends Error {}

/**
 * Races `promise` against a timer. If the timer wins it aborts (via `onTimeout`)
 * and rejects with `NluTimeoutError`; otherwise it forwards the settled value.
 */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new NluTimeoutError());
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Extracts intent + entities from `req.text`. Guaranteed to resolve to an
 * ExtractionOutcome — it never throws and never hangs.
 *
 * Pipeline: build prompt (phones redacted) -> call client with a short timeout
 * -> JSON.parse -> strict schema safeParse -> confidence gate. Any misstep maps
 * to a failure reason (`unavailable` | `timeout` | `invalid` | `low_confidence`
 * | `error`).
 */
export async function extractIntent(
  req: ExtractIntentRequest,
  deps: ExtractIntentDeps,
): Promise<ExtractionOutcome> {
  const client = deps.client;
  // No provider at all: degrade safely.
  if (client === null || client === undefined) {
    return { ok: false, reason: "unavailable" };
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const confidenceMin = deps.confidenceMin ?? DEFAULT_CONFIDENCE_MIN;
  const prompt: NluPrompt = buildExtractionPrompt(req.text);
  const controller = new AbortController();

  let raw: string;
  try {
    raw = await withTimeout(
      client.complete(prompt, controller.signal),
      timeoutMs,
      () => controller.abort(),
    );
  } catch (err) {
    // Translate every failure mode to a safe outcome — never propagate.
    if (err instanceof NluUnavailableError) return { ok: false, reason: "unavailable" };
    if (err instanceof NluTimeoutError) return { ok: false, reason: "timeout" };
    return { ok: false, reason: "error" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Non-JSON output: fall back.
    return { ok: false, reason: "invalid" };
  }

  const result = extractionSchema.safeParse(parsed);
  if (!result.success) {
    // Schema violation (extra field, bad edad, ...): fall back.
    return { ok: false, reason: "invalid" };
  }

  const extraction = result.data;
  if (extraction.confianza < confidenceMin) {
    return { ok: false, reason: "low_confidence" };
  }

  return { ok: true, extraction };
}
