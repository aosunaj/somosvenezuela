import { describe, expect, it } from "vitest";
import {
  handleUnifiedEntryUpdate,
  type UnifiedEntryHandlerDeps,
} from "../handlers/unified-entry.js";

// Tests TDD para el handler del flujo unificado buscar/registrar (Slice U).
// Verifica la orquestacion del flujo: texto recibido → busqueda en backend →
// presentacion de candidatos → suscripcion al caso (B-1 dedup).
// Datos 100% sinteticos — sin PII real.

const CHAT_ID = 42000;
const SYNTH_CASE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/** Fake transport que captura mensajes enviados (texto y menu inline). */
class FakeTransport {
  readonly sent: Array<{ chatId: number; text: string; buttons?: unknown }> = [];
  /** Envios con teclado inline (el menu principal M-1 sale por aqui). */
  readonly inlineSent: Array<{ chatId: number; text: string; rows: unknown }> = [];

  async sendMessage(chatId: number, text: string, buttons?: unknown): Promise<void> {
    this.sent.push({ chatId, text, buttons });
  }

  async sendInlineKeyboard(chatId: number, text: string, rows: unknown): Promise<void> {
    // El menu inline TAMBIEN es un mensaje visible: lo reflejamos en `sent` para allText().
    this.sent.push({ chatId, text });
    this.inlineSent.push({ chatId, text, rows });
  }

  async answerCallbackQuery(_callbackQueryId: string, _text?: string): Promise<void> {
    // El ACK no es un mensaje al usuario: no cuenta como envio.
  }

  allText(): string {
    return this.sent.map((m) => m.text).join("\n");
  }
}

/** Candidato sintetico de busqueda (vista publica, sin PII de contacto). */
function syntheticCandidate(overrides: Record<string, unknown> = {}) {
  return {
    id: SYNTH_CASE_ID,
    nombre: "Persona Sintetica",
    apellidos: null,
    edad: 30,
    zona: "Zona Norte",
    descripcion: null,
    foto_url: null,
    estado: "desaparecida",
    fuente: "propia",
    verificacion: "sin_verificar",
    created_at: "2026-06-28T00:00:00.000Z",
    score: 0.9,
    ...overrides,
  };
}

/** Fake backend con busqueda configurable. */
class FakeBackend {
  searchPersonsResults: unknown[] = [];
  searchPetResults: unknown[] = [];
  subscribeInterestCalls: Array<{ caseId: string; domain: string }> = [];
  /** Queries recibidas (para asertar que se disparo o NO la busqueda, y con que texto). */
  readonly searchPersonsQueries: string[] = [];
  readonly searchPetsQueries: string[] = [];
  failSearch = false;
  failSubscribe = false;

  async searchPersonsUnified(query: string): Promise<unknown[]> {
    this.searchPersonsQueries.push(query);
    if (this.failSearch) throw new Error("search failed (synth)");
    return this.searchPersonsResults;
  }

  async searchPetsUnified(query: string): Promise<unknown[]> {
    this.searchPetsQueries.push(query);
    if (this.failSearch) throw new Error("search failed (synth)");
    return this.searchPetResults;
  }

  async subscribeToCase(caseId: string, domain: string): Promise<{ ok: boolean }> {
    this.subscribeInterestCalls.push({ caseId, domain });
    if (this.failSubscribe) return { ok: false };
    return { ok: true };
  }
}

/**
 * Fake del ClaudeNluClient (puerto de `ai`). Devuelve un JSON crudo (como el modelo
 * real), LANZA, o TARDA mas que el timeout — para probar la REGLA DE ORO: la IA nunca
 * cuelga el bot. NO llama a la API real.
 */
type NluBehavior =
  | { readonly kind: "json"; readonly json: string }
  | { readonly kind: "throw" }
  | { readonly kind: "hang"; readonly delayMs: number };

class FakeNluClient {
  constructor(private readonly behavior: NluBehavior) {}

  async complete(_prompt: unknown, _signal?: AbortSignal): Promise<string> {
    if (this.behavior.kind === "throw") throw new Error("nlu boom (synth)");
    if (this.behavior.kind === "hang") {
      await new Promise((resolve) => setTimeout(resolve, this.behavior.delayMs));
      return "{}";
    }
    return this.behavior.json;
  }
}

/** JSON de extraccion valido (como el que emitiria el modelo con structured outputs). */
function extractionJson(
  overrides: Partial<{
    intencion: string;
    dominio: string;
    entidades: Record<string, unknown>;
    confianza: number;
  }> = {},
): string {
  return JSON.stringify({
    intencion: overrides.intencion ?? "buscar",
    dominio: overrides.dominio ?? "persona",
    entidades: overrides.entidades ?? { nombre: "Maria", zona: "Caracas" },
    confianza: overrides.confianza ?? 0.9,
  });
}

/** Fake session store. */
class FakeSessionStore {
  private sessions = new Map<number, unknown>();
  get(chatId: number): unknown | undefined { return this.sessions.get(chatId); }
  set(chatId: number, state: unknown): void { this.sessions.set(chatId, state); }
}

/** Arma UnifiedEntryState inicial para personas. */
function personState() {
  return {
    flow: "unified_entry" as const,
    domain: "person" as const,
    step: "collecting" as const,
    draft: {},
  };
}

/** Arma UnifiedEntryState inicial para mascotas. */
function petState() {
  return {
    flow: "unified_entry" as const,
    domain: "pet" as const,
    step: "collecting" as const,
    draft: {},
  };
}

/** Update de texto de Telegram. */
function textUpdate(chatId: number, text: string): unknown {
  return {
    update_id: 1,
    message: { chat: { id: chatId }, text },
  };
}

function makeDeps(
  transport: FakeTransport,
  backend: FakeBackend,
  sessions: FakeSessionStore,
  ai?: UnifiedEntryHandlerDeps["ai"],
): UnifiedEntryHandlerDeps {
  return {
    transport: transport as unknown as UnifiedEntryHandlerDeps["transport"],
    backend: backend as unknown as UnifiedEntryHandlerDeps["backend"],
    sessions: sessions as unknown as UnifiedEntryHandlerDeps["sessions"],
    ...(ai !== undefined ? { ai } : {}),
  };
}

/** Construye las deps de IA del handler con un cliente fake. */
function aiDeps(
  client: FakeNluClient,
  overrides: { timeoutMs?: number; confidenceMin?: number } = {},
): UnifiedEntryHandlerDeps["ai"] {
  return {
    client: client as unknown as NonNullable<UnifiedEntryHandlerDeps["ai"]>["client"],
    ...(overrides.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
    ...(overrides.confidenceMin !== undefined ? { confidenceMin: overrides.confidenceMin } : {}),
  };
}

describe("handleUnifiedEntryUpdate", () => {
  it("retorna false si la sesion no esta en flujo unified_entry", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    const sessions = new FakeSessionStore();
    // No sesion = flujo idle (la maquina normal lo maneja)
    sessions.set(CHAT_ID, { flow: "idle" });
    const deps = makeDeps(transport, backend, sessions);

    const result = await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "hola"), deps);
    expect(result).toBe(false);
  });

  it("retorna false si el update no es un mensaje de texto", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const deps = makeDeps(transport, backend, sessions);

    // Update sin campo message
    const result = await handleUnifiedEntryUpdate({ update_id: 1 }, deps);
    expect(result).toBe(false);
  });

  it("retorna true y ejecuta busqueda cuando recibe texto en collecting", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    backend.searchPersonsResults = [syntheticCandidate()];
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const deps = makeDeps(transport, backend, sessions);

    const result = await handleUnifiedEntryUpdate(
      textUpdate(CHAT_ID, "Maria norte"),
      deps,
    );
    expect(result).toBe(true);
    // Debe enviar al menos un mensaje (la pregunta de confirmacion)
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("la respuesta de confirmacion no expone PII (sin telefono de 10+ digitos)", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    // El candidato sintetico NO debe tener ningun campo de contacto
    backend.searchPersonsResults = [
      syntheticCandidate({ contact_id: "must-not-appear", channel_id: "must-not-appear" }),
    ];
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const deps = makeDeps(transport, backend, sessions);

    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "Maria norte"), deps);
    const allText = transport.allText();
    expect(allText).not.toMatch(/\d{10,}/);
    expect(allText).not.toContain("must-not-appear");
  });

  it("cuando no hay resultados de busqueda, pregunta si quiere registrar", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    backend.searchPersonsResults = []; // sin coincidencias
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const deps = makeDeps(transport, backend, sessions);

    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "nombre imaginario"), deps);
    const allText = transport.allText();
    expect(allText).toMatch(/registrar|registro/i);
  });

  it("B-1 dedup: la suscripcion al caso NO menciona relay ni otro buscador", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    backend.searchPersonsResults = [syntheticCandidate()];
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const deps = makeDeps(transport, backend, sessions);

    // Primer paso: text -> busqueda -> candidato presentado
    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "Maria norte"), deps);

    // Segundo paso: confirmar "si"
    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "si"), deps);

    // Tercer paso: el backend llama a subscribeToCase
    expect(backend.subscribeInterestCalls.length).toBe(1);
    expect(backend.subscribeInterestCalls[0]!.caseId).toBe(SYNTH_CASE_ID);

    // La respuesta NO debe mencionar "otro buscador" ni "contacto del buscador"
    const allText = transport.allText();
    expect(allText).not.toMatch(/otro buscador|contacto del buscador|relay/i);
  });

  it("flujo completo mascota: texto → busqueda → confirma Si → suscripcion", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    const mascotaCandidate = syntheticCandidate({
      nombre: "Firulais Sintetico",
      tipo: "perro",
      raza: "mestizo",
    });
    backend.searchPetResults = [mascotaCandidate];
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, petState());
    const deps = makeDeps(transport, backend, sessions);

    // Texto libre sobre la mascota
    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "perro mestizo zona norte"), deps);
    // La respuesta debe mencionar mascota
    expect(transport.allText()).toMatch(/mascota/i);

    // Confirmar que es la misma mascota
    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "si"), deps);

    // Se llama subscribeToCase con el dominio "pet"
    expect(backend.subscribeInterestCalls.length).toBe(1);
    expect(backend.subscribeInterestCalls[0]!.caseId).toBe(SYNTH_CASE_ID);
  });

  it("no_match + confirmacion → transiciona al flujo register de la maquina", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    backend.searchPersonsResults = []; // sin coincidencias
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const deps = makeDeps(transport, backend, sessions);

    // Texto → sin resultados → pregunta si quiere registrar
    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "nombre que no existe"), deps);

    // Responde "si" → debe transicionar al flujo register
    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "si"), deps);

    // El nuevo estado debe ser el flujo register
    const newState = sessions.get(CHAT_ID) as { flow: string };
    expect(newState.flow).toBe("register");

    // Se debe pedir el nombre
    expect(transport.allText()).toMatch(/nombre/i);
  });
});

// ── Cableado de la IA (Fase C4): la IA NUNCA cuelga el bot ─────────────────────
describe("handleUnifiedEntryUpdate — capa de IA (NLU)", () => {
  it("con cliente IA valido, muestra la propuesta para confirmar (no busca todavia)", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const client = new FakeNluClient({ kind: "json", json: extractionJson() });
    const deps = makeDeps(transport, backend, sessions, aiDeps(client));

    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "busco a Maria en Caracas"), deps);

    // Mostro la propuesta con pregunta de confirmacion (principio #4) y sin PII.
    const allText = transport.allText();
    expect(allText).toMatch(/correcto|si o no/i);
    expect(allText).toContain("Maria");
    expect(allText).not.toMatch(/\d{10,}/);
    // No busco todavia: espera el Si del usuario.
    expect(backend.searchPersonsQueries).toHaveLength(0);
    // El estado quedo en ai_confirming.
    const state = sessions.get(CHAT_ID) as { step: string };
    expect(state.step).toBe("ai_confirming");
  });

  it("tras la propuesta, 'si' dispara la busqueda con la query de las entidades", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    backend.searchPersonsResults = [syntheticCandidate()];
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const client = new FakeNluClient({ kind: "json", json: extractionJson() });
    const deps = makeDeps(transport, backend, sessions, aiDeps(client));

    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "busco a Maria en Caracas"), deps);
    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "si"), deps);

    // Se ejecuto la busqueda con la query construida por la IA (nombre + zona).
    expect(backend.searchPersonsQueries).toHaveLength(1);
    expect(backend.searchPersonsQueries[0]).toContain("Maria");
    expect(backend.searchPersonsQueries[0]).toContain("Caracas");
    // Y presento el candidato.
    expect(transport.allText()).toMatch(/coincidencia|misma persona/i);
  });

  it("REGLA DE ORO: un cliente IA que LANZA cae a busqueda por keywords (nunca cuelga)", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    backend.searchPersonsResults = [syntheticCandidate()];
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const client = new FakeNluClient({ kind: "throw" });
    const deps = makeDeps(transport, backend, sessions, aiDeps(client));

    const result = await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "Maria norte"), deps);

    // El bot respondio (nunca colgado) y cayo al flujo clasico con el texto crudo.
    expect(result).toBe(true);
    expect(transport.sent.length).toBeGreaterThan(0);
    expect(backend.searchPersonsQueries).toContain("Maria norte");
    expect(transport.allText()).toMatch(/coincidencia|misma persona/i);
  });

  it("REGLA DE ORO: un cliente IA que TARDA mas que el timeout cae a keywords", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    backend.searchPersonsResults = []; // sin match -> ofrece registrar
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const client = new FakeNluClient({ kind: "hang", delayMs: 200 });
    const deps = makeDeps(transport, backend, sessions, aiDeps(client, { timeoutMs: 10 }));

    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "nombre imaginario"), deps);

    // Cayo a busqueda por keywords con el texto crudo -> sin match -> ofrece registrar.
    expect(backend.searchPersonsQueries).toContain("nombre imaginario");
    expect(transport.allText()).toMatch(/registrar|registro/i);
  });

  it("SIN cliente IA (ai ausente), el flujo clasico de busqueda queda IDENTICO", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    backend.searchPersonsResults = [syntheticCandidate()];
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const deps = makeDeps(transport, backend, sessions); // sin ai

    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "Maria norte"), deps);

    // Sin IA: busca directamente por keywords con el texto crudo (comportamiento de hoy).
    expect(backend.searchPersonsQueries).toContain("Maria norte");
    expect(transport.allText()).toMatch(/coincidencia|misma persona/i);
  });

  it("propuesta de registrar + 'si' arranca el flujo register de la maquina", async () => {
    const transport = new FakeTransport();
    const backend = new FakeBackend();
    const sessions = new FakeSessionStore();
    sessions.set(CHAT_ID, personState());
    const client = new FakeNluClient({
      kind: "json",
      json: extractionJson({ intencion: "registrar", entidades: { nombre: "Carlos" } }),
    });
    const deps = makeDeps(transport, backend, sessions, aiDeps(client));

    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "quiero registrar a Carlos"), deps);
    await handleUnifiedEntryUpdate(textUpdate(CHAT_ID, "si"), deps);

    const state = sessions.get(CHAT_ID) as { flow: string };
    expect(state.flow).toBe("register");
    expect(backend.searchPersonsQueries).toHaveLength(0);
  });
});
