import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpBackendClient } from "../src/http-backend-client.js";

// Test de CONTRATO cliente↔ruta para el PUENTE de relay (Model B): getActiveRelay
// (POST /relay/active) y forwardRelayMessage (POST /relay/:id/forward). Ambas rutas
// exigen el secreto compartido x-bot-secret (fail-closed en el backend); este test
// fija que el cliente REAL del bot lo adjunta, igual que close/reveal/consent.
//
// Sin este header el backend responde 401 y el relay queda roto en produccion (el
// secreto SI esta configurado). Datos SINTETICOS sin PII.

const RELAY_ID = "e0000001-0000-4000-8000-000000000001";
const BOT_SECRET = "test-bot-secret";
const CHANNEL = { plataforma: "telegram", chatId: "tg-777" } as const;

afterEach(() => {
  vi.restoreAllMocks();
});

/** Captura los headers de la ultima llamada a fetch. */
function stubFetchCapturingHeaders(responseJson: unknown): { headers: () => Record<string, string> } {
  let captured: Record<string, string> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
      captured = init?.headers ?? {};
      return { ok: true, async json() { return responseJson; } } as unknown as Response;
    }),
  );
  return { headers: () => captured };
}

describe("contrato: puente de relay (bot) adjunta x-bot-secret (Model B)", () => {
  it("getActiveRelay envia el header x-bot-secret cuando el cliente tiene secreto", async () => {
    const cap = stubFetchCapturingHeaders({ relayId: RELAY_ID, otherChannelId: "other-ch" });
    const client = new HttpBackendClient("http://backend.test", BOT_SECRET);

    await client.getActiveRelay(CHANNEL);

    expect(cap.headers()["x-bot-secret"]).toBe(BOT_SECRET);
  });

  it("forwardRelayMessage envia el header x-bot-secret cuando el cliente tiene secreto", async () => {
    const cap = stubFetchCapturingHeaders({ ok: true });
    const client = new HttpBackendClient("http://backend.test", BOT_SECRET);

    await client.forwardRelayMessage(RELAY_ID, "Hola, estoy en la plaza norte", CHANNEL);

    expect(cap.headers()["x-bot-secret"]).toBe(BOT_SECRET);
  });
});
