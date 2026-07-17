import { describe, expect, it } from "vitest";
import { BUTTON } from "core";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport, publicPersonFixture, textUpdate } from "./fakes.js";

// [TDD] End-to-end (Fase D, unit 7): la rama ENCONTRADOR del flujo "pregunta primero"
// —person_rescued -> "Yo lo encontré" -> busqueda guiada -> elijo -> confirmo—
// debe llamar a backend.reportRescatado exactamente una vez, mostrar la copy de
// exito/fallo correspondiente, y NUNCA filtrar telefono/contact_id en ninguna reply.
//
// Datos sinteticos — sin PII real (guardrail #1).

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

/** Envia una secuencia de textos como updates al mismo chat. */
async function send(deps: UpdateDeps, ...texts: string[]): Promise<void> {
  let updateId = 1;
  for (const text of texts) {
    await handleUpdate(textUpdate(CHAT, text, updateId++), deps);
  }
}

/** Recorre /rescatado -> "Yo lo encontré" -> busqueda guiada por nombre -> elige "1". */
async function walkFinderUntilPick(deps: UpdateDeps, query: string): Promise<void> {
  await send(
    deps,
    BUTTON.rescatado, // pregunta el rol
    BUTTON.roleFinder, // "Yo lo encontré" -> entra a la busqueda guiada (intent found)
    query, // nombre
    BUTTON.omitir, // apellidos
    BUTTON.omitir, // edad
    BUTTON.omitir, // zona
    BUTTON.omitir, // senas
    "no", // ¿es menor? -> dispara la busqueda
    "1", // elige el primer resultado -> confirm_found
  );
}

describe("rama ENCONTRADOR end-to-end: person_rescued -> busqueda -> elegir -> confirmar", () => {
  it("confirmar llama a backend.reportRescatado UNA vez con personId y canal (sin searchId)", async () => {
    const backend = new FakeBackend({
      searchResults: [publicPersonFixture({ nombre: "Jose Sintetico" })],
      reportRescatadoStatus: "queued",
    });
    const { deps, transport } = makeDeps(backend);

    await walkFinderUntilPick(deps, "Jose");
    await send(deps, BUTTON.confirmar);

    expect(backend.reportRescatadoCalls).toHaveLength(1);
    expect(backend.reportRescatadoCalls[0]?.channel).toEqual({
      plataforma: "telegram",
      chatId: String(CHAT),
    });
    // Mensaje de exito (reusa el tono de RESCATADO_QUEUED).
    expect(transport.allText()).toMatch(/notificamos/i);
  });

  it("muestra la copy correspondiente para cada status devuelto por el backend", async () => {
    const cases = [
      { status: "queued" as const, fragment: /notificamos/i },
      // Copy HONESTA: sin "equipo" ni promesas de contacto; deriva a emergencias.
      { status: "human_review" as const, fragment: /servicios de emergencia/i },
      { status: "consent_pending" as const, fragment: /en curso/i },
      // Split de la antigua cola de operador en dos mensajes honestos y distintos.
      { status: "self_registered" as const, fragment: /registraste/i },
      { status: "owner_unreachable" as const, fragment: /no pudimos contactar/i },
    ];
    for (const { status, fragment } of cases) {
      const backend = new FakeBackend({
        searchResults: [publicPersonFixture({ nombre: "Jose Sintetico" })],
        reportRescatadoStatus: status,
      });
      const { deps, transport } = makeDeps(backend);
      await walkFinderUntilPick(deps, "Jose");
      await send(deps, BUTTON.confirmar);
      expect(transport.allText(), status).toMatch(fragment);
    }
  });

  it("si el backend lanza, muestra un mensaje de fallo amable (no crashea)", async () => {
    const backend = new FakeBackend({
      searchResults: [publicPersonFixture({ nombre: "Jose Sintetico" })],
      failReportRescatado: true,
    });
    const { deps, transport } = makeDeps(backend);

    await walkFinderUntilPick(deps, "Jose");
    await expect(send(deps, BUTTON.confirmar)).resolves.toBeUndefined();

    expect(backend.reportRescatadoCalls).toHaveLength(1);
    expect(transport.allText().toLowerCase()).toContain("no pudimos");
  });

  it("cancelar antes de confirmar NUNCA llama a reportRescatado", async () => {
    const backend = new FakeBackend({
      searchResults: [publicPersonFixture({ nombre: "Jose Sintetico" })],
    });
    const { deps } = makeDeps(backend);

    await walkFinderUntilPick(deps, "Jose");
    await send(deps, BUTTON.cancelar);

    expect(backend.reportRescatadoCalls).toHaveLength(0);
  });

  it("NUNCA filtra telefono ni contact_id en ninguna reply de la conversacion", async () => {
    const backend = new FakeBackend({
      searchResults: [publicPersonFixture({ nombre: "Jose Sintetico" })],
      reportRescatadoStatus: "queued",
    });
    const { deps, transport } = makeDeps(backend);

    await walkFinderUntilPick(deps, "Jose");
    await send(deps, BUTTON.confirmar);

    const all = transport.allText().toLowerCase();
    expect(all).not.toContain("telefono");
    expect(all).not.toContain("contact_id");
    expect(all).not.toMatch(/\d{9,}/);
  });

  it("la rama DUENO sigue sin llamar a reportRescatado (regresion)", async () => {
    const backend = new FakeBackend();
    const { deps } = makeDeps(backend);

    await send(deps, BUTTON.rescatado, BUTTON.roleOwner);

    expect(backend.reportRescatadoCalls).toHaveLength(0);
  });
});
