import { describe, expect, it } from "vitest";
import { RESCUE } from "core";
import { MENU_CALLBACK_PREFIX } from "../src/handlers/menu.js";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport } from "./fakes.js";

// Tests [RED -> GREEN] de la red de seguridad para callback_query (B2).
//
// Invariante innegociable: un callback (toque de boton inline) NUNCA deja el spinner
// girando (siempre answerCallbackQuery) ni al usuario en silencio (siempre una respuesta
// o RESCUE). Cubre el callback DESCONOCIDO y el que provoca un error a mitad del envio.

const CHAT = 4242;
const CBQ_ID = "cbq-safety-1";

/** Update de Telegram con un callback_query (toque de boton inline). */
function callbackUpdate(data: string, updateId = 1): unknown {
  return {
    update_id: updateId,
    callback_query: {
      id: CBQ_ID,
      from: { id: CHAT, is_bot: false, first_name: "Test" },
      message: { message_id: 1, chat: { id: CHAT, type: "private" } },
      data,
    },
  };
}

function makeDeps(backend: FakeBackend, transport: FakeTransport): UpdateDeps {
  return { transport, backend, sessions: new InMemorySessionStore() };
}

describe("red de seguridad de callback_query", () => {
  it("callback DESCONOCIDO: acusa (answerCallbackQuery) y no crashea; envia RESCUE", async () => {
    const transport = new FakeTransport();
    const deps = makeDeps(new FakeBackend(), transport);

    await handleUpdate(callbackUpdate("other:accion_desconocida"), deps);

    // Se acuso el callback: el spinner del boton se apaga.
    expect(transport.answeredCallbacks).toContain(CBQ_ID);
    // No se queda en silencio: la red de seguridad manda RESCUE.
    expect(transport.allText()).toContain(RESCUE);
  });

  it("callback con prefijo menu: pero entrada inexistente: acusa + RESCUE", async () => {
    const transport = new FakeTransport();
    const deps = makeDeps(new FakeBackend(), transport);

    await handleUpdate(callbackUpdate(`${MENU_CALLBACK_PREFIX}no_existe`), deps);

    expect(transport.answeredCallbacks).toContain(CBQ_ID);
    expect(transport.allText()).toContain(RESCUE);
  });

  it("callback que PROVOCA un error a mitad del envio: el usuario recibe RESCUE", async () => {
    // El primer sendMessage del flujo revienta (timeout/!res.ok reales en produccion).
    const transport = new FakeTransport({ throwOnCall: 1 });
    const deps = makeDeps(new FakeBackend(), transport);

    await handleUpdate(callbackUpdate(`${MENU_CALLBACK_PREFIX}help`), deps);

    // Aun con el fallo, se acuso el callback y llego RESCUE (nunca silencio).
    expect(transport.answeredCallbacks).toContain(CBQ_ID);
    expect(transport.allText()).toContain(RESCUE);
  });
});

// FIX 4 (judgment-day, defensivo): un callback_query con forma inesperada (le falta un
// campo que Telegram SIEMPRE manda, p. ej. `id`) no debe invalidar el update ENTERO.
// Antes de este fix, el schema zod rechazaba el update completo, y ni el ACK ni el
// RESCUE se intentaban: la persona quedaba en silencio absoluto ante un caso raro.
describe("FIX 4 (defensivo): saneo tolerante de callback_query con forma incompleta", () => {
  it("un callback_query SIN id no invalida el update: el boton igual se despacha y responde", async () => {
    const transport = new FakeTransport();
    const deps = makeDeps(new FakeBackend(), transport);

    const malformed = {
      update_id: 999,
      callback_query: {
        // `id` ausente: forma inesperada (Telegram siempre lo manda), probamos el
        // saneo defensivo.
        from: { id: CHAT, is_bot: false, first_name: "Test" },
        message: { message_id: 1, chat: { id: CHAT, type: "private" } },
        data: "menu:help",
      },
    };

    await handleUpdate(malformed, deps);

    // El update se sigue procesando (no se invalida entero por el campo faltante):
    // el boton de ayuda despacha y responde igual, sin dejar a la persona en silencio.
    expect(transport.allText().length).toBeGreaterThan(0);
  });
});
