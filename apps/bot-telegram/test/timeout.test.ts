import { describe, expect, it } from "vitest";
import { BUTTON } from "core";
import {
  DEFAULT_BACKEND_TIMEOUT_MS,
  fetchWithTimeout,
  resolveLongPollTimeoutMs,
  resolveTimeoutMs,
} from "../src/fetch-with-timeout.js";
import { HttpBackendClient } from "../src/http-backend-client.js";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeTransport, textUpdate } from "./fakes.js";

// Pruebas de A1 (blindaje "nunca colgado"): TODA llamada de red tiene timeout, y un
// timeout/error de red se traduce al MISMO camino que hoy produce ok:false/null, de
// modo que el usuario SIEMPRE recibe el mensaje de fallo (nunca se queda colgado).

/**
 * `fetch` sintetico que NUNCA resuelve por si mismo pero SI respeta la senal de
 * aborto: cuando el `AbortSignal` dispara (timeout), la promesa se rechaza. Simula
 * un backend en cold start que deja la peticion colgada hasta que el timeout corta.
 */
function makeHangingFetch(): typeof globalThis.fetch {
  return ((_input: unknown, init?: { signal?: AbortSignal }) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === undefined) return;
      if (signal.aborted) {
        reject(signal.reason ?? new Error("aborted"));
        return;
      }
      signal.addEventListener("abort", () => {
        reject(signal.reason ?? new Error("aborted"));
      });
    }) as unknown) as typeof globalThis.fetch;
}

/** Ejecuta `fn` con un `global.fetch` reemplazado y lo restaura al terminar. */
async function withFetch(
  fake: typeof globalThis.fetch,
  fn: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

describe("resolveTimeoutMs", () => {
  // FIX 3 (judgment-day): el cold start REAL del backend (plan gratuito, render.yaml)
  // tarda cerca de un minuto. Con 12s de default, la primera llamada tras dormir el
  // servicio siempre fallaba antes de que el backend alcanzara a responder.
  it("el valor por defecto es 30s (suficiente margen para el cold start real)", () => {
    expect(DEFAULT_BACKEND_TIMEOUT_MS).toBe(30_000);
  });

  it("usa el valor por defecto cuando BACKEND_TIMEOUT_MS no esta definido", () => {
    expect(resolveTimeoutMs({})).toBe(DEFAULT_BACKEND_TIMEOUT_MS);
  });

  it("lee BACKEND_TIMEOUT_MS cuando es un entero positivo valido", () => {
    expect(resolveTimeoutMs({ BACKEND_TIMEOUT_MS: "8000" })).toBe(8000);
  });

  it("cae al valor por defecto ante un valor invalido (no rompe el arranque)", () => {
    expect(resolveTimeoutMs({ BACKEND_TIMEOUT_MS: "0" })).toBe(DEFAULT_BACKEND_TIMEOUT_MS);
    expect(resolveTimeoutMs({ BACKEND_TIMEOUT_MS: "abc" })).toBe(DEFAULT_BACKEND_TIMEOUT_MS);
    expect(resolveTimeoutMs({ BACKEND_TIMEOUT_MS: "-5" })).toBe(DEFAULT_BACKEND_TIMEOUT_MS);
  });
});

// FIX 2 (judgment-day): el timeout de red de un long-poll (getUpdates) DEBE ser
// mayor que el propio long-poll del lado servidor; de lo contrario cortariamos el
// poll legitimo en cada ciclo en vez de solo ante un fallo real de red.
describe("resolveLongPollTimeoutMs", () => {
  it("devuelve un timeout MAYOR que el long-poll (30s del servidor)", () => {
    const longPollSeconds = 30;
    const timeoutMs = resolveLongPollTimeoutMs(longPollSeconds);
    expect(timeoutMs).toBeGreaterThan(longPollSeconds * 1000);
  });

  it("suma el margen por defecto (10s) al long-poll expresado en ms", () => {
    expect(resolveLongPollTimeoutMs(30)).toBe(40_000);
  });

  it("acepta un margen custom para otros long-polls", () => {
    expect(resolveLongPollTimeoutMs(60, 5_000)).toBe(65_000);
  });
});

describe("fetchWithTimeout", () => {
  it("aborta y rechaza cuando se supera el timeout (peticion colgada)", async () => {
    await withFetch(makeHangingFetch(), async () => {
      await expect(fetchWithTimeout("https://backend.test", {}, 5)).rejects.toThrow();
    });
  });

  it("resuelve normalmente cuando el fetch responde a tiempo", async () => {
    const ok = new Response("ok", { status: 200 });
    await withFetch((() => Promise.resolve(ok)) as unknown as typeof globalThis.fetch, async () => {
      const res = await fetchWithTimeout("https://backend.test", {}, 1000);
      expect(res.status).toBe(200);
    });
  });
});

const CHAT = 777;

function makeRealDeps(timeoutMs: number): { deps: UpdateDeps; transport: FakeTransport } {
  const transport = new FakeTransport();
  const deps: UpdateDeps = {
    transport,
    backend: new HttpBackendClient("https://backend.test", undefined, timeoutMs),
    sessions: new InMemorySessionStore(),
  };
  return { deps, transport };
}

async function send(deps: UpdateDeps, ...texts: string[]): Promise<void> {
  let updateId = 1;
  for (const text of texts) {
    await handleUpdate(textUpdate(CHAT, text, updateId++), deps);
  }
}

describe("timeout de red -> mensaje de fallo (nunca colgado)", () => {
  it("un timeout al registrar termina en ok:false y el usuario ve REGISTER_FAILED", async () => {
    const { deps, transport } = makeRealDeps(5);
    await withFetch(makeHangingFetch(), async () => {
      await send(
        deps,
        BUTTON.registrar,
        "Persona Sintetica",
        BUTTON.omitir, // apellidos
        BUTTON.omitir, // edad
        BUTTON.omitir, // zona
        BUTTON.omitir, // descripcion
        BUTTON.confirmar, // dispara create_person -> registerPerson (timeout)
      );
    });
    // El usuario NUNCA queda colgado: recibe el mensaje de fallo y puede reintentar.
    expect(transport.allText()).toContain("No pudimos guardar el registro");
  });

  it("un timeout al buscar termina en null y el usuario ve SEARCH_FAILED", async () => {
    const { deps, transport } = makeRealDeps(5);
    await withFetch(makeHangingFetch(), async () => {
      await send(
        deps,
        BUTTON.buscar,
        "Persona Sintetica", // nombre
        BUTTON.omitir, // apellidos
        BUTTON.omitir, // edad
        BUTTON.omitir, // zona
        BUTTON.omitir, // senas
        "No", // ¿es menor? -> dispara search_persons (timeout)
      );
    });
    expect(transport.allText()).toContain("No pudimos completar la busqueda");
  });
});
