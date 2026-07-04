// Port (interface) for the NLU model call — the seam the SDK plugs behind.
//
// This file has NO SDK and NO network. It defines:
//   - `ClaudeNluClient`: a mockable port whose `complete` returns the RAW model
//     text/JSON (unvalidated). Validation lives in `extract.ts`.
//   - `NullClaudeNluClient`: the "unavailable" provider used for safe
//     degradation and tests. It rejects with a typed error so `extract.ts` can
//     distinguish "no provider" (`unavailable`) from an unexpected `error`.
//
// Mirrors the pattern of `AiScorer`/`NullAiScorer` in the matcher: the AI is
// OPTIONAL and injected behind an interface; without it, callers degrade safely.

/**
 * Prompt handed to the model: a system instruction plus the user text that has
 * ALREADY been redacted of phone numbers (guardrail #1). Built by `prompt.ts`.
 */
export interface NluPrompt {
  /** System instruction that pins the JSON output contract. */
  readonly system: string;
  /** User message, phones already redacted. */
  readonly user: string;
}

/**
 * The NLU port. `complete` returns the model's RAW text (expected to be JSON) —
 * it does NOT validate. The `signal` lets the caller abort on timeout.
 *
 * A real provider (`createClaudeNluClient`) wraps the Anthropic SDK behind this
 * interface; tests inject a plain object. On any provider failure the caller
 * degrades — this port never promises success.
 */
export interface ClaudeNluClient {
  complete(prompt: NluPrompt, signal?: AbortSignal): Promise<string>;
}

/**
 * Marker error meaning "no NLU provider is available" (no API key / null
 * client). `extract.ts` maps this to the `unavailable` outcome, distinct from a
 * generic `error`, so the caller can tell degradation from a real fault.
 */
export class NluUnavailableError extends Error {
  constructor(message = "NLU client unavailable (safe degradation)") {
    super(message);
    this.name = "NluUnavailableError";
  }
}

/**
 * Null provider: never calls the network, always rejects as unavailable. Used
 * when there is no API key and in tests to document safe degradation — with it
 * (or with no client at all) the bot keeps working via the classic flow.
 */
export const NullClaudeNluClient: ClaudeNluClient = Object.freeze({
  complete(): Promise<string> {
    return Promise.reject(new NluUnavailableError());
  },
});
