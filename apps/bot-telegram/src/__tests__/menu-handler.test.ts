import { describe, expect, it } from "vitest";
import {
  handleMenuCallbackQuery,
  MENU_CALLBACK_PREFIX,
  type MenuCallbackDeps,
} from "../handlers/menu.js";

// Tests TDD para el handler del menu inline del bot Telegram (Slice M / Fase B).
// Contrato:
//  - Persona / Mascota: inician el flujo unificado (envian un prompt por el transporte).
//  - El resto (rescatado/puntos/necesidades/borrar/ayuda): delegan en runMachineCommand,
//    que en produccion ejecuta el comando por el mismo pipeline que el texto (con efectos).
//  - TODO callback_query recibe answerCallbackQuery, aunque sea desconocido.
// Datos sinteticos — sin PII real.

const CHAT_ID = 12345;
const CALLBACK_QUERY_ID = "test-callback-123";

/** Construye un Update de Telegram simulado que contiene un callback_query. */
function makeCallbackQuery(callbackData: string): unknown {
  return {
    update_id: 1,
    callback_query: {
      id: CALLBACK_QUERY_ID,
      from: { id: 999, is_bot: false, first_name: "Test" },
      message: {
        message_id: 1,
        chat: { id: CHAT_ID, type: "private" },
      },
      data: callbackData,
    },
  };
}

/** Fake transport para capturar mensajes enviados y ACKs de callback. */
class FakeTransport {
  readonly sent: Array<{ chatId: number; text: string; buttons?: unknown }> = [];
  readonly inlineSent: Array<{ chatId: number; text: string }> = [];
  answerCallbackQueryCalls: string[] = [];

  async sendMessage(chatId: number, text: string, buttons?: unknown): Promise<void> {
    this.sent.push({ chatId, text, buttons });
  }

  async sendInlineKeyboard(chatId: number, text: string): Promise<void> {
    this.sent.push({ chatId, text });
    this.inlineSent.push({ chatId, text });
  }

  async answerCallbackQuery(callbackQueryId: string): Promise<void> {
    this.answerCallbackQueryCalls.push(callbackQueryId);
  }

  allText(): string {
    return this.sent.map((m) => m.text).join("\n");
  }
}

/** Fake session store. */
class FakeSessionStore {
  private sessions = new Map<number, unknown>();
  get(chatId: number): unknown | undefined {
    return this.sessions.get(chatId);
  }
  set(chatId: number, state: unknown): void {
    this.sessions.set(chatId, state);
  }
}

interface RunCall {
  readonly chatId: number;
  readonly command: string;
}

/** Arma deps + captura de las llamadas a runMachineCommand. */
function makeDeps(
  transport: FakeTransport,
  sessions: FakeSessionStore,
): { deps: MenuCallbackDeps; runCalls: RunCall[] } {
  const runCalls: RunCall[] = [];
  const deps: MenuCallbackDeps = {
    transport: transport as unknown as MenuCallbackDeps["transport"],
    sessions: sessions as unknown as MenuCallbackDeps["sessions"],
    runMachineCommand: async (chatId: number, command: string) => {
      runCalls.push({ chatId, command });
    },
  };
  return { deps, runCalls };
}

function setup(): {
  transport: FakeTransport;
  sessions: FakeSessionStore;
  deps: MenuCallbackDeps;
  runCalls: RunCall[];
} {
  const transport = new FakeTransport();
  const sessions = new FakeSessionStore();
  const { deps, runCalls } = makeDeps(transport, sessions);
  return { transport, sessions, deps, runCalls };
}

describe("handleMenuCallbackQuery", () => {
  it("retorna false para callbackData que no es del menu, pero SI acusa el callback", async () => {
    const { transport, deps } = setup();

    const result = await handleMenuCallbackQuery(makeCallbackQuery("other:action"), deps);

    expect(result).toBe(false);
    expect(transport.sent).toHaveLength(0);
    // Aun asi el spinner del boton se apaga (garantia B2).
    expect(transport.answerCallbackQueryCalls).toContain(CALLBACK_QUERY_ID);
  });

  it("retorna false para callbackData vacio", async () => {
    const { deps } = setup();

    const result = await handleMenuCallbackQuery(makeCallbackQuery(""), deps);
    expect(result).toBe(false);
  });

  it("retorna false cuando el update no es un callback_query", async () => {
    const { deps } = setup();

    const result = await handleMenuCallbackQuery(
      { update_id: 1, message: { chat: { id: CHAT_ID }, text: "hola" } },
      deps,
    );
    expect(result).toBe(false);
  });

  it("menu:search_register_person inicia el flujo unificado de persona", async () => {
    const { transport, deps } = setup();

    const result = await handleMenuCallbackQuery(
      makeCallbackQuery(`${MENU_CALLBACK_PREFIX}search_register_person`),
      deps,
    );
    expect(result).toBe(true);
    expect(transport.sent.length).toBeGreaterThan(0);
    expect(transport.answerCallbackQueryCalls).toContain(CALLBACK_QUERY_ID);
  });

  it("menu:search_register_pet inicia flujo de mascota", async () => {
    const { transport, deps } = setup();

    const result = await handleMenuCallbackQuery(
      makeCallbackQuery(`${MENU_CALLBACK_PREFIX}search_register_pet`),
      deps,
    );
    expect(result).toBe(true);
    expect(transport.allText()).toMatch(/mascota/i);
  });

  it("menu:meeting_points ejecuta /puntos por la maquina", async () => {
    const { deps, runCalls } = setup();

    const result = await handleMenuCallbackQuery(
      makeCallbackQuery(`${MENU_CALLBACK_PREFIX}meeting_points`),
      deps,
    );
    expect(result).toBe(true);
    expect(runCalls).toEqual([{ chatId: CHAT_ID, command: "/puntos" }]);
  });

  it("menu:needs ejecuta /necesidades por la maquina", async () => {
    const { deps, runCalls } = setup();

    const result = await handleMenuCallbackQuery(
      makeCallbackQuery(`${MENU_CALLBACK_PREFIX}needs`),
      deps,
    );
    expect(result).toBe(true);
    expect(runCalls).toEqual([{ chatId: CHAT_ID, command: "/necesidades" }]);
  });

  it("menu:delete_record ejecuta /borrar por la maquina", async () => {
    const { deps, runCalls } = setup();

    const result = await handleMenuCallbackQuery(
      makeCallbackQuery(`${MENU_CALLBACK_PREFIX}delete_record`),
      deps,
    );
    expect(result).toBe(true);
    expect(runCalls).toEqual([{ chatId: CHAT_ID, command: "/borrar" }]);
  });

  it("menu:help ejecuta /ayuda por la maquina", async () => {
    const { deps, runCalls } = setup();

    const result = await handleMenuCallbackQuery(
      makeCallbackQuery(`${MENU_CALLBACK_PREFIX}help`),
      deps,
    );
    expect(result).toBe(true);
    expect(runCalls).toEqual([{ chatId: CHAT_ID, command: "/ayuda" }]);
  });

  it("menu:person_rescued ejecuta /rescatado por la maquina", async () => {
    const { deps, runCalls } = setup();

    const result = await handleMenuCallbackQuery(
      makeCallbackQuery(`${MENU_CALLBACK_PREFIX}person_rescued`),
      deps,
    );
    expect(result).toBe(true);
    expect(runCalls).toEqual([{ chatId: CHAT_ID, command: "/rescatado" }]);
  });

  // Bug corregido (Fase D): antes PET_RESCUED compartia el case con PERSON_RESCUED y
  // despachaba /rescatado, marcando una PERSONA cuando el usuario tocaba "Mascota
  // rescatada". Ahora responde un aviso "proximamente" y NUNCA toca datos de persona.
  it("menu:pet_rescued responde 'proximamente' y NUNCA ejecuta /rescatado", async () => {
    const { transport, deps, runCalls } = setup();

    const result = await handleMenuCallbackQuery(
      makeCallbackQuery(`${MENU_CALLBACK_PREFIX}pet_rescued`),
      deps,
    );
    expect(result).toBe(true);
    expect(runCalls).toEqual([]);
    expect(transport.allText().toLowerCase()).toMatch(/pronto|proximamente/);
  });

  it("MENU_CALLBACK_PREFIX debe ser 'menu:'", () => {
    expect(MENU_CALLBACK_PREFIX).toBe("menu:");
  });

  it("no expone PII en las respuestas directas del menu (persona/mascota)", async () => {
    const { transport, deps } = setup();

    for (const entry of ["search_register_person", "search_register_pet"]) {
      await handleMenuCallbackQuery(
        makeCallbackQuery(`${MENU_CALLBACK_PREFIX}${entry}`),
        deps,
      );
    }
    // No debe contener numeros de telefono de 10+ digitos.
    expect(transport.allText()).not.toMatch(/\d{10,}/);
  });
});
