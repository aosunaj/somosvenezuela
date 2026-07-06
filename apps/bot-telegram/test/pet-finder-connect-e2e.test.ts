import { describe, expect, it } from "vitest";
import { BUTTON } from "core";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport, publicPetFixture, textUpdate } from "./fakes.js";

// End-to-end (Slice 2 de mascotas): la rama ENCONTRADOR del flujo "pregunta primero"
// para MASCOTAS —"Marcar mascota como encontrada" -> "Yo la encontré" -> busqueda de
// mascotas -> elijo— debe llamar a backend.connectFoundPet exactamente una vez con el
// petId y el canal, mostrar la copy segun el status, y NUNCA tocar datos de PERSONA ni
// filtrar telefono/contact_id. Espeja found-report-e2e.test.ts (rama persona).
//
// Datos sinteticos — sin PII real (guardrail #1).

const CHAT = 7373;
const SYNTH_ID = "11111111-1111-4111-8111-111111111111";

function makeDeps(backend: FakeBackend): {
  deps: UpdateDeps;
  transport: FakeTransport;
  sessions: InMemorySessionStore;
} {
  const transport = new FakeTransport();
  const sessions = new InMemorySessionStore();
  return { deps: { transport, backend, sessions }, transport, sessions };
}

/** Envia una secuencia de textos como updates al mismo chat. */
async function send(deps: UpdateDeps, ...texts: string[]): Promise<void> {
  let updateId = 1;
  for (const text of texts) {
    await handleUpdate(textUpdate(CHAT, text, updateId++), deps);
  }
}

/** Recorre rescatadoMascota -> "Yo la encontré" -> query -> elige "1". */
async function walkFinderUntilPick(deps: UpdateDeps, query: string): Promise<void> {
  await send(
    deps,
    BUTTON.rescatadoMascota, // pregunta el rol de mascota
    BUTTON.roleFinderPet, // "Yo la encontré" -> busqueda de mascotas (intent found)
    query, // que mascota encontraste -> dispara la busqueda
    "1", // elige la primera -> emite connect_found_pet
  );
}

describe("rama ENCONTRADOR de mascota end-to-end: rol -> busca -> elige -> conecta", () => {
  it("elegir llama a connectFoundPet UNA vez con petId y canal (sin tocar persona)", async () => {
    const backend = new FakeBackend({
      petResults: [publicPetFixture({ id: SYNTH_ID, nombre: "Firulais" })],
      connectFoundPetStatus: "requested",
    });
    const { deps, transport, sessions } = makeDeps(backend);

    await walkFinderUntilPick(deps, "Firulais");

    expect(backend.connectFoundPetCalls).toHaveLength(1);
    expect(backend.connectFoundPetCalls[0]?.petId).toBe(SYNTH_ID);
    expect(backend.connectFoundPetCalls[0]?.channel).toEqual({
      plataforma: "telegram",
      chatId: String(CHAT),
    });
    // NUNCA toca datos de persona.
    expect(backend.searchCalls).toHaveLength(0);
    expect(backend.reportRescatadoCalls).toHaveLength(0);
    expect(backend.markFoundCalls).toHaveLength(0);
    expect(backend.markPetFoundCalls).toHaveLength(0);
    // Copy de exito (pide permiso al dueno) y vuelta a idle.
    expect(transport.allText().toLowerCase()).toContain("permiso");
    expect(sessions.get(CHAT)).toEqual({ flow: "idle" });
  });

  it("muestra la copy correspondiente para cada status devuelto por el backend", async () => {
    const cases = [
      { status: "requested" as const, fragment: /permiso/i },
      { status: "unavailable" as const, fragment: /no pudimos contactar/i },
      { status: "failed" as const, fragment: /no pudimos completar/i },
    ];
    for (const { status, fragment } of cases) {
      const backend = new FakeBackend({
        petResults: [publicPetFixture({ id: SYNTH_ID, nombre: "Firulais" })],
        connectFoundPetStatus: status,
      });
      const { deps, transport } = makeDeps(backend);
      await walkFinderUntilPick(deps, "Firulais");
      expect(transport.allText(), status).toMatch(fragment);
    }
  });

  it("si el backend lanza, muestra un mensaje de fallo amable (no crashea)", async () => {
    const backend = new FakeBackend({
      petResults: [publicPetFixture({ id: SYNTH_ID, nombre: "Firulais" })],
      failConnectFoundPet: true,
    });
    const { deps, transport } = makeDeps(backend);

    await walkFinderUntilPick(deps, "Firulais");
    await expect(walkFinderUntilPick(deps, "Firulais")).resolves.toBeUndefined();

    expect(backend.connectFoundPetCalls.length).toBeGreaterThanOrEqual(1);
    expect(transport.allText().toLowerCase()).toContain("no pudimos");
  });

  it("sin resultados: mensaje honesto y NUNCA llama a connectFoundPet", async () => {
    const backend = new FakeBackend({ petResults: [] });
    const { deps, transport } = makeDeps(backend);

    await send(deps, BUTTON.rescatadoMascota, BUTTON.roleFinderPet, "ninguna");

    expect(backend.connectFoundPetCalls).toHaveLength(0);
    expect(transport.allText().toLowerCase()).toContain("no encontramos");
  });

  it("Cancelar antes de elegir NUNCA llama a connectFoundPet", async () => {
    const backend = new FakeBackend({
      petResults: [publicPetFixture({ nombre: "Firulais" })],
    });
    const { deps } = makeDeps(backend);

    await send(deps, BUTTON.rescatadoMascota, BUTTON.roleFinderPet, "Firulais", BUTTON.cancelar);

    expect(backend.connectFoundPetCalls).toHaveLength(0);
  });

  it("NUNCA filtra telefono ni contact_id en ninguna reply de la conversacion", async () => {
    const backend = new FakeBackend({
      petResults: [publicPetFixture({ id: SYNTH_ID, nombre: "Firulais" })],
      connectFoundPetStatus: "requested",
    });
    const { deps, transport } = makeDeps(backend);

    await walkFinderUntilPick(deps, "Firulais");

    const all = transport.allText().toLowerCase();
    expect(all).not.toContain("telefono");
    expect(all).not.toContain("contact_id");
    expect(all).not.toMatch(/\d{9,}/);
  });
});
