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
// NOTE on Haiku 4.5: it does NOT accept `output_config.effort` (400) and does
// not need `thinking`; we also omit `temperature`/`top_p`/`top_k` and streaming.

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { extractionSchema } from "./schema.js";
import {
  NullClaudeNluClient,
  type ClaudeNluClient,
  type NluPrompt,
} from "./client.js";

/** Cheap/fast classifier model chosen by the owner (configurable via env). */
const DEFAULT_MODEL = "claude-haiku-4-5";
/** Short per-request budget (ms). The output is a tiny JSON. */
const DEFAULT_TIMEOUT_MS = 2500;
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
 * no API key is configured (safe degradation — no network client is created).
 */
export function createClaudeNluClient(
  config: ClaudeNluClientConfig = {},
): ClaudeNluClient {
  const apiKey = config.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    return NullClaudeNluClient;
  }

  const client = new Anthropic({ apiKey });
  const model = config.model ?? process.env.AI_MODEL ?? DEFAULT_MODEL;
  const timeoutMs = config.timeoutMs ?? readTimeoutFromEnv() ?? DEFAULT_TIMEOUT_MS;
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
