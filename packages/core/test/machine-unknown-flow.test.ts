import { describe, expect, it } from "vitest";
import {
  step,
  initialState,
  type ConversationInput,
  type ConversationState,
} from "../src/index.js";

// A2a — Red de seguridad del reducer: un `flow` desconocido NO debe romper.
//
// El adaptador persiste estados con una union mas ancha (p. ej. `unified_entry`) y los
// castea al llamar a `step`. Si un flow que la maquina no conoce llega al `switch`, sin
// un `default` `step()` devolveria `undefined` -> TypeError en el adaptador -> silencio
// (usuario colgado). El `default` debe volver al menu de forma segura, con replies.

describe("step() ante un flow desconocido", () => {
  it("no rompe: devuelve al menu con replies y estado idle", () => {
    // Estado con un flow que la maquina de core NO modela (simula un estado ajeno
    // deserializado). El cast es deliberado: probamos la robustez en runtime.
    const bogus = { flow: "unified_entry", step: "whatever" } as unknown as ConversationState;
    const input: ConversationInput = { kind: "text", text: "hola" };

    const result = step(bogus, input);

    expect(result).toBeDefined();
    expect(result.replies.length).toBeGreaterThan(0);
    expect(result.state).toEqual(initialState);
    // No debe pedir ningun efecto en el camino de rescate.
    expect(result.effect).toBeUndefined();
  });

  it("tampoco rompe ante un effect_result inesperado con flow desconocido", () => {
    const bogus = { flow: "totalmente_inventado" } as unknown as ConversationState;
    const input: ConversationInput = {
      kind: "effect_result",
      result: { type: "list_zones", zones: [] },
    };

    const result = step(bogus, input);

    expect(result.replies.length).toBeGreaterThan(0);
    expect(result.state).toEqual(initialState);
  });
});
