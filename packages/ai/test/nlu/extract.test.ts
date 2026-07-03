import { describe, expect, it } from "vitest";
import {
  extractIntent,
  NullClaudeNluClient,
  type ClaudeNluClient,
} from "../../src/index.js";

// Datos SINTETICOS — sin PII real (guardrails #1, CLAUDE.md).
// extractIntent NUNCA lanza ni cuelga: ante cualquier fallo devuelve un
// ExtractionOutcome de fallo para que el bot caiga al flujo clasico.

/** JSON valido que devolveria el modelo (via el puerto ClaudeNluClient). */
const VALID_JSON = JSON.stringify({
  intencion: "buscar",
  dominio: "persona",
  entidades: {
    nombre: "Rocío",
    edad: 47,
    zona: "La Guaira",
    descripcion: null,
    tipo: null,
    raza: null,
  },
  confianza: 0.9,
});

/** Fake del puerto: objeto plano que devuelve texto crudo (nunca red, nunca API real). */
function fakeClient(reply: string | (() => Promise<string>)): ClaudeNluClient {
  return {
    complete: typeof reply === "function" ? reply : () => Promise.resolve(reply),
  };
}

describe("extractIntent — camino feliz", () => {
  it("devuelve { ok:true } con las entidades correctas", async () => {
    const outcome = await extractIntent(
      { text: "busco a Rocío, 47, La Guaira" },
      { client: fakeClient(VALID_JSON) },
    );
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.extraction.intencion).toBe("buscar");
      expect(outcome.extraction.dominio).toBe("persona");
      expect(outcome.extraction.entidades.nombre).toBe("Rocío");
      expect(outcome.extraction.entidades.edad).toBe(47);
    }
  });
});

describe("extractIntent — degradacion segura (nunca lanza, nunca cuelga)", () => {
  it("respuesta no-JSON => { ok:false, reason:'invalid' }", async () => {
    const outcome = await extractIntent(
      { text: "hola" },
      { client: fakeClient("esto no es json {") },
    );
    expect(outcome).toEqual({ ok: false, reason: "invalid" });
  });

  it("JSON que viola el esquema (edad 500) => { ok:false, reason:'invalid' }", async () => {
    const bad = JSON.stringify({
      intencion: "buscar",
      dominio: "persona",
      entidades: { nombre: "Rocío", edad: 500 },
      confianza: 0.9,
    });
    const outcome = await extractIntent({ text: "x" }, { client: fakeClient(bad) });
    expect(outcome).toEqual({ ok: false, reason: "invalid" });
  });

  it("campo extra (viola .strict) => { ok:false, reason:'invalid' }", async () => {
    const bad = JSON.stringify({
      intencion: "buscar",
      dominio: "persona",
      entidades: {},
      confianza: 0.9,
      inventado: true,
    });
    const outcome = await extractIntent({ text: "x" }, { client: fakeClient(bad) });
    expect(outcome).toEqual({ ok: false, reason: "invalid" });
  });

  it("cliente que nunca resuelve + timeout bajo => { ok:false, reason:'timeout' }", async () => {
    const never = fakeClient(() => new Promise<string>(() => {}));
    const outcome = await extractIntent(
      { text: "x" },
      { client: never, timeoutMs: 20 },
    );
    expect(outcome).toEqual({ ok: false, reason: "timeout" });
  });

  it("cliente que lanza => { ok:false, reason:'error' }", async () => {
    const boom = fakeClient(() => Promise.reject(new Error("boom sintetico")));
    const outcome = await extractIntent({ text: "x" }, { client: boom });
    expect(outcome).toEqual({ ok: false, reason: "error" });
  });

  it("confianza < confidenceMin => { ok:false, reason:'low_confidence' }", async () => {
    const timid = JSON.stringify({
      intencion: "buscar",
      dominio: "persona",
      entidades: { nombre: "Rocío" },
      confianza: 0.2,
    });
    const outcome = await extractIntent(
      { text: "x" },
      { client: fakeClient(timid), confidenceMin: 0.6 },
    );
    expect(outcome).toEqual({ ok: false, reason: "low_confidence" });
  });

  it("sin cliente (NullClaudeNluClient) => { ok:false, reason:'unavailable' }", async () => {
    const outcome = await extractIntent(
      { text: "x" },
      { client: NullClaudeNluClient },
    );
    expect(outcome).toEqual({ ok: false, reason: "unavailable" });
  });

  it("client null => { ok:false, reason:'unavailable' } (degradacion defensiva)", async () => {
    const outcome = await extractIntent({ text: "x" }, { client: null });
    expect(outcome).toEqual({ ok: false, reason: "unavailable" });
  });
});
