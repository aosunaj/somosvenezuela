import { afterEach, describe, expect, it, vi } from "vitest";
import { respondByChannelBodySchema } from "../src/routes/consent.js";
// Cliente REAL del bot por ruta relativa (bot-telegram solo depende de core+zod).
// Acopla el contrato cliente↔ruta del owner-accept loop Model B: el payload que
// produce acceptConsentByChannel/rejectConsentByChannel DEBE validar contra el schema
// real de POST /consent/respond-by-channel (con .strict()).
import { HttpBackendClient } from "../../bot-telegram/src/http-backend-client.js";

// Test de CONTRATO cliente↔ruta para POST /consent/respond-by-channel. Datos
// SINTETICOS sin PII.

afterEach(() => {
  vi.restoreAllMocks();
});

function stubFetchCapturingBody(): { body: () => unknown; headers: () => Record<string, string> } {
  let capturedBody: unknown;
  let capturedHeaders: Record<string, string> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: { body?: string; headers?: Record<string, string> }) => {
      capturedBody = JSON.parse(init?.body ?? "{}");
      capturedHeaders = init?.headers ?? {};
      return { ok: true, async json() { return { outcome: "none" }; } } as unknown as Response;
    }),
  );
  return { body: () => capturedBody, headers: () => capturedHeaders };
}

describe("contrato: (accept|reject)ConsentByChannel (bot) ↔ respondByChannelBodySchema (ruta)", () => {
  it("acceptConsentByChannel produce { channel, action:'accept' } valido + x-bot-secret", async () => {
    const cap = stubFetchCapturingBody();
    const client = new HttpBackendClient("http://backend.test", "test-bot-secret");

    await client.acceptConsentByChannel({ plataforma: "telegram", chatId: "tg-owner" });

    expect(respondByChannelBodySchema.safeParse(cap.body()).success).toBe(true);
    expect((cap.body() as { action: string }).action).toBe("accept");
    expect(cap.headers()["x-bot-secret"]).toBe("test-bot-secret");
  });

  it("rejectConsentByChannel produce { channel, action:'reject' } valido", async () => {
    const cap = stubFetchCapturingBody();
    const client = new HttpBackendClient("http://backend.test", "test-bot-secret");

    await client.rejectConsentByChannel({ plataforma: "telegram", chatId: "tg-owner" });

    expect(respondByChannelBodySchema.safeParse(cap.body()).success).toBe(true);
    expect((cap.body() as { action: string }).action).toBe("reject");
  });
});
