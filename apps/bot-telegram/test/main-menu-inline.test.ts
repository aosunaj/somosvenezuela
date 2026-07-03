import { describe, expect, it } from "vitest";
import { BUTTON, WELCOME } from "core";
import { menuInlineButtons } from "core/menu";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport, textUpdate } from "./fakes.js";

// Fase B — menu principal UNIFICADO en Telegram: TODO punto que vuelve al menu principal
// lo emite como el MISMO teclado inline M-1 (menuInlineButtons), no el reply keyboard
// viejo con "Registrar" y "Buscar" separados. Cubre: /start, texto libre en idle,
// /cancelar y el fin de un flujo (busqueda sin resultados). Datos sinteticos (guardrail #1).

const CHAT = 5150;

function makeDeps(backend: FakeBackend): {
  deps: UpdateDeps;
  transport: FakeTransport;
  sessions: InMemorySessionStore;
} {
  const transport = new FakeTransport();
  const sessions = new InMemorySessionStore();
  return { deps: { transport, backend, sessions }, transport, sessions };
}

async function send(deps: UpdateDeps, chatId: number, ...texts: string[]): Promise<void> {
  let id = 1;
  for (const t of texts) {
    await handleUpdate(textUpdate(chatId, t, id++), deps);
  }
}

/** True if any plain sendMessage carried the OLD reply-keyboard main menu. */
function sentOldReplyKeyboardMenu(transport: FakeTransport): boolean {
  return transport.sent.some((m) =>
    m.buttons?.some((row) => row.includes(BUTTON.registrar) || row.includes(BUTTON.buscar)),
  );
}

describe("menu principal unificado en Telegram (teclado inline M-1)", () => {
  it("/start emite el menu inline UNA sola vez (sin doble menu)", async () => {
    const { deps, transport, sessions } = makeDeps(new FakeBackend());

    await send(deps, CHAT, "/start");

    expect(transport.inlineSent).toHaveLength(1);
    expect(transport.inlineSent[0]?.text).toBe(WELCOME);
    expect(transport.inlineSent[0]?.rows).toEqual(menuInlineButtons());
    // Nunca el reply keyboard viejo con opciones separadas.
    expect(sentOldReplyKeyboardMenu(transport)).toBe(false);
    expect(sessions.get(CHAT)).toEqual({ flow: "idle" });
  });

  it("texto libre en idle guia con el menu inline (no el reply keyboard viejo)", async () => {
    const { deps, transport } = makeDeps(new FakeBackend());

    await send(deps, CHAT, "hola");

    expect(transport.inlineSent.some((m) => m.rows.length === 8)).toBe(true);
    expect(transport.inlineSent.at(-1)?.rows).toEqual(menuInlineButtons());
    expect(sentOldReplyKeyboardMenu(transport)).toBe(false);
  });

  it("/cancelar vuelve al menu como teclado inline unificado", async () => {
    const { deps, transport } = makeDeps(new FakeBackend());

    await send(deps, CHAT, "/cancelar");

    expect(transport.inlineSent.at(-1)?.rows).toEqual(menuInlineButtons());
    expect(sentOldReplyKeyboardMenu(transport)).toBe(false);
  });

  it("al terminar un flujo (busqueda de mascota sin resultados) emite el menu inline", async () => {
    const backend = new FakeBackend({ petResults: [] });
    const { deps, transport, sessions } = makeDeps(backend);

    // Texto del boton "Buscar mascota" -> flujo search_pets; luego la query -> sin match.
    await send(deps, CHAT, BUTTON.buscarMascota, "Nadie");

    expect(backend.petSearchCalls).toHaveLength(1);
    // Se mostro el mensaje de sin resultados...
    expect(transport.allText()).toContain("No encontramos mascotas");
    // ...y el cierre del flujo es el menu inline unificado, no el reply keyboard viejo.
    expect(transport.inlineSent.at(-1)?.rows).toEqual(menuInlineButtons());
    expect(sentOldReplyKeyboardMenu(transport)).toBe(false);
    expect(sessions.get(CHAT)).toEqual({ flow: "idle" });
  });

  it("el flujo unificado que termina (no registrar) tambien cierra con el menu inline", async () => {
    // Backend sin coincidencias: unified_entry va a no_match; el usuario dice "no".
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);

    // Entra al flujo unificado desde el menu inline (boton persona) y busca sin match.
    await handleUpdate(
      {
        update_id: 1,
        callback_query: {
          id: "cbq-1",
          from: { id: CHAT, is_bot: false, first_name: "Test" },
          message: { message_id: 1, chat: { id: CHAT, type: "private" } },
          data: "menu:search_register_person",
        },
      },
      deps,
    );
    await send(deps, CHAT, "Persona Inexistente"); // busca -> no_match
    // "no" declina registrar -> vuelve al menu.
    await handleUpdate({ update_id: 5, message: { chat: { id: CHAT }, text: "no" } }, deps);

    expect(transport.inlineSent.at(-1)?.rows).toEqual(menuInlineButtons());
    expect(sentOldReplyKeyboardMenu(transport)).toBe(false);
    expect(sessions.get(CHAT)).toEqual({ flow: "idle" });
  });
});
