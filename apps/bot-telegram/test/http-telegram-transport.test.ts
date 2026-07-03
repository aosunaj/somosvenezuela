import { describe, expect, it } from "vitest";
import { HttpTelegramTransport } from "../src/http-telegram-transport.js";

// Tests [RED -> GREEN] del transporte real (B1): ademas del reply keyboard existente,
// el transporte debe poder enviar botones INLINE (inline_keyboard con callback_data) y
// hacer answerCallbackQuery REAL. El token viaja en la URL (/bot<token>/...) y NUNCA en
// el cuerpo, asi que aqui verificamos la FORMA del request sin exponer secretos.

interface CapturedRequest {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

/** Reemplaza global.fetch por un doble que captura la peticion y responde ok. */
async function withCapturingFetch(
  fn: (captured: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const captured: CapturedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    captured.push({ url: String(input), body });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  try {
    await fn(captured);
  } finally {
    globalThis.fetch = original;
  }
}

const TOKEN = "test-token-123";

describe("HttpTelegramTransport.sendInlineKeyboard", () => {
  it("envia un inline_keyboard con text y callback_data (no reply keyboard)", async () => {
    await withCapturingFetch(async (captured) => {
      const transport = new HttpTelegramTransport(TOKEN);
      await transport.sendInlineKeyboard(123, "Elige una opcion", [
        [{ text: "Buscar persona", callbackData: "menu:search_register_person" }],
        [{ text: "Ayuda", callbackData: "menu:help" }],
      ]);

      expect(captured).toHaveLength(1);
      const { url, body } = captured[0]!;
      expect(url).toContain("/sendMessage");
      expect(body["chat_id"]).toBe(123);
      expect(body["text"]).toBe("Elige una opcion");
      // Debe usar inline_keyboard (no keyboard de reply).
      const markup = body["reply_markup"] as Record<string, unknown>;
      expect(markup["keyboard"]).toBeUndefined();
      expect(markup["inline_keyboard"]).toEqual([
        [{ text: "Buscar persona", callback_data: "menu:search_register_person" }],
        [{ text: "Ayuda", callback_data: "menu:help" }],
      ]);
    });
  });

  it("propaga un fallo de la API como excepcion (nunca silencio ni token en el error)", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("nope", { status: 400 })) as unknown as typeof globalThis.fetch;
    try {
      const transport = new HttpTelegramTransport(TOKEN);
      await expect(
        transport.sendInlineKeyboard(1, "x", [[{ text: "a", callbackData: "menu:help" }]]),
      ).rejects.toThrow(/400/);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("HttpTelegramTransport.answerCallbackQuery", () => {
  it("llama al endpoint answerCallbackQuery con el callback_query_id", async () => {
    await withCapturingFetch(async (captured) => {
      const transport = new HttpTelegramTransport(TOKEN);
      await transport.answerCallbackQuery("cbq-1");

      expect(captured).toHaveLength(1);
      const { url, body } = captured[0]!;
      expect(url).toContain("/answerCallbackQuery");
      expect(body["callback_query_id"]).toBe("cbq-1");
    });
  });

  it("incluye el texto opcional cuando se pasa", async () => {
    await withCapturingFetch(async (captured) => {
      const transport = new HttpTelegramTransport(TOKEN);
      await transport.answerCallbackQuery("cbq-2", "Listo");

      const { body } = captured[0]!;
      expect(body["callback_query_id"]).toBe("cbq-2");
      expect(body["text"]).toBe("Listo");
    });
  });
});
