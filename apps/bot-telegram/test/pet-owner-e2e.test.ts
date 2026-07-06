import { describe, expect, it } from "vitest";
import { BUTTON } from "core";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport, ownedPetFixture, textUpdate } from "./fakes.js";

// End-to-end (Slice 1 de mascotas): la rama DUENO del flujo "pregunta primero" para
// MASCOTAS —"Marcar mascota como encontrada" -> "Yo la registré" -> lista mis mascotas
// -> elijo -> confirmo— debe llamar a backend.markPetFoundByChannel exactamente una vez
// con el petId y el canal, y NUNCA tocar datos de PERSONA. La rama ENCONTRADOR muestra
// el stub honesto y NUNCA enruta a la busqueda de personas.
//
// Datos sinteticos — sin PII real (guardrail #1).

const CHAT = 4242;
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

describe("rama DUENO de mascota end-to-end: pregunta rol -> lista -> elige -> confirma", () => {
  it("confirmar llama a markPetFoundByChannel UNA vez con petId y canal (sin tocar persona)", async () => {
    const backend = new FakeBackend({ myPetsResults: [ownedPetFixture()] });
    const { deps, transport, sessions } = makeDeps(backend);

    await send(deps, BUTTON.rescatadoMascota, BUTTON.roleOwnerPet, "1", BUTTON.confirmar);

    expect(backend.listMyPetsCalls).toHaveLength(1);
    expect(backend.markPetFoundCalls).toHaveLength(1);
    expect(backend.markPetFoundCalls[0]?.petId).toBe(SYNTH_ID);
    expect(backend.markPetFoundCalls[0]?.channel).toEqual({
      plataforma: "telegram",
      chatId: String(CHAT),
    });
    // Nunca toca datos de persona.
    expect(backend.listMyPersonsCalls).toHaveLength(0);
    expect(backend.markFoundCalls).toHaveLength(0);

    expect(transport.allText().toLowerCase()).toContain("encontrada con vida");
    expect(sessions.get(CHAT)).toEqual({ flow: "idle" });
  });

  it("sin mascotas propias avisa y no llama a marcado", async () => {
    const backend = new FakeBackend({ myPetsResults: [] });
    const { deps, transport } = makeDeps(backend);

    await send(deps, BUTTON.rescatadoMascota, BUTTON.roleOwnerPet);

    expect(backend.listMyPetsCalls).toHaveLength(1);
    expect(backend.markPetFoundCalls).toHaveLength(0);
    expect(transport.allText().toLowerCase()).toContain("no encontramos mascotas");
  });

  it("ante un 403 (no es el dueno) responde el fallo amable sin revelar la causa", async () => {
    const backend = new FakeBackend({ myPetsResults: [ownedPetFixture()], markPetFoundNotOwner: true });
    const { deps, transport } = makeDeps(backend);

    await send(deps, BUTTON.rescatadoMascota, BUTTON.roleOwnerPet, "1", BUTTON.confirmar);

    expect(backend.markPetFoundCalls).toHaveLength(1);
    const conversation = transport.allText();
    expect(conversation).toContain("No pudimos marcar la mascota");
    expect(conversation).not.toContain("403");
    expect(conversation).not.toContain("dueno");
  });

  it("no crashea si el marcado falla por un error transitorio del backend", async () => {
    const backend = new FakeBackend({ myPetsResults: [ownedPetFixture()], failMarkPetFound: true });
    const { deps, transport } = makeDeps(backend);

    await expect(
      send(deps, BUTTON.rescatadoMascota, BUTTON.roleOwnerPet, "1", BUTTON.confirmar),
    ).resolves.toBeUndefined();

    expect(backend.markPetFoundCalls).toHaveLength(1);
    expect(transport.allText()).toContain("No pudimos marcar la mascota");
  });
});

describe("rama ENCONTRADOR de mascota end-to-end (Slice 2): busca mascotas, NUNCA personas", () => {
  it("'Yo la encontré' entra a la busqueda de MASCOTAS y NUNCA busca ni reporta a una persona", async () => {
    const backend = new FakeBackend({ petResults: [] });
    const { deps, transport } = makeDeps(backend);

    await send(deps, BUTTON.rescatadoMascota, BUTTON.roleFinderPet, "Firulais");

    // Busca MASCOTAS (no personas) y jamas reporta/marca a una persona (trap latente).
    expect(backend.petSearchCalls).toHaveLength(1);
    expect(backend.searchCalls).toHaveLength(0);
    expect(backend.reportRescatadoCalls).toHaveLength(0);
    expect(backend.markFoundCalls).toHaveLength(0);
    // Sin resultados aun no conecta: mensaje honesto.
    expect(transport.allText().toLowerCase()).toContain("no encontramos");
    expect(backend.connectFoundPetCalls).toHaveLength(0);
  });
});
