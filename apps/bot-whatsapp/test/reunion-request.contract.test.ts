import { afterEach, describe, expect, it, vi } from "vitest";
import { BUTTON } from "core";
import { handleUpdate, type UpdateDeps } from "../src/handle-update.js";
import { HttpBackendClient } from "../src/http-backend-client.js";
import { InMemorySessionStore } from "../src/session-store.js";
import { FakeTransport, publicPersonFixture, SYNTH_PERSON_ID, SYNTH_WA_ID, textUpdate } from "./fakes.js";

// [judgment-day FIX 2] Regresion del BLOCKER confirmado: `ReunionRequestStatus` y el
// enum zod de `reunionRequestResponseSchema` en este adaptador habian quedado
// DESACTUALIZADOS frente al bot de Telegram (les faltaban 'self_registered' y
// 'owner_unreachable'). Con el enum viejo, `reunionRequestResponseSchema.parse()`
// LANZABA ante esos dos estados reales, y el catch de handle-update.ts lo degradaba en
// silencio a 'failed' (falso reintento en un reporte de vida-o-muerte).
//
// FakeBackend (usado en handle-update.test.ts) NO detecta este drift: nunca pasa por
// el schema zod real. Este archivo usa el HttpBackendClient REAL contra un `fetch`
// sintetico para ejercer la MISMA validacion que produccion.

const WA = SYNTH_WA_ID;
const CHANNEL = { plataforma: "whatsapp", chatId: WA } as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Sustituye `global.fetch` por uno que responde `responseJson` a CUALQUIER llamada. */
function stubFetchJson(responseJson: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      async json() {
        return responseJson;
      },
    }) as unknown as Response),
  );
}

describe("contrato: HttpBackendClient.requestReunion parsea los estados honestos (WhatsApp)", () => {
  it("status 'self_registered' pasa el schema real y se devuelve tal cual (no degrada a failed)", async () => {
    stubFetchJson({ status: "self_registered" });
    const client = new HttpBackendClient("https://backend.test");

    // Si el enum de reunionRequestResponseSchema estuviera desactualizado (sin este
    // literal), `.parse()` lanzaria un ZodError aqui mismo y esta promesa rechazaria
    // en vez de resolver — asi es como este test detecta el drift.
    await expect(client.requestReunion(SYNTH_PERSON_ID, CHANNEL)).resolves.toBe(
      "self_registered",
    );
  });

  it("status 'owner_unreachable' pasa el schema real y se devuelve tal cual (no degrada a failed)", async () => {
    stubFetchJson({ status: "owner_unreachable" });
    const client = new HttpBackendClient("https://backend.test");

    await expect(client.requestReunion(SYNTH_PERSON_ID, CHANNEL)).resolves.toBe(
      "owner_unreachable",
    );
  });
});

/** Sustituye `global.fetch`: /searches devuelve un resultado sintetico; /reunion/request devuelve `reunionStatus`. */
function stubSearchThenReunion(reunionStatus: string): void {
  const person = publicPersonFixture({ nombre: "Jose Sintetico" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/searches")) {
        return {
          ok: true,
          async json() {
            return { results: [person] };
          },
        } as unknown as Response;
      }
      if (url.includes("/reunion/request")) {
        return {
          ok: true,
          async json() {
            return { status: reunionStatus };
          },
        } as unknown as Response;
      }
      throw new Error(`fetch no esperado en el test: ${url}`);
    }),
  );
}

/** Secuencia que completa la busqueda guiada con solo el nombre `query`. */
function searchByName(query: string): string[] {
  return [
    BUTTON.buscar,
    query,
    BUTTON.omitir, // apellidos
    BUTTON.omitir, // edad
    BUTTON.omitir, // zona
    BUTTON.omitir, // senas
    "No", // ¿es menor? -> dispara la busqueda
  ];
}

async function send(deps: UpdateDeps, waId: string, ...texts: string[]): Promise<void> {
  for (const text of texts) {
    await handleUpdate(textUpdate(waId, text), deps);
  }
}

function makeRealDeps(): { deps: UpdateDeps; transport: FakeTransport } {
  const transport = new FakeTransport();
  const deps: UpdateDeps = {
    transport,
    backend: new HttpBackendClient("https://backend.test"),
    sessions: new InMemorySessionStore(),
  };
  return { deps, transport };
}

describe("E2E (HttpBackendClient real): el estado honesto llega al usuario, no REUNION_REQUEST_FAILED", () => {
  it("self_registered muestra la copy honesta ('lo registraste tu'), no el mensaje de fallo", async () => {
    stubSearchThenReunion("self_registered");
    const { deps, transport } = makeRealDeps();

    await send(deps, WA, ...searchByName("Jose"), "1");

    const conversation = transport.allText();
    expect(conversation).toMatch(/registraste/i);
    expect(conversation).not.toContain("No pudimos iniciar la conexion");
  });

  it("owner_unreachable muestra la copy honesta ('no pudimos contactar'), no el mensaje de fallo", async () => {
    stubSearchThenReunion("owner_unreachable");
    const { deps, transport } = makeRealDeps();

    await send(deps, WA, ...searchByName("Jose"), "1");

    const conversation = transport.allText();
    expect(conversation).toMatch(/no pudimos contactar/i);
    expect(conversation).not.toContain("No pudimos iniciar la conexion");
  });
});
