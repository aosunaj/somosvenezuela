// The ONLY file that imports the Anthropic SDK and touches the network.
//
// `createClaudeNluClient` wraps `@anthropic-ai/sdk` behind the `ClaudeNluClient`
// port. It uses a cheap/fast classifier model (Haiku 4.5) with STRUCTURED
// OUTPUTS (the model is forced to emit JSON matching `extractionSchema`), a
// SHORT per-request timeout, and a low `max_tokens`.
//
// Safe degradation: if there is no API key we do NOT build a client — we return
// `NullClaudeNluClient`, so `extractIntent` reports `unavailable` and the bot
// keeps working via the classic flow.
//
// FIX 1 (judgment-day, CRITICAL): `@anthropic-ai/sdk` is imported DYNAMICALLY,
// inside `createClaudeNluClient`, instead of at module scope. The barrel `ai`
// re-exports this function, so a MODULE-SCOPE import here would be evaluated by
// EVERY consumer of `"ai"` — including `apps/backend` (which only uses
// `rankCandidates` and never touches NLU). If the SDK failed to resolve in a
// deploy, that would crash backend AND bot-telegram at startup, before any
// try/catch could react. With a dynamic import, the SDK is only loaded when a
// client is ACTUALLY being built (i.e. there IS an API key) — the same
// safe-degradation contract the function already had, now enforced at
// import-time too.
//
// NOTE on Haiku 4.5: it does NOT accept `output_config.effort` (400) and does
// not need `thinking`; we also omit `temperature`/`top_p`/`top_k` and streaming.

import { extractionSchema } from "./schema.js";
import {
  NullClaudeNluClient,
  type ClaudeNluClient,
  type NluPrompt,
} from "./client.js";
import { DEFAULT_NLU_TIMEOUT_MS } from "./constants.js";

/** Cheap/fast classifier model chosen by the owner (configurable via env). */
const DEFAULT_MODEL = "claude-haiku-4-5";
/** The output is a small JSON object; a low cap is plenty. */
const DEFAULT_MAX_TOKENS = 1024;

/**
 * Configuration for the real client. Anything omitted falls back to env
 * (`ANTHROPIC_API_KEY`, `AI_MODEL`, `AI_TIMEOUT_MS`) and then to the defaults.
 */
export interface ClaudeNluClientConfig {
  readonly apiKey?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
}

/** Reads and validates a positive `AI_TIMEOUT_MS` from the environment. */
function readTimeoutFromEnv(): number | undefined {
  const raw = process.env.AI_TIMEOUT_MS;
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Builds a real NLU client backed by Claude. Returns `NullClaudeNluClient` when
 * no API key is configured (safe degradation — no network client is created,
 * and the SDK is never imported at all — see FIX 1 note above).
 *
 * ASYNC by design: `@anthropic-ai/sdk` is imported dynamically INSIDE this
 * function, only once we know we are actually going to build a real client.
 */
export async function createClaudeNluClient(
  config: ClaudeNluClientConfig = {},
): Promise<ClaudeNluClient> {
  const apiKey = config.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    return NullClaudeNluClient;
  }

  // Dynamic imports (FIX 1): the SDK only touches memory/disk here, never when
  // the `ai` barrel is merely evaluated by a consumer that doesn't need NLU.
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const { zodOutputFormat } = await import("@anthropic-ai/sdk/helpers/zod");

  const client = new Anthropic({ apiKey });
  const model = config.model ?? process.env.AI_MODEL ?? DEFAULT_MODEL;
  const timeoutMs = config.timeoutMs ?? readTimeoutFromEnv() ?? DEFAULT_NLU_TIMEOUT_MS;
  const maxTokens = config.maxTokens ?? DEFAULT_MAX_TOKENS;
  // Structured outputs: forces the model to emit JSON matching the schema.
  const format = zodOutputFormat(extractionSchema);

  return {
    async complete(prompt: NluPrompt, signal?: AbortSignal): Promise<string> {
      const requestOptions =
        signal !== undefined ? { timeout: timeoutMs, signal } : { timeout: timeoutMs };
      const message = await client.messages.create(
        {
          model,
          max_tokens: maxTokens,
          system: prompt.system,
          messages: [{ role: "user", content: prompt.user }],
          output_config: { format },
        },
        requestOptions,
      );
      // Return the RAW JSON text; `extractIntent` validates it.
      for (const block of message.content) {
        if (block.type === "text") {
          return block.text;
        }
      }
      throw new Error("NLU: model returned no text content");
    },
  };
}
