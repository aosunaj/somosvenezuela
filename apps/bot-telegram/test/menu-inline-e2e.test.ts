import { describe, expect, it } from "vitest";
import { WELCOME } from "core";
import { menuInlineButtons } from "core/menu";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import {
  FakeBackend,
  FakeTransport,
  ownedPersonFixture,
  publicNeedFixture,
  publicZoneFixture,
} from "./fakes.js";

// Tests end-to-end (Fase B) del menu inline M-1 a traves de handleUpdate:
// tocar un boton inline -> callback_query -> answerCallbackQuery -> arranca el flujo
// correcto y responde su primer paso. Cubre las 8 entradas + el /start que emite el menu.
// Datos sinteticos — sin PII real (guardrail #1).

const CHAT = 7777;

/** Update de Telegram con un callback_query (toque de boton inline del menu). */
function menuTap(callbackData: string, updateId = 1): unknown {
  return {
    update_id: updateId,
    callback_query: {
      id: `cbq-${updateId}`,
      from: { id: CHAT, is_bot: false, first_name: "Test" },
      message: { message_id: 1, chat: { id: CHAT, type: "private" } },
      data: callbackData,
    },
  };
}

/** Update de texto (para /start). */
function textUpdate(text: string, updateId = 1): unknown {
  return { update_id: updateId, message: { chat: { id: CHAT }, text } };
}

/** Backend con TODAS las lecturas pobladas: asi cada flujo produce respuesta real. */
function fullBackend(): FakeBackend {
  return new FakeBackend({
    myPersonsResults: [ownedPersonFixture()],
    zoneResults: [publicZoneFixture()],
    needResults: [publicNeedFixture()],
  });
}

function makeDeps(backend: FakeBackend): {
  deps: UpdateDeps;
  transport: FakeTransport;
  sessions: InMemorySessionStore;
  backend: FakeBackend;
} {
  const transport = new FakeTransport();
  const sessions = new InMemorySessionStore();
  return { deps: { transport, backend, sessions }, transport, sessions, backend };
}

const ALL_ENTRIES = [
  "menu:search_register_person",
  "menu:person_rescued",
  "menu:search_register_pet",
  "menu:pet_rescued",
  "menu:meeting_points",
  "menu:needs",
  "menu:delete_record",
  "menu:help",
] as const;

describe("/start emite el menu inline M-1", () => {
  it("responde con el saludo y los 8 botones inline (callback_data menu:*)", async () => {
    const { deps, transport } = makeDeps(fullBackend());

    await handleUpdate(textUpdate("/start"), deps);

    expect(transport.inlineSent).toHaveLength(1);
    const inline = transport.inlineSent[0]!;
    expect(inline.text).toBe(WELCOME);
    // Ocho filas (una por entrada), cada boton con su callback_data "menu:*".
    expect(inline.rows).toEqual(menuInlineButtons());
    expect(inline.rows).toHaveLength(8);
  });
});

describe("menu inline M-1 end-to-end: cada boton arranca su flujo y responde", () => {
  it("las 8 entradas producen AL MENOS una respuesta y acusan el callback", async () => {
    let updateId = 100;
    for (const data of ALL_ENTRIES) {
      const { deps, transport } = makeDeps(fullBackend());
      await handleUpdate(menuTap(data, updateId++), deps);
      // Nunca cero mensajes (la deuda de los 5 botones mudos queda cerrada).
      expect(transport.sent.length, `entrada ${data}`).toBeGreaterThan(0);
      // Y el spinner del boton se apaga.
      expect(transport.answeredCallbacks.length, `ack ${data}`).toBeGreaterThan(0);
    }
  });

  it("search_register_person arranca el flujo unificado de persona", async () => {
    const { deps, transport, sessions } = makeDeps(fullBackend());
    await handleUpdate(menuTap("menu:search_register_person"), deps);

    expect(transport.allText()).toMatch(/persona/i);
    expect(sessions.get(CHAT)).toMatchObject({ flow: "unified_entry", domain: "person" });
  });

  it("search_register_pet arranca el flujo unificado de mascota", async () => {
    const { deps, transport, sessions } = makeDeps(fullBackend());
    await handleUpdate(menuTap("menu:search_register_pet"), deps);

    expect(transport.allText()).toMatch(/mascota/i);
    expect(sessions.get(CHAT)).toMatchObject({ flow: "unified_entry", domain: "pet" });
  });

  it("meeting_points ejecuta list_zones y muestra las zonas", async () => {
    const { deps, transport, backend } = makeDeps(fullBackend());
    await handleUpdate(menuTap("menu:meeting_points"), deps);

    expect(backend.listZonesCalls).toBe(1);
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("needs ejecuta list_needs y muestra las necesidades", async () => {
    const { deps, transport, backend } = makeDeps(fullBackend());
    await handleUpdate(menuTap("menu:needs"), deps);

    expect(backend.listNeedsCalls).toBe(1);
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  it("delete_record lista mis registros por canal (list_my_persons)", async () => {
    const { deps, transport, backend } = makeDeps(fullBackend());
    await handleUpdate(menuTap("menu:delete_record"), deps);

    expect(backend.listMyPersonsCalls).toHaveLength(1);
    expect(transport.sent.length).toBeGreaterThan(0);
  });

  // Fase D "pregunta primero": person_rescued ahora pregunta el ROL antes de listar
  // (asking_role); list_my_persons llega recien tras elegir "Yo lo registré".
  it("person_rescued arranca el flujo mark_found (pregunta el rol primero)", async () => {
    const { deps, transport, backend } = makeDeps(fullBackend());
    await handleUpdate(menuTap("menu:person_rescued"), deps);

    expect(backend.listMyPersonsCalls).toHaveLength(0);
    expect(transport.sent.length).toBeGreaterThan(0);
    expect(transport.allText().toLowerCase()).toMatch(/registraste|encontraste/);
  });

  // Slice 1 de mascotas "pregunta primero": pet_rescued arranca el flujo mark_found_pet
  // (asking_role) por la maquina. NUNCA toca datos de PERSONA (ni list_my_persons ni
  // mark_found); al entrar solo pregunta el rol, aun sin listar mascotas.
  it("pet_rescued arranca el flujo mark_found_pet (pregunta el rol) y NO toca registros de persona", async () => {
    const { deps, transport, backend } = makeDeps(fullBackend());
    await handleUpdate(menuTap("menu:pet_rescued"), deps);

    expect(backend.listMyPersonsCalls).toHaveLength(0);
    expect(backend.markFoundCalls).toHaveLength(0);
    expect(backend.listMyPetsCalls).toHaveLength(0);
    expect(transport.sent.length).toBeGreaterThan(0);
    expect(transport.allText().toLowerCase()).toMatch(/registraste|encontraste/);
  });

  it("help muestra el mensaje de ayuda", async () => {
    const { deps, transport } = makeDeps(fullBackend());
    await handleUpdate(menuTap("menu:help"), deps);

    expect(transport.allText()).toContain("Puedo ayudarte");
  });

  it("no expone contacto (telefono) en ninguna respuesta del menu", async () => {
    // Las vistas del menu vienen de la maquina, que solo formatea vistas publicas: NUNCA
    // el campo `telefono` de nadie. Asertamos que la palabra no aparece (los ids internos
    // son UUID sinteticos, no PII de contacto — guardrail #1).
    let updateId = 200;
    for (const data of ALL_ENTRIES) {
      const { deps, transport } = makeDeps(fullBackend());
      await handleUpdate(menuTap(data, updateId++), deps);
      expect(transport.allText().toLowerCase(), `entrada ${data}`).not.toContain("telefono");
    }
  });
});
