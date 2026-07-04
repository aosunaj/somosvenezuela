import { describe, expect, it } from "vitest";
import {
  stepUnifiedEntry,
  initialUnifiedEntryState,
  detectDomainFromText,
  type UnifiedEntryState,
  type UnifiedEntryInput,
  type UnifiedEntryResult,
  type UnifiedEntryDomain,
  type AiExtractOutcome,
  type AiProposal,
} from "../unified-entry.js";

// Tests TDD para el flujo unificado buscar/registrar (Slice U, spec-delta nucleo-ux).
// Datos sinteticos — sin PII real. Guardrail #1: ningun resultado contiene PII del registrante.

// Candidato sintetico para test (sin contact_id — vista publica).
const SYNTH_CANDIDATE = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  nombre: "Carlos",
  apellidos: "Perez",
  edad: 40,
  zona: "Caracas",
  descripcion: "Cabello canoso",
  foto_url: null,
  estado: "desaparecida" as const,
  fuente: "propia" as const,
  verificacion: "sin_verificar" as const,
  created_at: "2026-01-01T00:00:00.000Z",
  score: 0.9,
};

function text(t: string): UnifiedEntryInput {
  return { kind: "text", text: t };
}

function searchResult(
  results: typeof SYNTH_CANDIDATE[],
): UnifiedEntryInput {
  return {
    kind: "effect_result",
    result: { type: "search_result", results },
  };
}

function subscribeResult(ok: boolean): UnifiedEntryInput {
  return {
    kind: "effect_result",
    result: { type: "subscribe_to_case", ok },
  };
}

/** Re-inyecta el resultado de la extraccion de IA (Fase C). */
function aiExtractResult(outcome: AiExtractOutcome): UnifiedEntryInput {
  return {
    kind: "effect_result",
    result: { type: "ai_extract", outcome },
  };
}

/** Propuesta sintetica de IA de tipo "buscar persona". */
function buscarPersonaProposal(overrides: Partial<AiProposal> = {}): AiProposal {
  return {
    intencion: "buscar",
    dominio: "persona",
    entidades: { nombre: "Maria", zona: "Caracas", descripcion: "cabello rizado" },
    confianza: 0.9,
    ...overrides,
  };
}

describe("initialUnifiedEntryState", () => {
  it("debe tener flow unified_entry, step collecting, draft vacio, domain person", () => {
    const state = initialUnifiedEntryState("person");
    expect(state.flow).toBe("unified_entry");
    expect(state.step).toBe("collecting");
    expect(state.domain).toBe("person");
    expect(state.draft).toEqual({});
  });

  it("debe aceptar domain pet", () => {
    const state = initialUnifiedEntryState("pet");
    expect(state.domain).toBe("pet");
  });
});

describe("stepUnifiedEntry — collecting", () => {
  it("con texto libre, pasa a extracting y emite efecto ai_extract (IA primero, Fase C)", () => {
    const state = initialUnifiedEntryState("person");
    const result = stepUnifiedEntry(state, text("Maria Lopez"));
    // Fase C: el texto libre ahora arranca la extraccion de IA (no busqueda directa).
    expect(result.state.step).toBe("extracting");
    expect(result.effect?.type).toBe("ai_extract");
    const eff = result.effect as { type: "ai_extract"; text: string };
    expect(eff.text).toContain("Maria");
  });

  it("cuando el usuario provee buscar con draft acumulado, emite ai_extract con el texto", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "collecting",
      draft: { rawInput: "Maria Lopez 40 anos Caracas" },
    };
    const result = stepUnifiedEntry(state, text("buscar"));
    expect(result.effect).toBeDefined();
    expect(result.effect?.type).toBe("ai_extract");
    expect((result.effect as { type: "ai_extract"; text: string }).text).toContain("Maria");
  });

  it("con draft vacio, sin texto, informa que se necesita al menos un dato", () => {
    const state = initialUnifiedEntryState("person");
    const result = stepUnifiedEntry(state, text(""));
    expect(result.state.step).toBe("collecting");
    expect(result.replies.length).toBeGreaterThan(0);
    expect(result.replies[0]!.text).toMatch(/al menos un dato|necesitamos un dato/i);
  });

  it("buscar explícito con draft acumulado emite ai_extract", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "collecting",
      draft: { rawInput: "Carlos 40" },
    };
    // Simula que el usuario quiere buscar ahora
    const result = stepUnifiedEntry(state, text("buscar"));
    expect(result.effect?.type).toBe("ai_extract");
  });
});

describe("stepUnifiedEntry — extracting (espera la extraccion de IA, Fase C)", () => {
  const extractingState: UnifiedEntryState = {
    flow: "unified_entry",
    domain: "person",
    step: "extracting",
    draft: { rawInput: "Maria Lopez Caracas" },
  };

  it("ok:true (buscar) → ai_confirming con propuesta y pregunta de confirmacion", () => {
    const result = stepUnifiedEntry(
      extractingState,
      aiExtractResult({ ok: true, proposal: buscarPersonaProposal() }),
    );
    expect(result.state.step).toBe("ai_confirming");
    expect((result.state as UnifiedEntryState).proposal?.intencion).toBe("buscar");
    const t = result.replies[0]!.text;
    // Resumen humano-legible + pregunta Si/No (principio #4).
    expect(t).toMatch(/correcto|si o no/i);
    expect(t).toContain("Maria");
    // Guardrail #1: nunca PII de contacto.
    expect(t).not.toMatch(/\d{10,}/);
  });

  it("ok:false → busqueda clasica con el texto crudo (DEGRADACION obligatoria)", () => {
    const result = stepUnifiedEntry(extractingState, aiExtractResult({ ok: false }));
    expect(result.state.step).toBe("searching");
    expect(result.effect?.type).toBe("search_unified");
    expect((result.effect as { type: "search_unified"; query: string }).query).toBe(
      "Maria Lopez Caracas",
    );
  });

  it("ok:true pero intencion desconocida → busqueda clasica (no accionable)", () => {
    const result = stepUnifiedEntry(
      extractingState,
      aiExtractResult({
        ok: true,
        proposal: {
          intencion: "desconocida",
          dominio: "desconocido",
          entidades: {},
          confianza: 0.95,
        },
      }),
    );
    expect(result.state.step).toBe("searching");
    expect(result.effect?.type).toBe("search_unified");
    expect((result.effect as { type: "search_unified"; query: string }).query).toBe(
      "Maria Lopez Caracas",
    );
  });

  it("ignora texto mientras espera la extraccion (sin salida colgada, sale por comando en el adaptador)", () => {
    const result = stepUnifiedEntry(extractingState, text("hola"));
    expect(result.state.step).toBe("extracting");
    expect(result.replies).toHaveLength(0);
    expect(result.effect).toBeUndefined();
  });
});

describe("stepUnifiedEntry — ai_confirming (revision humana de la propuesta, Fase C)", () => {
  function confirmingWith(proposal: AiProposal, rawInput = "texto crudo del usuario"): UnifiedEntryState {
    return {
      flow: "unified_entry",
      domain: "person",
      step: "ai_confirming",
      draft: { rawInput },
      proposal,
    };
  }

  it("'si' con intencion buscar → search_unified con la query de las entidades", () => {
    const result = stepUnifiedEntry(confirmingWith(buscarPersonaProposal()), text("si"));
    expect(result.state.step).toBe("searching");
    expect(result.effect?.type).toBe("search_unified");
    const q = (result.effect as { type: "search_unified"; query: string }).query;
    expect(q).toContain("Maria");
    expect(q).toContain("Caracas");
  });

  it("'si' con intencion buscar y dominio mascota → search_unified domain pet", () => {
    const proposal = buscarPersonaProposal({
      dominio: "mascota",
      entidades: { nombre: "Firulais", raza: "labrador" },
    });
    const result = stepUnifiedEntry(confirmingWith(proposal), text("si"));
    const eff = result.effect as { type: "search_unified"; domain: UnifiedEntryDomain };
    expect(eff.type).toBe("search_unified");
    expect(eff.domain).toBe("pet");
  });

  it("'si' con intencion registrar → arranca el flujo register de la maquina", () => {
    const proposal = buscarPersonaProposal({ intencion: "registrar", dominio: "persona" });
    const result = stepUnifiedEntry(confirmingWith(proposal), text("si"));
    expect(result.state.flow).toBe("register");
    expect(result.replies[0]!.text).toMatch(/nombre/i);
  });

  it("'si' con intencion registrar y dominio mascota → flujo register_pet", () => {
    const proposal = buscarPersonaProposal({
      intencion: "registrar",
      dominio: "mascota",
      entidades: { nombre: "Firulais" },
    });
    const result = stepUnifiedEntry(confirmingWith(proposal), text("si"));
    expect(result.state.flow).toBe("register_pet");
  });

  it("'no' → busqueda clasica por keywords con el texto crudo", () => {
    const result = stepUnifiedEntry(
      confirmingWith(buscarPersonaProposal(), "texto crudo del usuario"),
      text("no"),
    );
    expect(result.state.step).toBe("searching");
    expect(result.effect?.type).toBe("search_unified");
    expect((result.effect as { type: "search_unified"; query: string }).query).toBe(
      "texto crudo del usuario",
    );
  });

  it("respuesta no reconocida → re-pregunta sin avanzar", () => {
    const result = stepUnifiedEntry(confirmingWith(buscarPersonaProposal()), text("quizas"));
    expect(result.state.step).toBe("ai_confirming");
    expect(result.replies[0]!.text).toMatch(/si o no|correcto/i);
  });
});

describe("stepUnifiedEntry — searching (esperando resultado de busqueda)", () => {
  it("ignora texto mientras espera el resultado de busqueda", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "searching",
      draft: { rawInput: "Carlos" },
    };
    const result = stepUnifiedEntry(state, text("hola"));
    expect(result.state.step).toBe("searching");
    expect(result.replies).toHaveLength(0);
  });

  it("con resultados, pasa a confirming con el primer candidato", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "searching",
      draft: { rawInput: "Carlos" },
    };
    const result = stepUnifiedEntry(state, searchResult([SYNTH_CANDIDATE]));
    expect(result.state.step).toBe("confirming");
    expect(result.replies.length).toBeGreaterThan(0);
    // El reply debe mostrar un resumen SIN PII del registrante (guardrail #1)
    const replyText = result.replies[0]!.text;
    expect(replyText).not.toMatch(/\d{10,}/); // no numeros de telefono
    // Debe preguntar si es la misma persona
    expect(replyText).toMatch(/misma persona|es la misma|mismo/i);
  });

  it("sin resultados, ofrece registrar el caso nuevo", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "searching",
      draft: { rawInput: "Carlos" },
    };
    const result = stepUnifiedEntry(state, searchResult([]));
    expect(result.state.step).toBe("no_match");
    expect(result.replies[0]!.text).toMatch(/no encontramos|registrar|coincidencia/i);
  });

  it("con resultados de mascota, pasa a confirming con candidato mascota", () => {
    const petCandidate = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      nombre: "Firulais",
      tipo: "perro",
      raza: "labrador",
      zona: "Valencia",
      foto_url: null,
      estado: "desaparecida" as const,
      fuente: "propia" as const,
      verificacion: "sin_verificar" as const,
      created_at: "2026-01-01T00:00:00.000Z",
      score: 0.88,
    };
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "pet",
      step: "searching",
      draft: { rawInput: "Firulais perro" },
    };
    const result = stepUnifiedEntry(state, {
      kind: "effect_result",
      result: { type: "search_result", results: [petCandidate as unknown as typeof SYNTH_CANDIDATE] },
    });
    expect(result.state.step).toBe("confirming");
    expect(result.replies[0]!.text).toMatch(/misma mascota|mismo|mascota/i);
  });
});

describe("stepUnifiedEntry — confirming (¿es la misma persona?)", () => {
  const confirmingState: UnifiedEntryState = {
    flow: "unified_entry",
    domain: "person",
    step: "confirming",
    draft: { rawInput: "Carlos" },
    candidates: [SYNTH_CANDIDATE],
  };

  it("si el usuario dice SI, emite efecto subscribe_to_case (dedup B-1: sin conexion)", () => {
    const result = stepUnifiedEntry(confirmingState, text("si"));
    expect(result.effect).toBeDefined();
    expect(result.effect?.type).toBe("subscribe_to_case");
    const eff = result.effect as { type: "subscribe_to_case"; caseId: string };
    expect(eff.caseId).toBe(SYNTH_CANDIDATE.id);
  });

  it("si el usuario dice NO, ofrece registrar como caso nuevo", () => {
    const result = stepUnifiedEntry(confirmingState, text("no"));
    expect(result.state.step).toBe("no_match");
    expect(result.replies[0]!.text).toMatch(/registrar|nuevo|caso/i);
  });

  it("si el usuario dice algo no reconocido, re-pregunta sin avanzar", () => {
    const result = stepUnifiedEntry(confirmingState, text("quizas"));
    expect(result.state.step).toBe("confirming");
    expect(result.replies.length).toBeGreaterThan(0);
    expect(result.replies[0]!.text).toMatch(/misma|confirma|si o no/i);
  });

  it("guardrail: el prompt de confirmacion NO debe contener el contacto del registrante", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "searching",
      draft: { rawInput: "Carlos" },
    };
    const result = stepUnifiedEntry(state, searchResult([SYNTH_CANDIDATE]));
    const replyText = result.replies.map((r) => r.text).join(" ");
    // No debe contener numeros de telefono de 10+ digitos
    expect(replyText).not.toMatch(/\d{10,}/);
    // No debe decir "contact_id" ni "channel_id"
    expect(replyText).not.toMatch(/contact_id|channel_id/i);
  });
});

describe("stepUnifiedEntry — resultado de subscribe_to_case (B-1 dedup)", () => {
  it("subscribe exitoso: confirma suscripcion y vuelve al inicio (sin abrir conexion entre buscadores)", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "subscribing",
      draft: { rawInput: "Carlos" },
      candidates: [SYNTH_CANDIDATE],
    };
    const result = stepUnifiedEntry(state, subscribeResult(true));
    // Vuelve a idle
    expect(result.state.flow).toBe("idle");
    // Mensaje de confirmacion sin mencionar conexion directa
    expect(result.replies[0]!.text).toMatch(/te avisaremos|aviso|suscripto|seguimiento/i);
    // Guardrail B-1: NO debe decir que conecta con otro buscador
    expect(result.replies[0]!.text).not.toMatch(/otro buscador|contacto del buscador/i);
  });

  it("subscribe fallido: informa fallo y vuelve al inicio", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "subscribing",
      draft: { rawInput: "Carlos" },
      candidates: [SYNTH_CANDIDATE],
    };
    const result = stepUnifiedEntry(state, subscribeResult(false));
    expect(result.state.flow).toBe("idle");
    expect(result.replies[0]!.text).toMatch(/no pudimos|error|intentalo/i);
  });
});

describe("stepUnifiedEntry — no_match (ofrecer registro)", () => {
  it("cuando el usuario confirma registrar, emite efecto de inicio de registro", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "no_match",
      draft: { rawInput: "Carlos Perez 40" },
    };
    const result = stepUnifiedEntry(state, text("si"));
    // Debe ofrecer el registro (emite efecto o pasa a estado de registro)
    const goesToRegister =
      result.state.flow === "register" ||
      result.state.flow === "register_pet" ||
      (result.effect !== undefined && result.effect.type === "start_register");
    expect(goesToRegister).toBe(true);
  });

  it("cuando el usuario cancela, vuelve al inicio", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "no_match",
      draft: { rawInput: "Carlos" },
    };
    const result = stepUnifiedEntry(state, text("no"));
    expect(result.state.flow).toBe("idle");
  });
});

describe("paridad mascotas (Slice P)", () => {
  it("el flujo de mascota conserva el dominio pet al arrancar la extraccion", () => {
    const state = initialUnifiedEntryState("pet");
    // Fase C: el texto libre arranca la extraccion; el dominio pet queda en el estado.
    const withInput = stepUnifiedEntry(state, text("Firulais perro labrador"));
    expect(withInput.effect?.type).toBe("ai_extract");
    expect((withInput.effect as { type: "ai_extract"; text: string }).text).toContain("Firulais");
    expect((withInput.state as UnifiedEntryState).domain).toBe("pet");
    expect(withInput.state.step).toBe("extracting");
  });

  it("auto-match de mascota NUNCA emite efecto de conexion automatica (guardrail Slice P)", () => {
    // Este test verifica que el flujo unificado para mascotas nunca abre el camino auto.
    // Tras la degradacion (ok:false), el efecto sigue siendo search_unified, jamas auto-connect.
    const state = initialUnifiedEntryState("pet");
    const withInput = stepUnifiedEntry(state, text("Firulais labrador"));
    const searching = stepUnifiedEntry(
      withInput.state as UnifiedEntryState,
      aiExtractResult({ ok: false }),
    );
    if (searching.effect) {
      expect(searching.effect.type).toBe("search_unified");
      expect(searching.effect.type).not.toBe("open_consent");
      expect(searching.effect.type).not.toBe("auto_connect");
    }
  });
});

// FIX 3 (judgment-day, ALTO): un texto trivial (saludo, digitos cortos...) NO debe
// disparar `ai_extract` — sigue el camino clasico de busqueda por keywords, igual que
// si la IA no estuviera disponible (el stack es 100% GRATUITO).
describe("stepUnifiedEntry — collecting con texto trivial NO invoca la IA (FIX 3)", () => {
  it.each(["hola", "1", "gracias", "ok", "si", "no"])(
    "texto trivial '%s' va DIRECTO a search_unified (no ai_extract)",
    (trivialText) => {
      const state = initialUnifiedEntryState("person");
      const result = stepUnifiedEntry(state, text(trivialText));
      expect(result.effect?.type).toBe("search_unified");
      expect(result.state.step).toBe("searching");
    },
  );

  it("un mensaje real ('busco a Rocío en La Guaira') SI dispara ai_extract", () => {
    const state = initialUnifiedEntryState("person");
    const result = stepUnifiedEntry(state, text("busco a Rocío en La Guaira"));
    expect(result.effect?.type).toBe("ai_extract");
    expect(result.state.step).toBe("extracting");
  });

  it("el boton 'buscar' con draft TRIVIAL acumulado tambien va directo a search_unified", () => {
    const state: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "collecting",
      draft: { rawInput: "hola" },
    };
    const result = stepUnifiedEntry(state, text("buscar"));
    expect(result.effect?.type).toBe("search_unified");
  });
});

// FIX 4 (judgment-day, MEDIO): el cold-start fijaba dominio "person" a ciegas; si la
// IA degradaba, una mascota se buscaba en la tabla de personas. `detectDomainFromText`
// es el fallback SEGURO por palabras clave.
describe("detectDomainFromText (FIX 4)", () => {
  it.each(["se perdió mi perro Firulais en Catia", "es mi gata", "vi un cachorro perdido"])(
    "detecta dominio 'pet' en: %s",
    (petText) => {
      expect(detectDomainFromText(petText)).toBe("pet");
    },
  );

  it.each(["busco a mi hermano", "Rocío, 47, La Guaira", "un zapato perdido"])(
    "detecta dominio 'person' (default) en: %s",
    (personText) => {
      expect(detectDomainFromText(personText)).toBe("person");
    },
  );

  it("NUNCA degrada un dominio 'pet' ya elegido de vuelta a 'person' en la rama de degradacion", () => {
    // Dominio 'pet' establecido (p. ej. via menu); el texto acumulado NO repite la
    // palabra clave ("Firulais labrador" no menciona "perro"/"mascota"...).
    const extractingState: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "pet",
      step: "extracting",
      draft: { rawInput: "Firulais labrador" },
    };
    const result = stepUnifiedEntry(
      extractingState,
      { kind: "effect_result", result: { type: "ai_extract", outcome: { ok: false } } },
    );
    expect(result.effect?.type).toBe("search_unified");
    expect((result.effect as { type: "search_unified"; domain: UnifiedEntryDomain }).domain).toBe(
      "pet",
    );
  });

  it("promueve dominio a 'pet' en la degradacion cuando el texto SI menciona una mascota", () => {
    // Cold-start ingenuo en "person" (comportamiento previo al FIX 4), pero el texto
    // acumulado SI menciona explicitamente una mascota: la degradacion debe corregir.
    const extractingState: UnifiedEntryState = {
      flow: "unified_entry",
      domain: "person",
      step: "extracting",
      draft: { rawInput: "se perdió mi perro Firulais en Catia" },
    };
    const result = stepUnifiedEntry(
      extractingState,
      { kind: "effect_result", result: { type: "ai_extract", outcome: { ok: false } } },
    );
    expect(result.effect?.type).toBe("search_unified");
    expect((result.effect as { type: "search_unified"; domain: UnifiedEntryDomain }).domain).toBe(
      "pet",
    );
  });
});
