import { describe, expect, it } from "vitest";
import { BUTTON } from "core";
import { ChatLock, UpdateDeduplicator } from "../src/update-guards.js";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeBackend, FakeTransport, textUpdate } from "./fakes.js";

// A3 — Anti-doble-registro: idempotencia por update_id (Telegram reintenta el mismo
// update tras un cold start) + lock por chatId (doble-tap de Confirmar). Un solo proceso.

const CHAT = 424;

interface Guards {
  readonly dedup?: UpdateDeduplicator;
  readonly locks?: ChatLock;
}

function makeGuardedDeps(
  backend: FakeBackend,
  guards: Guards,
): { deps: UpdateDeps; transport: FakeTransport; sessions: InMemorySessionStore } {
  const transport = new FakeTransport();
  const sessions = new InMemorySessionStore();
  const deps: UpdateDeps = {
    transport,
    backend,
    sessions,
    ...(guards.dedup !== undefined ? { dedup: guards.dedup } : {}),
    ...(guards.locks !== undefined ? { locks: guards.locks } : {}),
  };
  return { deps, transport, sessions };
}

/** Pasos del registro hasta (sin incluir) la confirmacion: deja el estado en 'confirm'. */
const REGISTER_UP_TO_CONFIRM: readonly string[] = [
  BUTTON.registrar,
  "Persona Sintetica", // nombre
  BUTTON.omitir, // apellidos
  BUTTON.omitir, // edad
  BUTTON.omitir, // zona
  BUTTON.omitir, // descripcion -> queda en confirm
];

async function drive(deps: UpdateDeps, texts: readonly string[]): Promise<void> {
  let updateId = 1;
  for (const text of texts) {
    await handleUpdate(textUpdate(CHAT, text, updateId++), deps);
  }
}

describe("UpdateDeduplicator", () => {
  it("marca un update_id nuevo y descarta el repetido", () => {
    const dedup = new UpdateDeduplicator();
    expect(dedup.markIfNew(1)).toBe(true);
    expect(dedup.markIfNew(1)).toBe(false);
    expect(dedup.markIfNew(2)).toBe(true);
  });

  it("vuelve a aceptar un update_id tras vencer su TTL", () => {
    const dedup = new UpdateDeduplicator(1000);
    const t0 = 10_000;
    expect(dedup.markIfNew(1, t0)).toBe(true);
    expect(dedup.markIfNew(1, t0 + 500)).toBe(false); // dentro del TTL
    expect(dedup.markIfNew(1, t0 + 2000)).toBe(true); // TTL vencido
  });
});

describe("ChatLock", () => {
  it("serializa tareas del mismo chat (no se solapan)", async () => {
    const lock = new ChatLock();
    const order: string[] = [];
    let release1 = (): void => {};
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });

    const t1 = lock.run(1, async () => {
      order.push("t1-start");
      await gate1;
      order.push("t1-end");
    });
    const t2 = lock.run(1, async () => {
      order.push("t2-start");
    });

    await Promise.resolve();
    expect(order).toEqual(["t1-start"]); // t2 aun no empezo
    release1();
    await Promise.all([t1, t2]);
    expect(order).toEqual(["t1-start", "t1-end", "t2-start"]);
  });

  it("no bloquea entre chats distintos", async () => {
    const lock = new ChatLock();
    const order: string[] = [];
    let release1 = (): void => {};
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    const a = lock.run(1, async () => {
      order.push("a-start");
      await gate1;
      order.push("a-end");
    });
    const b = lock.run(2, async () => {
      order.push("b");
    });

    await b; // chat 2 termina sin esperar al chat 1 bloqueado
    expect(order).toContain("b");
    expect(order).not.toContain("a-end");
    release1();
    await a;
  });
});

describe("idempotencia por update_id (integracion)", () => {
  it("descarta un update con update_id repetido sin reprocesar efectos", async () => {
    const { deps, transport } = makeGuardedDeps(new FakeBackend(), {
      dedup: new UpdateDeduplicator(),
    });

    await handleUpdate(textUpdate(CHAT, "hola", 7), deps);
    const afterFirst = transport.sent.length;
    expect(afterFirst).toBeGreaterThan(0);

    // Mismo update_id: se descarta, no vuelve a responder.
    await handleUpdate(textUpdate(CHAT, "hola", 7), deps);
    expect(transport.sent.length).toBe(afterFirst);
  });
});

describe("lock por chatId (integracion)", () => {
  it("dos Confirmar concurrentes del mismo chat ejecutan un solo create", async () => {
    const backend = new FakeBackend();
    const { deps } = makeGuardedDeps(backend, { locks: new ChatLock() });
    await drive(deps, REGISTER_UP_TO_CONFIRM);

    await Promise.all([
      handleUpdate(textUpdate(CHAT, BUTTON.confirmar, 100), deps),
      handleUpdate(textUpdate(CHAT, BUTTON.confirmar, 101), deps),
    ]);

    expect(backend.registerCalls).toHaveLength(1);
  });

  it("sin lock, dos Confirmar concurrentes pueden duplicar el create (demuestra el riesgo)", async () => {
    const backend = new FakeBackend();
    const { deps } = makeGuardedDeps(backend, {}); // sin lock
    await drive(deps, REGISTER_UP_TO_CONFIRM);

    await Promise.all([
      handleUpdate(textUpdate(CHAT, BUTTON.confirmar, 100), deps),
      handleUpdate(textUpdate(CHAT, BUTTON.confirmar, 101), deps),
    ]);

    expect(backend.registerCalls.length).toBeGreaterThan(1);
  });
});
