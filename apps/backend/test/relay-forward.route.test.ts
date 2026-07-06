import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { AppDeps } from "../src/deps.js";

// Tests de las rutas del PUENTE de relay compartidas (Model B): consulta del relay
// activo y reenvio de mensajes. Estas rutas COMPLETAN el relay de personas y habilitan
// la conexion de mascota encontrada (ambas usan el mismo puente). El bot ya las llama
// (getActiveRelay / forwardRelayMessage): aqui verificamos el contrato del backend.
//
// GUARDRAIL #1: el forward RE-ESCANEA el contenido (defensa en profundidad) y NUNCA
// reenvia un telefono. Solo el canal PARTICIPANTE del relay puede reenviar.
// Datos SINTETICOS.

const RELAY_ID = "e0000001-0000-4000-8000-000000000001";
const CALLER_CHANNEL_ID = "c0000001-0000-4000-8000-000000000001";
const OTHER_CHANNEL_ID = "c0000002-0000-4000-8000-000000000002";
const CHAT_ID = "tg-12345";
// Secreto compartido bot<->backend (Modelo B). El test lo inyecta en deps y lo
// envia en el header x-bot-secret de las requests que deben pasar la auth.
const BOT_SECRET = "test-bot-secret";
const BOT_HEADERS = { "x-bot-secret": BOT_SECRET };

function makeDeps(): AppDeps {
  return {
    personRepo: {} as AppDeps["personRepo"],
    searchRepo: {} as AppDeps["searchRepo"],
    petRepo: {} as AppDeps["petRepo"],
    petSearchRepo: {} as AppDeps["petSearchRepo"],
    zoneRepo: {} as AppDeps["zoneRepo"],
    needRepo: {} as AppDeps["needRepo"],
    channelLinkRepo: {
      findChannelIdByChannel: vi.fn().mockResolvedValue(CALLER_CHANNEL_ID),
      findContactByChannel: vi.fn().mockResolvedValue(null),
      findChannelIdByContact: vi.fn().mockResolvedValue(null),
      ensureChannel: vi.fn(),
    } as unknown as AppDeps["channelLinkRepo"],
    channelRepo: {} as AppDeps["channelRepo"],
    notificationRepo: {
      create: vi.fn().mockResolvedValue({ id: "n-1" }),
      listPending: vi.fn(),
      markSent: vi.fn(),
      markFailed: vi.fn(),
    } as unknown as AppDeps["notificationRepo"],
    matchRepo: {} as AppDeps["matchRepo"],
    secureDeleteRepo: {} as AppDeps["secureDeleteRepo"],
    personStateAuditRepo: {} as AppDeps["personStateAuditRepo"],
    relayRepo: {
      getActiveRelay: vi
        .fn()
        .mockResolvedValue({ relayId: RELAY_ID, otherChannelId: OTHER_CHANNEL_ID }),
      getRelayParties: vi.fn().mockResolvedValue({
        relayId: RELAY_ID,
        partyAChannelId: CALLER_CHANNEL_ID,
        partyBChannelId: OTHER_CHANNEL_ID,
        revealRequestedA: false,
        revealRequestedB: false,
        partyAContactId: "c0000003-0000-4000-8000-000000000003",
        partyBContactId: "c0000004-0000-4000-8000-000000000004",
      }),
      closeRelay: vi.fn(),
    } as unknown as AppDeps["relayRepo"],
    auditRepo: {} as AppDeps["auditRepo"],
    consentRepo: {} as AppDeps["consentRepo"],
    contactRepo: {} as AppDeps["contactRepo"],
    autoMatchThreshold: 0.85,
    serviceToken: "test-token",
    botSecret: "test-bot-secret",
    aliveMessagesRepo: {} as AppDeps["aliveMessagesRepo"],
  };
}

describe("POST /relay/active", () => {
  it("401 si falta el header x-bot-secret (Modelo B, fail-closed)", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/relay/active",
      payload: { plataforma: "telegram", chatId: CHAT_ID },
      // sin header x-bot-secret
    });
    expect(res.statusCode).toBe(401);
    // No debe consultar el relay del canal si la auth falla (enumeracion cerrada).
    expect(
      (deps.relayRepo as { getActiveRelay: ReturnType<typeof vi.fn> }).getActiveRelay,
    ).not.toHaveBeenCalled();
  });

  it("401 si el header x-bot-secret es incorrecto", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/relay/active",
      headers: { "x-bot-secret": "secreto-equivocado" },
      payload: { plataforma: "telegram", chatId: CHAT_ID },
    });
    expect(res.statusCode).toBe(401);
  });

  it("200 con { relayId, otherChannelId } cuando el canal tiene un relay activo", async () => {
    const app = await buildApp(makeDeps());
    const res = await app.inject({
      method: "POST",
      url: "/relay/active",
      headers: BOT_HEADERS,
      payload: { plataforma: "telegram", chatId: CHAT_ID },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ relayId: RELAY_ID, otherChannelId: OTHER_CHANNEL_ID });
  });

  it("404 cuando el canal no resuelve a channel_id (el bot lo interpreta como sin relay)", async () => {
    const deps = makeDeps();
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue(null);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/relay/active",
      headers: BOT_HEADERS,
      payload: { plataforma: "telegram", chatId: CHAT_ID },
    });
    expect(res.statusCode).toBe(404);
  });

  it("404 cuando no hay relay activo para el canal", async () => {
    const deps = makeDeps();
    (deps.relayRepo as { getActiveRelay: ReturnType<typeof vi.fn> })
      .getActiveRelay.mockResolvedValue(null);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: "/relay/active",
      headers: BOT_HEADERS,
      payload: { plataforma: "telegram", chatId: CHAT_ID },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("POST /relay/:id/forward", () => {
  it("401 si falta el header x-bot-secret (Modelo B, fail-closed)", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/relay/${RELAY_ID}/forward`,
      payload: { text: "hola", channel: { plataforma: "telegram", chatId: CHAT_ID } },
      // sin header x-bot-secret
    });
    expect(res.statusCode).toBe(401);
    // No debe inyectar nada en la cola si la auth falla (inyeccion cerrada).
    expect(deps.notificationRepo.create as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it("401 si el header x-bot-secret es incorrecto", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/relay/${RELAY_ID}/forward`,
      headers: { "x-bot-secret": "secreto-equivocado" },
      payload: { text: "hola", channel: { plataforma: "telegram", chatId: CHAT_ID } },
    });
    expect(res.statusCode).toBe(401);
    expect(deps.notificationRepo.create as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it("200 y encola una notificacion al OTRO canal cuando el emisor participa del relay", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/relay/${RELAY_ID}/forward`,
      headers: BOT_HEADERS,
      payload: { text: "Hola, estoy en la plaza norte", channel: { plataforma: "telegram", chatId: CHAT_ID } },
    });
    expect(res.statusCode).toBe(200);
    const create = deps.notificationRepo.create as ReturnType<typeof vi.fn>;
    expect(create).toHaveBeenCalledTimes(1);
    const arg = create.mock.calls[0][0];
    // Reenvia al OTRO canal (nunca al emisor).
    expect(arg.channel_id).toBe(OTHER_CHANNEL_ID);
    expect(String((arg.payload as { mensaje: string }).mensaje)).toContain("plaza norte");
  });

  it("404 si el emisor no tiene un relay ACTIVO que coincida (canal ajeno o relay cerrado) — no reenvia", async () => {
    const deps = makeDeps();
    // getActiveRelay valida pertenencia Y estado activo en un paso (igual que /close):
    // sin relay activo para el emisor -> 404, sin reenviar. Cubre canal ajeno.
    (deps.relayRepo as { getActiveRelay: ReturnType<typeof vi.fn> }).getActiveRelay.mockResolvedValue(
      null,
    );
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/relay/${RELAY_ID}/forward`,
      headers: BOT_HEADERS,
      payload: { text: "hola", channel: { plataforma: "telegram", chatId: CHAT_ID } },
    });
    expect(res.statusCode).toBe(404);
    expect(deps.notificationRepo.create as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  // Retiro de consentimiento: si una parte CERRO el relay, getActiveRelay ya no lo
  // devuelve (o devuelve otro), asi que NO se puede seguir reenviando a esa conversacion.
  it("404 y NO reenvia si el relay activo del emisor no coincide con el id del path (relay cerrado)", async () => {
    const deps = makeDeps();
    (deps.relayRepo as { getActiveRelay: ReturnType<typeof vi.fn> }).getActiveRelay.mockResolvedValue({
      relayId: "e0000009-0000-4000-8000-000000000009",
      otherChannelId: OTHER_CHANNEL_ID,
    });
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/relay/${RELAY_ID}/forward`,
      headers: BOT_HEADERS,
      payload: { text: "hola", channel: { plataforma: "telegram", chatId: CHAT_ID } },
    });
    expect(res.statusCode).toBe(404);
    expect(deps.notificationRepo.create as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it("404 si el canal emisor no resuelve", async () => {
    const deps = makeDeps();
    (deps.channelLinkRepo as { findChannelIdByChannel: ReturnType<typeof vi.fn> })
      .findChannelIdByChannel.mockResolvedValue(null);
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/relay/${RELAY_ID}/forward`,
      headers: BOT_HEADERS,
      payload: { text: "hola", channel: { plataforma: "telegram", chatId: CHAT_ID } },
    });
    expect(res.statusCode).toBe(404);
  });

  it("GUARDRAIL #1: RECHAZA (400) y NO reenvia si el contenido trae un telefono", async () => {
    const deps = makeDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: "POST",
      url: `/relay/${RELAY_ID}/forward`,
      headers: BOT_HEADERS,
      payload: {
        text: "llamame al 0412-1234567",
        channel: { plataforma: "telegram", chatId: CHAT_ID },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(deps.notificationRepo.create as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });
});
