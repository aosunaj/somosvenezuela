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

// FIX 3 (judgment-day, ALTO): un texto TRIVIAL (saludo, digitos cortos, "gracias"...)
// NO debe disparar el cold-start ni invocar la IA, aunque haya cliente configurado —
// el stack es 100% GRATUITO, no gastamos cuota en texto que evidentemente no describe
// a nadie. Un mensaje REAL si la invoca.
describe("FIX 3: texto trivial en idle NO invoca la IA (aunque haya cliente)", () => {
  /** Fake del ClaudeNluClient que CUENTA cuantas veces se invoca `complete`. */
  class CountingNluClient {
    calls = 0;
    constructor(private readonly json: string) {}
    async complete(_prompt: unknown, _signal?: AbortSignal): Promise<string> {
      this.calls += 1;
      return this.json;
    }
  }

  it.each(["hola", "1", "gracias", "ok", "si", "no"])(
    "texto trivial '%s': muestra el menu clasico y NO llama a la IA (0 invocaciones)",
    async (trivialText) => {
      const backend = new FakeBackend();
      const client = new CountingNluClient(BUSCAR_JSON);
      const { deps, transport, sessions } = makeDeps(backend, {
        client: client as unknown as NonNullable<UpdateDeps["ai"]>["client"],
      });

      await handleUpdate(textUpdate(CHAT, trivialText), deps);

      expect(client.calls).toBe(0);
      const state = sessions.get(CHAT) as unknown as { flow: string } | undefined;
      expect(state?.flow).not.toBe("unified_entry");
      expect(backend.searchCalls).toHaveLength(0);
      expect(transport.sent.length).toBeGreaterThan(0);
    },
  );

  it("un mensaje real ('busco a Rocío en La Guaira') SI invoca la IA (1 vez)", async () => {
    const backend = new FakeBackend();
    const client = new CountingNluClient(BUSCAR_JSON);
    const { deps, sessions } = makeDeps(backend, {
      client: client as unknown as NonNullable<UpdateDeps["ai"]>["client"],
    });

    await handleUpdate(textUpdate(CHAT, "busco a Rocío en La Guaira"), deps);

    expect(client.calls).toBe(1);
    const state = sessions.get(CHAT) as unknown as { flow: string; step: string };
    expect(state.flow).toBe("unified_entry");
  });
});

// FIX 4 (judgment-day, MEDIO): el cold-start ya NO fija dominio "person" a ciegas.
// Si la IA degrada (cliente que falla), la busqueda clasica debe caer en el dominio
// correcto segun palabras clave del mensaje ("perro" -> mascota).
describe("FIX 4: el cold-start detecta el dominio por palabras clave, no asume 'person'", () => {
  /** Fake del ClaudeNluClient que SIEMPRE falla (simula degradacion de la IA). */
  class FailingNluClient {
    async complete(_prompt: unknown, _signal?: AbortSignal): Promise<string> {
      throw new Error("fallo sintetico de la IA (degradacion)");
    }
  }

  it("'se perdió mi perro Firulais en Catia' con IA degradada busca en dominio MASCOTA", async () => {
    const backend = new FakeBackend();
    const client = new FailingNluClient();
    const { deps, sessions } = makeDeps(backend, {
      client: client as unknown as NonNullable<UpdateDeps["ai"]>["client"],
    });

    await handleUpdate(textUpdate(CHAT, "se perdió mi perro Firulais en Catia"), deps);

    // Busco en la tabla de MASCOTAS, nunca en la de personas.
    expect(backend.petSearchCalls).toHaveLength(1);
    expect(backend.searchCalls).toHaveLength(0);
    const state = sessions.get(CHAT) as unknown as { domain?: string };
    expect(state.domain).toBe("pet");
  });

  it("'busco a mi hermano' con IA degradada sigue buscando en dominio PERSONA", async () => {
    const backend = new FakeBackend();
    const client = new FailingNluClient();
    const { deps, sessions } = makeDeps(backend, {
      client: client as unknown as NonNullable<UpdateDeps["ai"]>["client"],
    });

    await handleUpdate(textUpdate(CHAT, "busco a mi hermano"), deps);

    expect(backend.searchCalls).toHaveLength(1);
    expect(backend.petSearchCalls).toHaveLength(0);
    const state = sessions.get(CHAT) as unknown as { domain?: string };
    expect(state.domain).toBe("person");
  });
});
