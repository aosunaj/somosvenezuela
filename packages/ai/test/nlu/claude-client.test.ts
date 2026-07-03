import { describe, expect, it, vi } from "vitest";
import type { PublicPerson } from "core";

// Fixture SINTETICO minimo (guardrail #1: sin PII real) para ejercitar `rankCandidates`
// sin depender de la forma completa de `PublicPerson` en este test de import-time.
const SYNTHETIC_CANDIDATE = {
  id: "11111111-1111-4111-8111-111111111111",
  nombre: "Rocío",
  apellidos: null,
  edad: null,
  zona: null,
  descripcion: null,
  foto_url: null,
  estado: "desaparecida",
  fuente: "propia",
  verificacion: "sin_verificar",
  created_at: "2026-06-28T00:00:00.000Z",
  updated_at: "2026-06-28T00:00:00.000Z",
} as unknown as PublicPerson;

// FIX 1 (judgment-day, CRITICAL): the barrel `ai` re-exports `createClaudeNluClient`,
// which used to `import Anthropic from "@anthropic-ai/sdk"` at MODULE SCOPE. Any
// consumer of `"ai"` (including `apps/backend`, which only uses `rankCandidates` and
// never touches NLU) evaluated that import just by loading the package — if the SDK
// failed to resolve in a deploy, backend AND bot-telegram crashed at startup, before
// any try/catch could react.
//
// This test proves the fix: `@anthropic-ai/sdk` is mocked to THROW on import. If the
// barrel (or `rankCandidates`) still touched the SDK at import time, this whole file
// would fail to even load. `createClaudeNluClient` is now ASYNC and imports the SDK
// dynamically, only when a real client is actually requested (there IS an API key).
vi.mock("@anthropic-ai/sdk", () => {
  throw new Error("@anthropic-ai/sdk must NOT be imported unless a real NLU client is built");
});

describe("ai barrel — the Anthropic SDK is not loaded at import time (FIX 1)", () => {
  it("importing the barrel and using rankCandidates works without ever touching the SDK", async () => {
    const { rankCandidates } = await import("../../src/index.js");
    const results = await rankCandidates({ nombre: "Rocío" }, [SYNTHETIC_CANDIDATE]);
    expect(Array.isArray(results)).toBe(true);
  });

  it("createClaudeNluClient is ASYNC and returns a Promise", async () => {
    const { createClaudeNluClient } = await import("../../src/index.js");
    const result = createClaudeNluClient({});
    expect(result).toBeInstanceOf(Promise);
    await result;
  });

  it("WITHOUT an API key, createClaudeNluClient resolves to NullClaudeNluClient and never imports the SDK", async () => {
    const { createClaudeNluClient, NullClaudeNluClient } = await import("../../src/index.js");
    const client = await createClaudeNluClient({});
    expect(client).toBe(NullClaudeNluClient);
  });

  it("WITH an API key, building a real client imports the SDK ONLY THEN (mocked import throws)", async () => {
    const { createClaudeNluClient } = await import("../../src/index.js");
    // Placeholder value, deliberately NOT shaped like a real Anthropic key (guardrails:
    // no secrets/PII in code or tests — guardrails:scan flags realistic key patterns
    // even in tests, on purpose). Any non-empty string is enough to exercise the
    // "there IS an api key" branch. The SDK is mocked to throw on import, so a real
    // build attempt surfaces that throw here — proving the import happens lazily, at
    // call time, not at module-evaluation time.
    await expect(createClaudeNluClient({ apiKey: "placeholder-non-empty-value" })).rejects.toThrow();
  });
});
