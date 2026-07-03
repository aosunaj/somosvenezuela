import { describe, expect, it } from "vitest";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport, textUpdate } from "./fakes.js";

// Fase C4 — COLD-START de IA en el ADAPTADOR (decision del owner):
//   - idle + TEXTO libre + cliente IA  → arranca unified_entry (entiende el mensaje).
//   - idle + TEXTO libre SIN cliente IA → comportamiento EXACTO de hoy (menu clasico).
// La IA NUNCA cuelga el bot; sin clave, nada cambia. Datos 100% sinteticos.

const CHAT = 9090;

/** Fake del ClaudeNluClient: devuelve un JSON crudo valido (como el modelo real). */
class FakeNluClient {
  constructor(private readonly json: string) {}
  async complete(_prompt: unknown, _signal?: AbortSignal): Promise<string> {
    return this.json;
  }
}

const BUSCAR_JSON = JSON.stringify({
  intencion: "buscar",
  dominio: "persona",
  entidades: { nombre: "Rocio", zona: "La Guaira" },
  confianza: 0.9,
});

/** Deps del orquestador con IA opcional. */
function makeDeps(
  backend: FakeBackend,
  ai?: UpdateDeps["ai"],
): { deps: UpdateDeps; transport: FakeTransport; sessions: InMemorySessionStore } {
  const transport = new FakeTransport();
  const sessions = new InMemorySessionStore();
  return {
    deps: { transport, backend, sessions, ...(ai !== undefined ? { ai } : {}) },
    transport,
    sessions,
  };
}

describe("cold-start de IA (idle + texto libre)", () => {
  it("CON cliente IA: arranca unified_entry y propone (revision humana), sin buscar todavia", async () => {
    const backend = new FakeBackend();
    const client = new FakeNluClient(BUSCAR_JSON);
    const { deps, transport, sessions } = makeDeps(backend, {
      client: client as unknown as NonNullable<UpdateDeps["ai"]>["client"],
    });

    await handleUpdate(textUpdate(CHAT, "Rocio 47 La Guaira"), deps);

    // Entro al flujo unificado y mostro la propuesta para confirmar (principio #4).
    const state = sessions.get(CHAT) as unknown as { flow: string; step: string };
    expect(state.flow).toBe("unified_entry");
    expect(state.step).toBe("ai_confirming");
    expect(transport.allText()).toMatch(/correcto|si o no/i);
    // Aun NO busca: espera el Si del usuario.
    expect(backend.searchCalls).toHaveLength(0);
    // Sin PII de contacto.
    expect(transport.allText()).not.toMatch(/\d{10,}/);
  });

  it("SIN cliente IA: idle + texto libre muestra el menu clasico (comportamiento de hoy)", async () => {
    const backend = new FakeBackend();
    const { deps, transport, sessions } = makeDeps(backend); // sin ai

    await handleUpdate(textUpdate(CHAT, "Rocio 47 La Guaira"), deps);

    // No arranco el flujo unificado: la maquina respondio (menu), como siempre.
    const state = sessions.get(CHAT) as unknown as { flow: string } | undefined;
    expect(state?.flow).not.toBe("unified_entry");
    expect(backend.searchCalls).toHaveLength(0);
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("CON cliente IA: un COMANDO en idle NO arranca el cold-start (va a la maquina)", async () => {
    const backend = new FakeBackend();
    const client = new FakeNluClient(BUSCAR_JSON);
    const { deps, sessions } = makeDeps(backend, {
      client: client as unknown as NonNullable<UpdateDeps["ai"]>["client"],
    });

    await handleUpdate(textUpdate(CHAT, "/ayuda"), deps);

    // /ayuda es comando: no dispara cold-start, la sesion NO queda en unified_entry.
    const state = sessions.get(CHAT) as unknown as { flow: string } | undefined;
    expect(state?.flow).not.toBe("unified_entry");
    expect(backend.searchCalls).toHaveLength(0);
  });
});
