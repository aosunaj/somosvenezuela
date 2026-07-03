import { describe, expect, it } from "vitest";
import { BUTTON, RESCUE, type ConversationState } from "core";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport, textUpdate } from "./fakes.js";

// A2b — Red de seguridad global del adaptador: si un update trae contenido real de un
// chat de usuario y, tras procesarlo, NO se emitio ninguna respuesta, se envia un
// mensaje de rescate. Los updates legitimamente ignorables (sin chat de usuario:
// edited_message, my_chat_member, channel_post...) NO disparan el rescate.

const CHAT = 909;

function makeDeps(backend: FakeBackend): {
  deps: UpdateDeps;
  transport: FakeTransport;
  sessions: InMemorySessionStore;
} {
  const transport = new FakeTransport();
  const sessions = new InMemorySessionStore();
  return { deps: { transport, backend, sessions }, transport, sessions };
}

describe("red de seguridad: siempre hay respuesta", () => {
  it("un chat de usuario que no produce respuesta recibe el mensaje de rescate", async () => {
    const { deps, transport, sessions } = makeDeps(new FakeBackend());
    // Estado que ignora texto sin emitir respuesta (esperando un effect_result que no
    // llegara): sin la red de seguridad, la persona quedaria colgada sin reaccion.
    const stuck: ConversationState = {
      flow: "register",
      step: "submitting",
      draft: { nombre: "Persona Sintetica" },
    };
    sessions.set(CHAT, stuck);

    await handleUpdate(textUpdate(CHAT, "hola?", 1), deps);

    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.text).toBe(RESCUE);
    expect(transport.sent[0]?.chatId).toBe(CHAT);
  });

  it("un update ignorable sin chat de usuario (my_chat_member) no dispara nada", async () => {
    const { deps, transport } = makeDeps(new FakeBackend());
    const ignorable = {
      update_id: 5,
      my_chat_member: { chat: { id: CHAT }, from: { id: 1 } },
    };

    await handleUpdate(ignorable, deps);

    expect(transport.sent).toHaveLength(0);
  });

  it("un edited_message tampoco dispara el rescate", async () => {
    const { deps, transport } = makeDeps(new FakeBackend());
    const edited = {
      update_id: 6,
      edited_message: { chat: { id: CHAT }, text: "algo editado" },
    };

    await handleUpdate(edited, deps);

    expect(transport.sent).toHaveLength(0);
  });

  it("un flujo normal responde y NO agrega un mensaje de rescate", async () => {
    const { deps, transport } = makeDeps(new FakeBackend());

    // Texto libre en idle -> el menu (una respuesta). No debe haber rescate.
    await handleUpdate(textUpdate(CHAT, "hola", 1), deps);

    expect(transport.sent.length).toBeGreaterThan(0);
    expect(transport.allText()).not.toContain(RESCUE);
    // El menu de bienvenida respondio (flujo normal), con su teclado de botones.
    expect(transport.allText()).toContain("Elige una opcion");
    const withButtons = transport.sent.some((m) =>
      m.buttons?.some((row) => row.includes(BUTTON.registrar)),
    );
    expect(withButtons).toBe(true);
  });
});
