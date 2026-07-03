import { describe, expect, it } from "vitest";
import { buildSetWebhookBody } from "../src/webhook-config.js";

// A4 — El cuerpo de setWebhook debe usar drop_pending_updates:false para NO descartar el
// /start que despierta al servicio dormido en hosting gratuito (Render). allowed_updates
// incluye "callback_query" (Fase B): sin el, Telegram no entrega los toques de los botones
// inline del menu M-1 por webhook.

describe("buildSetWebhookBody", () => {
  it("no descarta la cola pendiente (drop_pending_updates:false)", () => {
    const body = buildSetWebhookBody("https://bot.test/telegram/webhook", "sekret");
    expect(body["drop_pending_updates"]).toBe(false);
  });

  it("incluye callback_query en allowed_updates (para los botones inline)", () => {
    const body = buildSetWebhookBody("https://bot.test/telegram/webhook", "sekret");
    expect(body["allowed_updates"]).toEqual(["message", "callback_query"]);
  });

  it("incluye la url y el secret_token cuando hay secreto", () => {
    const body = buildSetWebhookBody("https://bot.test/telegram/webhook", "sekret");
    expect(body["url"]).toBe("https://bot.test/telegram/webhook");
    expect(body["secret_token"]).toBe("sekret");
  });

  it("omite secret_token cuando no hay secreto (no lo pone como undefined)", () => {
    const body = buildSetWebhookBody("https://bot.test/telegram/webhook");
    expect("secret_token" in body).toBe(false);
    expect(body["drop_pending_updates"]).toBe(false);
  });
});
