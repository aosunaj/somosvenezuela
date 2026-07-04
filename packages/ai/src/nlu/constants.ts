// Shared NLU constants — single source of truth (judgment-day extra: this value
// used to be duplicated in `extract.ts` and `claude-client.ts`, with a real risk
// of the two silently drifting apart over time).

/**
 * Default per-request budget (ms) for a Claude NLU call. Short on purpose: the
 * output is a tiny JSON and the AI must NEVER hang the bot (guardrail #5).
 * Both `extractIntent`'s internal timeout race and the real client's HTTP
 * request timeout fall back to this same value when nothing else is configured
 * (env `AI_TIMEOUT_MS`, then explicit config).
 */
export const DEFAULT_NLU_TIMEOUT_MS = 2500;
