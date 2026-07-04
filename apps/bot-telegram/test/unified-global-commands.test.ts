import { describe, expect, it } from "vitest";
import { initialState, type ConversationState } from "core";
import { initialUnifiedEntryState, type UnifiedEntryState } from "core/unified-entry";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport } from "./fakes.js";

// Tests [RED -> GREEN] de B4: dentro del flujo unificado (unified_entry),
//   1. un comando global de salida (/cancelar) DEBE llegar a la maquina y sacar a la
//      persona del flujo — no puede tragarse como texto de busqueda.
//   2. una foto con descripcion al pie (caption) NO debe perder el dato: se consume como
//      texto del flujo (paridad text/caption).
// Datos sinteticos — sin PII real.

const CHAT = 3131;

function makeDeps(backend: FakeBackend): {
  deps: UpdateDeps;
  transport: FakeTransport;
  sessions: InMemorySessionStore;
} {
  const transport = new FakeTransport();
  const sessions = new InMemorySessionStore();
  return { deps: { transport, backend, sessions }, transport, sessions };
}

/** Deja la sesion en el flujo unificado de persona (como tras tocar el boton del menu). */
function enterUnifiedPerson(sessions: InMemorySessionStore): void {
  sessions.set(CHAT, initialUnifiedEntryState("person") as unknown as ConversationState);
}

/**
 * Deja la sesion en `unified_entry` con step "extracting" (esperando la extraccion de
 * IA) o "ai_confirming" (esperando el Si/No de la propuesta). Usado por FIX 5.
 */
function enterUnifiedStep(
  sessions: InMemorySessionStore,
  step: "extracting" | "ai_confirming",
): void {
  const base: UnifiedEntryState = {
    flow: "unified_entry",
    domain: "person",
    step,
    draft: { rawInput: "Rocío en La Guaira" },
  };
  const state: UnifiedEntryState =
    step === "ai_confirming"
      ? {
          ...base,
          proposal: {
            intencion: "buscar",
            dominio: "persona",
            entidades: { nombre: "Rocío", zona: "La Guaira" },
            confianza: 0.9,
          },
        }
      : base;
  sessions.set(CHAT, state as unknown as ConversationState);
}

/** Update de texto plano. */
function textUpdate(text: string, updateId = 1): unknown {
  return { update_id: updateId, message: { chat: { id: CHAT }, text } };
}

/** Update de foto con descripcion al pie (caption), SIN `text`. */
function captionUpdate(caption: string, updateId = 1): unknown {
  return { update_id: updateId, message: { chat: { id: CHAT }, caption } };
}

describe("comandos globales dentro de unified_entry", () => {
  it("/cancelar saca del flujo unificado (va a la maquina, no a la busqueda)", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedPerson(sessions);

    await handleUpdate(textUpdate("/cancelar"), deps);

    // Salio del flujo: la sesion volvio a idle y NO se disparo ninguna busqueda.
    expect(sessions.get(CHAT)).toEqual(initialState);
    expect(backend.searchCalls).toHaveLength(0);
    // Respondio (volvimos al inicio), nunca silencio.
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("/ayuda dentro del flujo unificado tambien sale a la maquina", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedPerson(sessions);

    await handleUpdate(textUpdate("/ayuda"), deps);

    expect(sessions.get(CHAT)).toEqual(initialState);
    expect(backend.searchCalls).toHaveLength(0);
    expect(transport.allText()).toContain("Puedo ayudarte");
  });
});

describe("paridad text/caption dentro de unified_entry", () => {
  it("una foto con caption NO pierde el dato: dispara la busqueda con el caption", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedPerson(sessions);

    // Foto con la descripcion al pie, sin texto plano.
    await handleUpdate(captionUpdate("Maria Sintetica"), deps);

    // El caption se consumio como texto del flujo: se busco con ese dato.
    expect(backend.searchCalls).toHaveLength(1);
    expect(backend.searchCalls[0]?.query).toBe("Maria Sintetica");
    // Y respondio algo (el flujo avanzo, nunca silencio).
    expect(transport.sent.length).toBeGreaterThan(0);
  });
});

// FIX 2 (judgment-day): GLOBAL_RESET_COMMANDS solo tenia /ayuda y /cancelar. Cualquier
// OTRO comando global (/borrar, /rescatado, /puntos, /necesidades...) se tragaba como
// texto de busqueda dentro de unified_entry en vez de sacar a la persona del flujo.
describe("FIX 2: otros comandos globales tambien salen de unified_entry (no solo /ayuda y /cancelar)", () => {
  it("/borrar sale del flujo unificado y lista los registros propios (no dispara busqueda)", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedPerson(sessions);

    await handleUpdate(textUpdate("/borrar"), deps);

    // No se trago como texto de busqueda: la maquina atendio /borrar (list_my_persons).
    expect(backend.searchCalls).toHaveLength(0);
    expect(backend.listMyPersonsCalls).toHaveLength(1);
    expect((sessions.get(CHAT) as ConversationState).flow).not.toBe("unified_entry");
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  // Fase D "pregunta primero": /rescatado ahora pregunta el ROL antes de listar
  // (asking_role), asi que list_my_persons ya NO se dispara de inmediato.
  it("/rescatado sale del flujo unificado y pregunta el rol (no dispara busqueda ni lista aun)", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedPerson(sessions);

    await handleUpdate(textUpdate("/rescatado"), deps);

    expect(backend.searchCalls).toHaveLength(0);
    expect(backend.listMyPersonsCalls).toHaveLength(0);
    expect(sessions.get(CHAT)).toEqual({ flow: "mark_found", step: "asking_role" });
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("/puntos sale del flujo unificado y muestra las zonas (no dispara busqueda)", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedPerson(sessions);

    await handleUpdate(textUpdate("/puntos"), deps);

    expect(backend.searchCalls).toHaveLength(0);
    expect(backend.listZonesCalls).toBe(1);
    expect((sessions.get(CHAT) as ConversationState).flow).not.toBe("unified_entry");
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("/necesidades sale del flujo unificado y muestra las necesidades (no dispara busqueda)", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedPerson(sessions);

    await handleUpdate(textUpdate("/necesidades"), deps);

    expect(backend.searchCalls).toHaveLength(0);
    expect(backend.listNeedsCalls).toBe(1);
    expect((sessions.get(CHAT) as ConversationState).flow).not.toBe("unified_entry");
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("caso feliz intacto: un termino de busqueda normal (no-comando) SIGUE disparando la busqueda", async () => {
    const backend = new FakeBackend();
    const { deps, sessions } = makeDeps(backend);
    enterUnifiedPerson(sessions);

    await handleUpdate(textUpdate("Rocío"), deps);

    expect(backend.searchCalls).toHaveLength(1);
    expect(backend.searchCalls[0]?.query).toBe("Rocío");
  });
});

// FIX 5 (judgment-day, MEDIO): el mecanismo (isGlobalCommand, Fase B) YA funciona para
// sacar de "extracting"/"ai_confirming", pero faltaba el test que lo pruebe: una sesion
// EN ESOS pasos (esperando la extraccion de IA o la confirmacion Si/No) debe poder
// salir con /cancelar o con cualquier otro comando global (/buscar arranca ese flujo).
describe("FIX 5: /cancelar y comandos globales sacan de extracting/ai_confirming", () => {
  it("/cancelar en step 'extracting' vuelve a idle (no queda colgado esperando la IA)", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedStep(sessions, "extracting");

    await handleUpdate(textUpdate("/cancelar"), deps);

    expect(sessions.get(CHAT)).toEqual(initialState);
    expect(backend.searchCalls).toHaveLength(0);
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("/cancelar en step 'ai_confirming' vuelve a idle (no queda colgado esperando el Si/No)", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend);
    enterUnifiedStep(sessions, "ai_confirming");

    await handleUpdate(textUpdate("/cancelar"), deps);

    expect(sessions.get(CHAT)).toEqual(initialState);
    expect(backend.searchCalls).toHaveLength(0);
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("un comando global (/buscar) en step 'extracting' arranca ese flujo (no se traga como texto)", async () => {
    const backend = new FakeBackend();
    const { deps, sessions } = makeDeps(backend);
    enterUnifiedStep(sessions, "extracting");

    await handleUpdate(textUpdate("/buscar"), deps);

    expect(backend.searchCalls).toHaveLength(0);
    const state = sessions.get(CHAT) as ConversationState;
    expect(state.flow).toBe("search");
  });

  it("un comando global (/buscar) en step 'ai_confirming' arranca ese flujo (no se cuela como Si/No)", async () => {
    const backend = new FakeBackend();
    const { deps, sessions } = makeDeps(backend);
    enterUnifiedStep(sessions, "ai_confirming");

    await handleUpdate(textUpdate("/buscar"), deps);

    expect(backend.searchCalls).toHaveLength(0);
    const state = sessions.get(CHAT) as ConversationState;
    expect(state.flow).toBe("search");
  });
});
