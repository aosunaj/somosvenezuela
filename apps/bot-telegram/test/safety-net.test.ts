import { describe, expect, it } from "vitest";
import { BUTTON, RESCUE, type ConversationState } from "core";
import { menuInlineButtons } from "core/menu";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { UpdateDeduplicator } from "../src/update-guards.js";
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
    // El menu de bienvenida respondio (flujo normal), ahora como teclado INLINE
    // unificado M-1 (no el reply keyboard viejo con opciones separadas).
    expect(transport.allText()).toContain("Elige una opcion");
    expect(transport.inlineSent).toHaveLength(1);
    expect(transport.inlineSent[0]?.rows).toEqual(menuInlineButtons());
  });
});

// FIX 1 (judgment-day): la red de seguridad ahora tambien atrapa una excepcion NO
// manejada dentro de `dispatch` (p. ej. un `sendMessage` que lanza por timeout o por
// `!res.ok` de Telegram). Antes de este fix, esa excepcion escapaba de `handleUpdate`
// y la persona no recibia NADA: ni la respuesta normal ni RESCUE.
describe("red de seguridad: excepcion no atrapada durante el envio", () => {
  it("si sendMessage lanza a mitad del flujo, el usuario recibe RESCUE de todos modos", async () => {
    const backend = new FakeBackend();
    // El estado ya esta listo para confirmar el registro: al llegar "Confirmar", la
    // maquina emite el efecto create_person y, al completarse, produce UNA respuesta
    // final (registerDone). Hacemos que ESA llamada de sendMessage (la primera de
    // este update, ya que el paso de confirmacion no emite respuesta previa) lance.
    const confirming: ConversationState = {
      flow: "register",
      step: "confirm",
      draft: { nombre: "Persona Sintetica" },
    };
    const transport = new FakeTransport({ throwOnCall: 1 });
    const sessions = new InMemorySessionStore();
    sessions.set(CHAT, confirming);
    const deps: UpdateDeps = { transport, backend, sessions };

    await handleUpdate(textUpdate(CHAT, BUTTON.confirmar, 1), deps);

    // El efecto de escritura SI corrio (create_person llego a ejecutarse: el fallo
    // fue al ENVIAR la confirmacion, no al guardar).
    expect(backend.registerCalls).toHaveLength(1);
    // Pero como el envio de esa respuesta lanzo, la persona recibe RESCUE en su lugar
    // (segunda llamada de sendMessage, que ya no lanza) en vez de quedar en silencio.
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.text).toBe(RESCUE);
    expect(transport.sent[0]?.chatId).toBe(CHAT);
  });

  it("NUNCA doble efecto: un reintento con el MISMO update_id no vuelve a crear el registro", async () => {
    const backend = new FakeBackend();
    const confirming: ConversationState = {
      flow: "register",
      step: "confirm",
      draft: { nombre: "Persona Sintetica" },
    };
    // Solo la PRIMERA llamada de sendMessage lanza; en el reintento con el mismo
    // update_id el dedup descarta el update ANTES de llegar a `dispatch`, asi que
    // sendMessage ni siquiera se invoca de nuevo.
    const transport = new FakeTransport({ throwOnCall: 1 });
    const sessions = new InMemorySessionStore();
    sessions.set(CHAT, confirming);
    const dedup = new UpdateDeduplicator();
    const deps: UpdateDeps = { transport, backend, sessions, dedup };

    const update = textUpdate(CHAT, BUTTON.confirmar, 42);

    // 1er intento: la excepcion escapa de dispatch, se atrapa, y se envia RESCUE.
    await handleUpdate(update, deps);
    expect(backend.registerCalls).toHaveLength(1);

    // Telegram, al no saber si el 200 llego (o un reintento manual con el MISMO
    // update_id), reenvia el MISMO update. La invariante innegociable: el efecto de
    // escritura NUNCA se reejecuta para un update ya procesado.
    await handleUpdate(update, deps);
    expect(backend.registerCalls).toHaveLength(1);
  });
});

// FIX 3 (judgment-day): el envio FINAL de RESCUE (rama `sentCount === 0`, sin haber
// entrado por el catch de arriba) tampoco estaba en try/catch, a diferencia del RESCUE
// que si esta protegido en el bloque catch. Con la Fase B, mas caminos de callback
// llegan a esa rama (p. ej. un callback_query desconocido que no dispara nada). Debe
// ser best-effort: si tambien falla, NO debe propagar y reventar `handleUpdate`.
describe("red de seguridad: el RESCUE final tambien es best-effort", () => {
  it("si el RESCUE final (sin respuestas previas) tambien falla al enviarse, handleUpdate no revienta", async () => {
    const backend = new FakeBackend();
    // throwOnCall: 1 hace fallar el UNICO sendMessage de este camino: el RESCUE final
    // (el ACK del callback no cuenta como sendMessage en FakeTransport).
    const transport = new FakeTransport({ throwOnCall: 1 });
    const sessions = new InMemorySessionStore();
    const deps: UpdateDeps = { transport, backend, sessions };

    // Callback_query DESCONOCIDO: se acusa (ACK) pero no dispara ninguna respuesta,
    // asi que cae en la rama `sentCount === 0` del RESCUE final.
    const update = {
      update_id: 1,
      callback_query: {
        id: "cbq-fix3",
        from: { id: CHAT, is_bot: false, first_name: "Test" },
        message: { message_id: 1, chat: { id: CHAT, type: "private" } },
        data: "other:accion_desconocida",
      },
    };

    await expect(handleUpdate(update, deps)).resolves.toBeUndefined();
  });
});
