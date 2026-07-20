import { describe, expect, it } from "vitest";
import {
  step,
  isGlobalCommand,
  initialState,
  BUTTON,
  type ConversationInput,
  type ConversationState,
  type Effect,
  type OwnedPerson,
  type OwnedPet,
  type PublicNeed,
  type PublicPerson,
  type PublicPet,
  type PublicZone,
  type StepResult,
  roleButtons,
  roleButtonsPet,
  HELP,
} from "../src/index.js";

// Pruebas de la maquina de conversacion compartida (T2.1).
// Datos SINTETICOS — sin PII real (guardrails #1, CLAUDE.md).
//
// Estrategia: como `step` es un reducer PURO, encadenamos inputs llevando el
// estado a mano y verificamos estado/replies/effect en cada transicion.

const SYNTH_PERSON_ID = "33333333-3333-4333-8333-333333333333";

/** Helper: aplica una secuencia de inputs partiendo de un estado dado. */
function run(
  start: ConversationState,
  inputs: readonly ConversationInput[],
): StepResult {
  let res: StepResult = { state: start, replies: [] };
  for (const input of inputs) {
    res = step(res.state, input);
  }
  return res;
}

const text = (t: string): ConversationInput => ({ kind: "text", text: t });
const cmd = (c: string): ConversationInput => ({ kind: "command", command: c });

/**
 * Secuencia de inputs que recorre la BUSQUEDA GUIADA con solo el nombre `query`
 * (apellidos, edad, zona y senas omitidos), dejando el ultimo paso listo para
 * disparar el efecto `search_persons`. Espeja el atajo de los tests de adaptador.
 */
function searchByName(query: string): ConversationInput[] {
  return [
    text(BUTTON.buscar), // inicia el flujo de busqueda guiada
    text(query), // nombre
    text(BUTTON.omitir), // apellidos
    text(BUTTON.omitir), // edad
    text(BUTTON.omitir), // zona
    text(BUTTON.omitir), // senas
    text("no"), // menor → adulto (paso explícito R2-4a, no omitible)
  ];
}

/** Concatena el texto de todas las replies de un resultado. */
function joinReplies(res: StepResult): string {
  return res.replies.map((r) => r.text).join("\n");
}

/** Recorre replies + effect serializados buscando una cadena prohibida. */
function serializeAll(res: StepResult): string {
  return JSON.stringify({ replies: res.replies, effect: res.effect });
}

function synthPublicPerson(
  overrides: Partial<PublicPerson & { score?: number }> = {},
): PublicPerson & { score?: number } {
  return {
    id: SYNTH_PERSON_ID,
    nombre: "Persona Sintetica",
    apellidos: "De Prueba",
    edad: 25,
    zona: "Zona Ficticia",
    descripcion: "Camiseta azul",
    foto_url: null,
    estado: "desaparecida",
    fuente: "propia",
    verificacion: "sin_verificar",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** Registro propio del dueno (vista para marcar/borrar por lista, sin contacto). */
function synthOwnedPerson(overrides: Partial<OwnedPerson> = {}): OwnedPerson {
  return {
    id: SYNTH_PERSON_ID,
    nombre: "Persona Sintetica",
    apellidos: "De Prueba",
    zona: "Zona Ficticia",
    estado: "desaparecida",
    ...overrides,
  };
}

/** Re-inyecta la lista de MIS registros (resultado del efecto list_my_persons). */
const listMine = (persons: readonly OwnedPerson[]): ConversationInput => ({
  kind: "effect_result",
  result: { type: "list_my_persons", persons },
});

/** Mascota propia del dueno (vista para marcar por lista, sin contacto). */
function synthOwnedPet(overrides: Partial<OwnedPet> = {}): OwnedPet {
  return {
    id: SYNTH_PET_ID,
    nombre: "Firulais",
    tipo: "perro",
    raza: "Mestizo",
    zona: "Zona Ficticia",
    estado: "desaparecida",
    ...overrides,
  };
}

/** Re-inyecta la lista de MIS mascotas (resultado del efecto list_my_pets). */
const listMinePets = (pets: readonly OwnedPet[]): ConversationInput => ({
  kind: "effect_result",
  result: { type: "list_my_pets", pets },
});

const SYNTH_PET_ID = "44444444-4444-4444-8444-444444444444";

function synthPublicPet(
  overrides: Partial<PublicPet & { score?: number }> = {},
): PublicPet & { score?: number } {
  return {
    id: SYNTH_PET_ID,
    nombre: "Firulais",
    tipo: "perro",
    raza: "Mestizo",
    zona: "Zona Ficticia",
    foto_url: null,
    estado: "desaparecida",
    fuente: "propia",
    verificacion: "sin_verificar",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const SYNTH_ZONE_ID = "55555555-5555-4555-8555-555555555555";

function synthPublicZone(overrides: Partial<PublicZone> = {}): PublicZone {
  return {
    id: SYNTH_ZONE_ID,
    nombre: "Plaza Ficticia",
    lat: null,
    lng: null,
    estado: "activa",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const SYNTH_NEED_ID = "66666666-6666-4666-8666-666666666666";

function synthPublicNeed(overrides: Partial<PublicNeed> = {}): PublicNeed {
  return {
    id: SYNTH_NEED_ID,
    zone_id: SYNTH_ZONE_ID,
    tipo: "agua",
    urgencia: "media",
    descripcion: "Falta agua potable",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

// ── Menu / idle ──────────────────────────────────────────────────────────────

describe("menu / idle", () => {
  it("/start muestra bienvenida con teclado del menu", () => {
    const res = step(initialState, cmd("/start"));
    expect(res.state).toEqual({ flow: "idle" });
    expect(res.replies[0]?.buttons).toBeDefined();
    expect(joinReplies(res)).toContain("Nadie se queda atras");
  });

  it("/ayuda explica las opciones y mantiene idle", () => {
    const res = step(initialState, cmd("/ayuda"));
    expect(res.state).toEqual({ flow: "idle" });
    expect(joinReplies(res)).toContain("Registrar");
  });

  // FIX D (judgment-day): la ayuda no mencionaba que se puede reportar haber
  // encontrado a alguien que OTRA persona registro (rama ENCONTRADOR, Fase D).
  // Sin esta linea, nadie descubria la opcion salvo tocando "Marcar como
  // encontrada" y viendo la pregunta de rol por casualidad.
  it("HELP menciona la capacidad de reportar a alguien que otro registro", () => {
    expect(HELP.toLowerCase()).toContain("encontr");
    expect(HELP.toLowerCase()).toContain("otra persona");
  });

  it("texto libre en idle reofrece el menu", () => {
    const res = step(initialState, text("hola que tal"));
    expect(res.state).toEqual({ flow: "idle" });
    expect(res.replies[0]?.buttons).toBeDefined();
  });

  it("el texto del boton 'Registrar' inicia el flujo de registro", () => {
    const res = step(initialState, text(BUTTON.registrar));
    expect(res.state.flow).toBe("register");
  });

  it.each([
    ["/registrar", "register"],
    ["/buscar", "search"],
    ["/buscar_mascota", "search_pets"],
    ["/registrar_mascota", "register_pet"],
    ["/borrar", "delete"],
    ["/rescatado", "mark_found"],
    ["/rescatada", "mark_found"],
    ["/zonas", "browse_zones"],
    ["/necesidades", "browse_needs"],
  ])("el comando %s inicia el flujo %s (alias BotFather)", (command, flow) => {
    const res = step(initialState, cmd(command));
    expect(res.state.flow).toBe(flow);
  });

  it("el texto del boton 'Marcar como encontrada' inicia el flujo rescatado", () => {
    const res = step(initialState, text(BUTTON.rescatado));
    expect(res.state.flow).toBe("mark_found");
  });
});

// ── Flujo registrar COMPLETO ─────────────────────────────────────────────────

describe("flujo registrar (completo hasta el efecto y la respuesta final)", () => {
  it("recoge datos paso a paso, resume, confirma y emite create_person", () => {
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Maria"), // nombre
      text("Perez Lopez"), // apellidos
      text("34"), // edad
      text("Caracas Centro"), // zona
      text("Vestido rojo, estatura media"), // descripcion
    ]);

    // Tras descripcion: estado en confirm, con resumen.
    expect(res.state.flow).toBe("register");
    expect((res.state as Extract<ConversationState, { flow: "register" }>).step).toBe("confirm");
    expect(joinReplies(res)).toContain("Maria");
    expect(joinReplies(res)).toContain("Caracas Centro");

    // Confirmar emite el efecto create_person, sin respuesta aun.
    const confirmed = step(res.state, text(BUTTON.confirmar));
    expect(confirmed.replies).toHaveLength(0);
    const effect = confirmed.effect as Extract<Effect, { type: "create_person" }>;
    expect(effect.type).toBe("create_person");
    expect(effect.data.nombre).toBe("Maria");
    expect(effect.data.apellidos).toBe("Perez Lopez");
    expect(effect.data.edad).toBe(34);
    expect(effect.data.zona).toBe("Caracas Centro");
    expect(effect.data.fuente).toBe("propia");
    expect((confirmed.state as Extract<ConversationState, { flow: "register" }>).step).toBe("submitting");

    // El adaptador re-inyecta el resultado ok -> respuesta final + idle.
    const done = step(confirmed.state, {
      kind: "effect_result",
      result: { type: "create_person", ok: true },
    });
    expect(done.state).toEqual({ flow: "idle" });
    expect(joinReplies(done)).toContain("Registrado");
  });

  it("permite omitir campos opcionales (apellidos, edad, zona, descripcion)", () => {
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Jose"), // nombre
      text(BUTTON.omitir), // apellidos
      text(BUTTON.omitir), // edad
      text(BUTTON.omitir), // zona
      text(BUTTON.omitir), // descripcion
      text(BUTTON.confirmar), // confirma
    ]);
    const effect = res.effect as Extract<Effect, { type: "create_person" }>;
    expect(effect.type).toBe("create_person");
    expect(effect.data.nombre).toBe("Jose");
    // Los opcionales omitidos no viajan como dato obligatorio.
    expect(effect.data.apellidos == null).toBe(true);
    expect(effect.data.edad == null).toBe(true);
  });

  it("fallo del backend vuelve a 'confirm' con botones vivos y permite REINTENTAR sin perder el draft", () => {
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Ana"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.confirmar),
    ]);
    const failed = step(res.state, {
      kind: "effect_result",
      result: { type: "create_person", ok: false },
    });
    // Tras el fallo NO queda en 'submitting' (botones muertos): vuelve a 'confirm'.
    expect(failed.state.flow).toBe("register");
    expect((failed.state as Extract<ConversationState, { flow: "register" }>).step).toBe(
      "confirm",
    );
    expect(joinReplies(failed)).toContain("intentalo");
    // Ofrece de nuevo los botones Confirmar/Cancelar para reintentar.
    expect(failed.replies.at(-1)?.buttons?.flat()).toContain(BUTTON.confirmar);

    // Reintentar (Confirmar) vuelve a emitir create_person con los MISMOS datos.
    const retried = step(failed.state, text(BUTTON.confirmar));
    expect(retried.replies).toHaveLength(0);
    const effect = retried.effect as Extract<Effect, { type: "create_person" }>;
    expect(effect.type).toBe("create_person");
    expect(effect.data.nombre).toBe("Ana");
    expect((retried.state as Extract<ConversationState, { flow: "register" }>).step).toBe(
      "submitting",
    );

    // Tras un segundo intento OK, el registro se completa con normalidad.
    const done = step(retried.state, {
      kind: "effect_result",
      result: { type: "create_person", ok: true, id: SYNTH_PERSON_ID },
    });
    expect(done.state).toEqual({ flow: "idle" });
    expect(joinReplies(done)).toContain("Registrado");
  });

  it("tras un fallo del backend, Cancelar tambien funciona (no queda atascada)", () => {
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Ana"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.confirmar),
    ]);
    const failed = step(res.state, {
      kind: "effect_result",
      result: { type: "create_person", ok: false },
    });
    const cancelled = step(failed.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });

  it("resultado INESPERADO en submitting vuelve a 'confirm' y permite reintentar", () => {
    // En submitting llega un effect_result de OTRO tipo (desajuste del adaptador):
    // antes mantenia 'submitting' con botones muertos; ahora vuelve a 'confirm'.
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Ana"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.confirmar),
    ]);
    expect((res.state as Extract<ConversationState, { flow: "register" }>).step).toBe(
      "submitting",
    );
    const unexpected = step(res.state, {
      kind: "effect_result",
      result: { type: "delete_person", ok: true },
    });
    // Vuelve a 'confirm' con el resumen y botones vivos (no queda atascada).
    expect(unexpected.state.flow).toBe("register");
    expect((unexpected.state as Extract<ConversationState, { flow: "register" }>).step).toBe(
      "confirm",
    );
    expect(joinReplies(unexpected)).toContain("Confirmas");
    expect(unexpected.replies.at(-1)?.buttons?.flat()).toContain(BUTTON.confirmar);

    // Reintentar (Confirmar) vuelve a emitir create_person con los MISMOS datos.
    const retried = step(unexpected.state, text(BUTTON.confirmar));
    const effect = retried.effect as Extract<Effect, { type: "create_person" }>;
    expect(effect.type).toBe("create_person");
    expect(effect.data.nombre).toBe("Ana");
  });

  it("la respuesta final entrega el id del registro para poder borrarlo luego", () => {
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Lucia"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.confirmar),
    ]);
    const done = step(res.state, {
      kind: "effect_result",
      result: { type: "create_person", ok: true, id: SYNTH_PERSON_ID },
    });
    expect(done.state).toEqual({ flow: "idle" });
    const txt = joinReplies(done);
    expect(txt).toContain("Registrado");
    expect(txt).toContain(SYNTH_PERSON_ID);
  });
});

// ── Flujo registrar mascota ──────────────────────────────────────────────────

describe("flujo registrar mascota (completo hasta el efecto y la respuesta final)", () => {
  it("el texto del boton 'Registrar mascota' inicia el flujo en el paso nombre", () => {
    const res = step(initialState, text(BUTTON.registrarMascota));
    expect(res.state.flow).toBe("register_pet");
    expect((res.state as Extract<ConversationState, { flow: "register_pet" }>).step).toBe(
      "nombre",
    );
  });

  it("recoge datos paso a paso, resume, confirma y emite create_pet con id", () => {
    const res = run(initialState, [
      text(BUTTON.registrarMascota),
      text("Firulais"), // nombre
      text("perro"), // tipo
      text("mestizo"), // raza
      text("Caracas Centro"), // zona
    ]);

    // Tras zona: estado en confirm, con resumen de mascota.
    expect(res.state.flow).toBe("register_pet");
    expect((res.state as Extract<ConversationState, { flow: "register_pet" }>).step).toBe(
      "confirm",
    );
    const summary = joinReplies(res);
    expect(summary).toContain("Firulais");
    expect(summary).toContain("perro");
    expect(summary).toContain("Caracas Centro");

    // Confirmar emite el efecto create_pet, sin respuesta aun.
    const confirmed = step(res.state, text(BUTTON.confirmar));
    expect(confirmed.replies).toHaveLength(0);
    const effect = confirmed.effect as Extract<Effect, { type: "create_pet" }>;
    expect(effect.type).toBe("create_pet");
    expect(effect.data.nombre).toBe("Firulais");
    expect(effect.data.tipo).toBe("perro");
    expect(effect.data.raza).toBe("mestizo");
    expect(effect.data.zona).toBe("Caracas Centro");
    expect(effect.data.fuente).toBe("propia");
    expect(
      (confirmed.state as Extract<ConversationState, { flow: "register_pet" }>).step,
    ).toBe("submitting");

    // El adaptador re-inyecta el resultado ok con id -> respuesta final + idle.
    const done = step(confirmed.state, {
      kind: "effect_result",
      result: { type: "create_pet", ok: true, id: SYNTH_PET_ID },
    });
    expect(done.state).toEqual({ flow: "idle" });
    const txt = joinReplies(done);
    expect(txt).toContain("Registrada");
    expect(txt).toContain(SYNTH_PET_ID);
  });

  it("permite omitir todos los campos menos uno y registra igual", () => {
    const res = run(initialState, [
      text(BUTTON.registrarMascota),
      text(BUTTON.omitir), // nombre
      text("gato"), // tipo
      text(BUTTON.omitir), // raza
      text(BUTTON.omitir), // zona
      text(BUTTON.confirmar),
    ]);
    const effect = res.effect as Extract<Effect, { type: "create_pet" }>;
    expect(effect.type).toBe("create_pet");
    expect(effect.data.tipo).toBe("gato");
    expect(effect.data.nombre == null).toBe(true);
    expect(effect.data.raza == null).toBe(true);
  });

  it("una mascota SIN ningun dato no se registra: re-pide desde el nombre", () => {
    const res = run(initialState, [
      text(BUTTON.registrarMascota),
      text(BUTTON.omitir), // nombre
      text(BUTTON.omitir), // tipo
      text(BUTTON.omitir), // raza
      text(BUTTON.omitir), // zona
      text(BUTTON.confirmar), // confirma con todo vacio
    ]);
    // No emite efecto y vuelve al paso nombre con un aviso.
    expect(res.effect).toBeUndefined();
    expect(res.state.flow).toBe("register_pet");
    expect((res.state as Extract<ConversationState, { flow: "register_pet" }>).step).toBe(
      "nombre",
    );
    expect(joinReplies(res)).toContain("al menos un dato");
  });

  it("el comando /registrarmascota tambien inicia el flujo", () => {
    const res = step(initialState, cmd("/registrarmascota"));
    expect(res.state.flow).toBe("register_pet");
  });

  it("fallo del backend vuelve a 'confirm' con botones vivos y permite REINTENTAR sin perder el draft", () => {
    const res = run(initialState, [
      text(BUTTON.registrarMascota),
      text("Michi"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.confirmar),
    ]);
    const failed = step(res.state, {
      kind: "effect_result",
      result: { type: "create_pet", ok: false },
    });
    // Tras el fallo NO queda en 'submitting' (botones muertos): vuelve a 'confirm'.
    expect(failed.state.flow).toBe("register_pet");
    expect((failed.state as Extract<ConversationState, { flow: "register_pet" }>).step).toBe(
      "confirm",
    );
    expect(joinReplies(failed)).toContain("intentalo");
    expect(failed.replies.at(-1)?.buttons?.flat()).toContain(BUTTON.confirmar);

    // Reintentar (Confirmar) vuelve a emitir create_pet con los MISMOS datos.
    const retried = step(failed.state, text(BUTTON.confirmar));
    expect(retried.replies).toHaveLength(0);
    const effect = retried.effect as Extract<Effect, { type: "create_pet" }>;
    expect(effect.type).toBe("create_pet");
    expect(effect.data.nombre).toBe("Michi");
    expect(
      (retried.state as Extract<ConversationState, { flow: "register_pet" }>).step,
    ).toBe("submitting");

    // Tras un segundo intento OK, el registro de mascota se completa con normalidad.
    const done = step(retried.state, {
      kind: "effect_result",
      result: { type: "create_pet", ok: true, id: SYNTH_PET_ID },
    });
    expect(done.state).toEqual({ flow: "idle" });
    expect(joinReplies(done)).toContain("Registrada");
  });

  it("resultado INESPERADO en submitting vuelve a 'confirm' y permite reintentar", () => {
    // En submitting llega un effect_result de OTRO tipo (desajuste del adaptador):
    // antes mantenia 'submitting' con botones muertos; ahora vuelve a 'confirm'.
    const res = run(initialState, [
      text(BUTTON.registrarMascota),
      text("Michi"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.confirmar),
    ]);
    expect(
      (res.state as Extract<ConversationState, { flow: "register_pet" }>).step,
    ).toBe("submitting");
    const unexpected = step(res.state, {
      kind: "effect_result",
      result: { type: "delete_person", ok: true },
    });
    // Vuelve a 'confirm' con el resumen y botones vivos (no queda atascada).
    expect(unexpected.state.flow).toBe("register_pet");
    expect(
      (unexpected.state as Extract<ConversationState, { flow: "register_pet" }>).step,
    ).toBe("confirm");
    expect(joinReplies(unexpected)).toContain("Michi");
    expect(unexpected.replies.at(-1)?.buttons?.flat()).toContain(BUTTON.confirmar);

    // Reintentar (Confirmar) vuelve a emitir create_pet con los MISMOS datos.
    const retried = step(unexpected.state, text(BUTTON.confirmar));
    const effect = retried.effect as Extract<Effect, { type: "create_pet" }>;
    expect(effect.type).toBe("create_pet");
    expect(effect.data.nombre).toBe("Michi");
  });

  it("/cancelar en mitad del registro de mascota vuelve a idle", () => {
    const midway = run(initialState, [text(BUTTON.registrarMascota), text("Firulais")]);
    expect(midway.state.flow).toBe("register_pet");
    const cancelled = step(midway.state, cmd("/cancelar"));
    expect(cancelled.state).toEqual({ flow: "idle" });
  });

  it("el efecto create_pet no filtra contacto", () => {
    const res = run(initialState, [
      text(BUTTON.registrarMascota),
      text("Firulais"),
      text("perro"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.confirmar),
    ]);
    const blob = serializeAll(res);
    expect(blob).not.toContain("contact_id");
    expect(blob).not.toContain("telefono");
    expect(blob).not.toContain("chat_id");
  });
});

// ── Confirmacion robusta: sinonimos naturales + cancelar ─────────────────────

describe("confirmacion robusta (la gente tipea 'si'/'ok'/'no', no la etiqueta)", () => {
  /** Lleva el registro hasta el paso 'confirm' con lo minimo (solo nombre). */
  function untilConfirm(): StepResult {
    return run(initialState, [
      text(BUTTON.registrar),
      text("Carmen"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
    ]);
  }

  it.each(["si", "sí", "SÍ", "ok", "dale", "confirmo", BUTTON.confirmar])(
    "confirma el registro con '%s' y emite create_person",
    (palabra) => {
      const confirmed = step(untilConfirm().state, text(palabra));
      expect(confirmed.effect).toBeDefined();
      const effect = confirmed.effect as Extract<Effect, { type: "create_person" }>;
      expect(effect.type).toBe("create_person");
      expect(effect.data.nombre).toBe("Carmen");
    },
  );

  it.each(["Cancelar", "cancelar", "no"])(
    "cancela el registro con '%s' y vuelve a idle sin emitir efecto",
    (palabra) => {
      const cancelled = step(untilConfirm().state, text(palabra));
      expect(cancelled.state).toEqual({ flow: "idle" });
      expect(cancelled.effect).toBeUndefined();
    },
  );

  it("una respuesta ambigua re-muestra el resumen (no avanza ni cancela)", () => {
    const ambiguous = step(untilConfirm().state, text("quiza mas tarde"));
    expect(ambiguous.state.flow).toBe("register");
    expect(
      (ambiguous.state as Extract<ConversationState, { flow: "register" }>).step,
    ).toBe("confirm");
    expect(ambiguous.effect).toBeUndefined();
    expect(joinReplies(ambiguous)).toContain("Confirmas");
  });

  it("cancela el borrado en la confirmacion (no emite delete_person)", () => {
    const started = step(initialState, text(BUTTON.borrar));
    const listed = step(started.state, listMine([synthOwnedPerson()]));
    const chosen = step(listed.state, text("1"));
    expect((chosen.state as Extract<ConversationState, { flow: "delete" }>).step).toBe(
      "confirm",
    );
    const cancelled = step(chosen.state, text("no"));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });
});

// ── Validacion: re-pide sin avanzar ni crashear ──────────────────────────────

describe("validacion de entrada (re-pide, no avanza, no crashea)", () => {
  it("nombre vacio: re-pide y no avanza de paso", () => {
    const afterStart = step(initialState, text(BUTTON.registrar));
    const res = step(afterStart.state, text("   "));
    expect(res.state.flow).toBe("register");
    expect((res.state as Extract<ConversationState, { flow: "register" }>).step).toBe("nombre");
    expect(joinReplies(res)).toContain("nombre");
  });

  it("edad invalida ('abc'): re-pide en el paso edad", () => {
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Luis"),
      text(BUTTON.omitir), // apellidos
      text("abc"), // edad invalida
    ]);
    expect((res.state as Extract<ConversationState, { flow: "register" }>).step).toBe("edad");
    expect(joinReplies(res)).toContain("edad");
  });

  it("edad fuera de rango (200): re-pide en el paso edad", () => {
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Luis"),
      text(BUTTON.omitir),
      text("200"),
    ]);
    expect((res.state as Extract<ConversationState, { flow: "register" }>).step).toBe("edad");
  });

  it("edad limite valida (0 y 129) se acepta", () => {
    for (const edad of [0, 129]) {
      const res = run(initialState, [
        text(BUTTON.registrar),
        text("Luis"),
        text(BUTTON.omitir),
        text(String(edad)),
      ]);
      // Avanza a zona.
      expect((res.state as Extract<ConversationState, { flow: "register" }>).step).toBe("zona");
    }
  });
});

// ── Flujo buscar ─────────────────────────────────────────────────────────────

describe("flujo buscar guiado", () => {
  it("arranca pidiendo el nombre con boton Omitir (espeja registrar)", () => {
    const started = step(initialState, text(BUTTON.buscar));
    expect(started.state.flow).toBe("search");
    const state = started.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.step).toBe("nombre");
    // El prompt ofrece Omitir desde el primer paso (todo es salteable).
    const buttons = JSON.stringify(started.replies[0]?.buttons);
    expect(buttons).toContain(BUTTON.omitir);
  });

  it("recorre nombre -> apellidos -> edad -> zona -> senas -> menor y dispara search_persons", () => {
    // nombre + apellidos => query unida; zona y senas => campos estructurados.
    const res = run(initialState, [
      text(BUTTON.buscar),
      text("Maria"), // nombre
      text("Perez"), // apellidos
      text(BUTTON.omitir), // edad (no la usa el matcher hoy)
      text("Caracas"), // zona
      text("vestido rojo"), // senas
      text("no"), // menor → adulto (paso explícito R2-4a)
    ]);
    expect(res.replies).toHaveLength(0);
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.type).toBe("search_persons");
    // El nombre buscado = nombre + apellidos juntos (asi lo puntua el matcher).
    expect(effect.query).toBe("Maria Perez");
    // Zona y senas viajan como campos estructurados ponderados del matcher.
    expect(effect.zona).toBe("Caracas");
    expect(effect.descripcion).toBe("vestido rojo");
    // es_menor=false porque se respondió "no" explícitamente (R2-4a).
    expect(effect.es_menor).toBe(false);
    expect((res.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "searching",
    );
    // El efecto NO transporta contacto (guardrail #1).
    expect(serializeAll(res)).not.toContain("contact");
    expect(serializeAll(res)).not.toContain("telefono");
  });

  it("la edad se recoge pero NO viaja en el efecto (el matcher no la pondera hoy)", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text("Luis"),
      text(BUTTON.omitir), // apellidos
      text("40"), // edad valida => menor se DERIVA (adulto), sin re-preguntar
      text(BUTTON.omitir), // zona
      text(BUTTON.omitir), // senas => con la edad ya conocida, dispara la busqueda
    ]);
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.query).toBe("Luis");
    // La edad recolectada no se serializa en el efecto (sin romper: futuro uso).
    expect(serializeAll(res)).not.toContain("edad");
    expect(serializeAll(res)).not.toContain("40");
  });

  // ── Pregunta de menor: se DERIVA de la edad; solo se pregunta si la edad se omitió ──
  // Si el usuario ya dio la edad, no se le vuelve a preguntar lo mismo: se deriva
  // es_menor (edad < 18 => menor, si no adulto). Es una señal del buscador, NO el
  // gate de menores (ese usa el registro propio de la persona registrada, backend).

  it("edad < 18: salta la pregunta y marca menor automaticamente", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text("Pedro"),
      text(BUTTON.omitir), // apellidos
      text("10"), // edad => menor (< 18)
      text(BUTTON.omitir), // zona
      text(BUTTON.omitir), // senas
    ]);
    expect((res.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "searching",
    );
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.es_menor).toBe(true);
  });

  it("edad 17 (limite menor): salta la pregunta y marca menor", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text("Ines"),
      text(BUTTON.omitir),
      text("17"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
    ]);
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.es_menor).toBe(true);
  });

  it("edad >= 18: salta la pregunta y marca adulto (ya dio la edad)", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text("Ana"),
      text(BUTTON.omitir),
      text("30"), // adulto declarado
      text(BUTTON.omitir),
      text(BUTTON.omitir),
    ]);
    expect((res.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "searching",
    );
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.es_menor).toBe(false);
  });

  it("edad exactamente 18 (limite adulto): salta y marca adulto", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text("Bruno"),
      text(BUTTON.omitir),
      text("18"), // limite de la regla esMenor: 18 es adulto
      text(BUTTON.omitir),
      text(BUTTON.omitir),
    ]);
    expect((res.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "searching",
    );
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.es_menor).toBe(false);
  });

  it("edad OMITIDA: sigue preguntando si es menor (paso explicito R2-4a)", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text("Sofia"),
      text(BUTTON.omitir), // apellidos
      text(BUTTON.omitir), // edad => desconocida
      text(BUTTON.omitir), // zona
      text(BUTTON.omitir), // senas
    ]);
    // Sin edad no podemos afirmar adultez: se mantiene la pregunta explicita y
    // NO se dispara la busqueda todavia.
    expect((res.state as Extract<ConversationState, { flow: "search" }>).step).toBe("menor");
    expect(res.effect).toBeUndefined();
    expect(joinReplies(res)).toContain("menor de edad");
  });

  it("buscar con un solo dato (resto omitido) tambien dispara la busqueda", () => {
    const res = run(initialState, searchByName("Maria"));
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.type).toBe("search_persons");
    expect(effect.query).toBe("Maria");
    expect(effect.zona).toBeUndefined();
    expect(effect.descripcion).toBeUndefined();
    // es_menor viene del paso explícito (default "no" en searchByName).
    expect(effect.es_menor).toBe(false);
  });

  it("buscar con solo la zona (nombre omitido) tambien dispara la busqueda", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text(BUTTON.omitir), // nombre
      text(BUTTON.omitir), // apellidos
      text(BUTTON.omitir), // edad
      text("Maracaibo"), // zona
      text(BUTTON.omitir), // senas
      text("no"), // menor (paso explícito R2-4a)
    ]);
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.type).toBe("search_persons");
    // Sin nombre la query queda vacia; el adaptador igual envia la zona estructurada.
    expect(effect.query).toBe("");
    expect(effect.zona).toBe("Maracaibo");
  });

  it("omitir TODO no busca con vacio: pide al menos un dato y reinicia en nombre", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text(BUTTON.omitir), // nombre
      text(BUTTON.omitir), // apellidos
      text(BUTTON.omitir), // edad
      text(BUTTON.omitir), // zona
      text(BUTTON.omitir), // senas -> todo vacio
    ]);
    // No se emite efecto: no buscamos con vacio.
    expect(res.effect).toBeUndefined();
    expect(joinReplies(res)).toContain("al menos un dato");
    // Reinicia la recoleccion desde el nombre (sin perder el flujo).
    const state = res.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.flow).toBe("search");
    expect(state.step).toBe("nombre");
  });

  it("edad invalida re-pide el mismo paso con Omitir (no avanza)", () => {
    const res = run(initialState, [
      text(BUTTON.buscar),
      text("Ana"),
      text(BUTTON.omitir), // apellidos
      text("doscientos"), // edad invalida
    ]);
    expect(res.effect).toBeUndefined();
    const state = res.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.step).toBe("edad");
    expect(joinReplies(res).toLowerCase()).toContain("edad");
  });

  it("resultados -> ofrece conectar (choosing) guardando los ids publicos", () => {
    const queried = run(initialState, searchByName("Maria"));
    const withResults = step(queried.state, {
      kind: "effect_result",
      result: {
        type: "search_persons",
        results: [synthPublicPerson({ score: 0.91 })],
      },
    });
    const state = withResults.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.flow).toBe("search");
    expect(state.step).toBe("choosing");
    expect(state.candidates).toEqual([SYNTH_PERSON_ID]);
    const txt = joinReplies(withResults);
    expect(txt).toContain("Persona Sintetica");
    expect(txt).toContain("desaparecida");
    // Presentacion honesta: posible coincidencia + parecido ponderado (no certeza).
    expect(txt).toContain("posible coincidencia");
    expect(txt).toContain("91%");
    // El prompt de conexion invita a TOCAR un boton, sin exponer contacto.
    expect(txt.toLowerCase()).toContain("toca");
    // Hay teclado: un boton por coincidencia (aqui "1") + salida explicita.
    const buttons = withResults.replies.at(-1)?.buttons?.flat() ?? [];
    expect(buttons).toContain("1");
    expect(buttons).toContain(BUTTON.noConectar);
    expect(serializeAll(withResults)).not.toContain("contact_id");
    expect(serializeAll(withResults)).not.toContain("telefono");
  });

  it("cero resultados muestra mensaje claro y vuelve a idle (sin conectar)", () => {
    const queried = run(initialState, searchByName("nadie"));
    const empty = step(queried.state, {
      kind: "effect_result",
      result: { type: "search_persons", results: [] },
    });
    expect(empty.state).toEqual({ flow: "idle" });
    expect(joinReplies(empty)).toContain("No encontramos");
  });

  // FIX E (judgment-day): skipButtons() (usado en nombre/apellidos/zona/senas)
  // SIEMPRE muestra un boton Cancelar visible, pero los reductores de esos pasos
  // solo atendian Omitir; "Cancelar" se guardaba como si fuera el dato y el flujo
  // avanzaba, dejando a la persona atrapada (el boton visible mentia). Esto ahora
  // afecta TAMBIEN el camino critico de reporte "lo encontré" (reductores
  // compartidos), asi que debe cancelar en AMBOS caminos (reencuentro y found).
  it("'Cancelar' en el paso nombre (reencuentro, intent ausente) sale al menu", () => {
    const started = step(initialState, text(BUTTON.buscar));
    const cancelled = step(started.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });

  it("'Cancelar' en el paso nombre (rama ENCONTRADOR, intent 'found') sale al menu", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const asFinder = step(started.state, text("Yo lo encontré"));
    expect(asFinder.state).toMatchObject({ flow: "search", step: "nombre", intent: "found" });
    const cancelled = step(asFinder.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });

  it("REGRESION: un nombre normal como 'Rocio' sigue guardandose y avanzando", () => {
    const started = step(initialState, text(BUTTON.buscar));
    const named = step(started.state, text("Rocio"));
    const state = named.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.step).toBe("apellidos");
    expect(state.draft?.nombre).toBe("Rocio");
  });
});

// ── Flujo reencuentro: el buscador elige a quien conectar ─────────────────────

describe("flujo reencuentro (buscador elige)", () => {
  /** Lleva la conversacion hasta el paso 'choosing' con un resultado. */
  function untilChoosing(): StepResult {
    const queried = run(initialState, searchByName("Maria"));
    return step(queried.state, {
      kind: "effect_result",
      result: { type: "search_persons", results: [synthPublicPerson({ score: 0.9 })] },
    });
  }

  it("elegir un numero valido emite request_reunion con el id publico (sin contacto)", () => {
    const choosing = untilChoosing();
    const chosen = step(choosing.state, text("1"));
    const effect = chosen.effect as Extract<Effect, { type: "request_reunion" }>;
    expect(effect?.type).toBe("request_reunion");
    expect(effect.personId).toBe(SYNTH_PERSON_ID);
    expect((chosen.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "requesting",
    );
    // El efecto NO transporta dato de contacto (guardrail #1).
    expect(serializeAll(chosen)).not.toContain("contact");
    expect(serializeAll(chosen)).not.toContain("telefono");
  });

  it("numero fuera de rango re-pide sin expulsar (no emite request_reunion)", () => {
    const choosing = untilChoosing();
    const out = step(choosing.state, text("5"));
    expect(out.effect).toBeUndefined();
    // Se queda en 'choosing' y re-pide con botones (antes expulsaba en silencio).
    expect((out.state as Extract<ConversationState, { flow: "search" }>).step).toBe("choosing");
    expect(joinReplies(out).toLowerCase()).toContain("no entendi");
    expect(out.replies.at(-1)?.buttons?.flat()).toContain("1");
  });

  it("texto no numerico re-pide sin expulsar (antes el telefono te echaba)", () => {
    const choosing = untilChoosing();
    const out = step(choosing.state, text("643420102"));
    expect(out.effect).toBeUndefined();
    expect((out.state as Extract<ConversationState, { flow: "search" }>).step).toBe("choosing");
    expect(joinReplies(out).toLowerCase()).toContain("no entendi");
  });

  it("el boton 'No, volver al inicio' sale sin conectar", () => {
    const choosing = untilChoosing();
    const out = step(choosing.state, text(BUTTON.noConectar));
    expect(out.effect).toBeUndefined();
    expect(out.state).toEqual({ flow: "idle" });
  });

  it("resultado 'requested' muestra confirmacion calida y vuelve al menu", () => {
    const choosing = untilChoosing();
    const requesting = step(choosing.state, text("1"));
    const done = step(requesting.state, {
      kind: "effect_result",
      result: { type: "request_reunion", status: "requested" },
    });
    expect(done.state).toEqual({ flow: "idle" });
    const txt = joinReplies(done).toLowerCase();
    expect(txt).toContain("permiso");
    expect(serializeAll(done)).not.toContain("telefono");
  });

  it("resultado 'minor' muestra el aviso de proteccion de menores (guardrail #2)", () => {
    const choosing = untilChoosing();
    const requesting = step(choosing.state, text("1"));
    const done = step(requesting.state, {
      kind: "effect_result",
      result: { type: "request_reunion", status: "minor" },
    });
    expect(done.state).toEqual({ flow: "idle" });
    const txt = joinReplies(done).toLowerCase();
    expect(txt).toContain("entidad verificada");
  });

  it("resultado 'failed' muestra un mensaje generico sin revelar nada", () => {
    const choosing = untilChoosing();
    const requesting = step(choosing.state, text("1"));
    const done = step(requesting.state, {
      kind: "effect_result",
      result: { type: "request_reunion", status: "failed" },
    });
    expect(done.state).toEqual({ flow: "idle" });
    expect(joinReplies(done).toLowerCase()).toContain("no pudimos");
  });

  it("resultado 'human_review' (estado no conectable, p. ej. fallecida) da copy honesta sin nombrar equipo ni prometer contacto", () => {
    const choosing = untilChoosing();
    const requesting = step(choosing.state, text("1"));
    const done = step(requesting.state, {
      kind: "effect_result",
      result: { type: "request_reunion", status: "human_review" },
    });
    expect(done.state).toEqual({ flow: "idle" });
    const txt = joinReplies(done).toLowerCase();
    // Copy HONESTA: deriva a emergencias, sin inventar un equipo humano ni prometer contacto.
    expect(txt).toContain("servicios de emergencia");
    expect(txt).not.toContain("nuestro equipo");
    expect(txt).not.toContain("nos pondremos en contacto");
    // GENERICO a proposito: no revela el motivo (menor/fallecida) — mismo criterio que el
    // oraculo de correlacion del consentimiento declinado.
    expect(txt).not.toContain("fallecida");
    expect(txt).not.toContain("menor");
    // Nunca revela telefono ni promete conexion automatica.
    expect(serializeAll(done)).not.toContain("telefono");
  });

  it("resultado 'self_registered' avisa honestamente que el buscador registro a la persona", () => {
    const choosing = untilChoosing();
    const requesting = step(choosing.state, text("1"));
    const done = step(requesting.state, {
      kind: "effect_result",
      result: { type: "request_reunion", status: "self_registered" },
    });
    expect(done.state).toEqual({ flow: "idle" });
    const txt = joinReplies(done).toLowerCase();
    expect(txt).toContain("registraste");
    expect(txt).not.toContain("nuestro equipo");
    expect(serializeAll(done)).not.toContain("telefono");
  });

  it("resultado 'owner_unreachable' avisa honestamente que no hay via para contactar a quien registro", () => {
    const choosing = untilChoosing();
    const requesting = step(choosing.state, text("1"));
    const done = step(requesting.state, {
      kind: "effect_result",
      result: { type: "request_reunion", status: "owner_unreachable" },
    });
    expect(done.state).toEqual({ flow: "idle" });
    const txt = joinReplies(done).toLowerCase();
    expect(txt).toContain("no pudimos contactar");
    expect(txt).not.toContain("nuestro equipo");
    expect(serializeAll(done)).not.toContain("telefono");
  });

  it("texto mientras espera el resultado (requesting) se ignora sin responder", () => {
    const choosing = untilChoosing();
    const requesting = step(choosing.state, text("1"));
    const ignored = step(requesting.state, text("hola?"));
    expect(ignored.replies).toHaveLength(0);
    expect((ignored.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "requesting",
    );
  });

  it("/cancelar en 'choosing' vuelve al menu (comando global)", () => {
    const choosing = untilChoosing();
    const cancelled = step(choosing.state, cmd("/cancelar"));
    expect(cancelled.state).toEqual({ flow: "idle" });
  });
});

// ── Flujo buscar mascota ─────────────────────────────────────────────────────

describe("flujo buscar mascota", () => {
  it("el texto del boton 'Buscar mascota' inicia el flujo de mascotas", () => {
    const res = step(initialState, text(BUTTON.buscarMascota));
    expect(res.state.flow).toBe("search_pets");
    expect((res.state as Extract<ConversationState, { flow: "search_pets" }>).step).toBe("query");
  });

  it("el comando /mascota tambien inicia el flujo de mascotas", () => {
    const res = step(initialState, cmd("/mascota"));
    expect(res.state.flow).toBe("search_pets");
  });

  it("query -> emite search_pets -> resultados", () => {
    const started = step(initialState, text(BUTTON.buscarMascota));
    expect(started.state.flow).toBe("search_pets");

    const queried = step(started.state, text("Firulais perro"));
    expect(queried.replies).toHaveLength(0);
    const effect = queried.effect as Extract<Effect, { type: "search_pets" }>;
    expect(effect.type).toBe("search_pets");
    expect(effect.query).toBe("Firulais perro");
    expect((queried.state as Extract<ConversationState, { flow: "search_pets" }>).step).toBe(
      "searching",
    );

    const withResults = step(queried.state, {
      kind: "effect_result",
      result: {
        type: "search_pets",
        results: [synthPublicPet({ score: 0.88 })],
      },
    });
    expect(withResults.state).toEqual({ flow: "idle" });
    const txt = joinReplies(withResults);
    expect(txt).toContain("Firulais");
    expect(txt).toContain("perro");
    // Presentacion honesta: posible coincidencia + parecido ponderado (no certeza).
    expect(txt).toContain("posible coincidencia");
    expect(txt).toContain("88%");
  });

  it("cero resultados muestra mensaje claro y vuelve a idle", () => {
    const queried = run(initialState, [text(BUTTON.buscarMascota), text("ninguna")]);
    const empty = step(queried.state, {
      kind: "effect_result",
      result: { type: "search_pets", results: [] },
    });
    expect(empty.state).toEqual({ flow: "idle" });
    expect(joinReplies(empty)).toContain("No encontramos");
  });

  it("query vacio re-pide sin emitir efecto", () => {
    const started = step(initialState, text(BUTTON.buscarMascota));
    const res = step(started.state, text("   "));
    expect(res.effect).toBeUndefined();
    expect(res.state.flow).toBe("search_pets");
  });

  it("/ayuda interrumpe el flujo y vuelve a idle con el menu", () => {
    const started = step(initialState, text(BUTTON.buscarMascota));
    const helped = step(started.state, cmd("/ayuda"));
    expect(helped.state).toEqual({ flow: "idle" });
    expect(joinReplies(helped)).toContain("mascota");
  });

  it("el efecto search_pets no filtra contacto", () => {
    const res = run(initialState, [text(BUTTON.buscarMascota), text("alguna")]);
    const blob = serializeAll(res);
    expect(blob).not.toContain("contact_id");
    expect(blob).not.toContain("chat_id");
  });
});

// ── Flujo puntos de encuentro (zonas) ────────────────────────────────────────

describe("flujo puntos de encuentro", () => {
  it("entrar emite list_zones de inmediato (sin paso de query)", () => {
    const started = step(initialState, text(BUTTON.zonas));
    expect(started.state).toEqual({ flow: "browse_zones", step: "loading" });
    expect(started.replies).toHaveLength(0);
    const effect = started.effect as Extract<Effect, { type: "list_zones" }>;
    expect(effect.type).toBe("list_zones");
  });

  it("el comando /zonas tambien abre los puntos de encuentro", () => {
    const res = step(initialState, cmd("/zonas"));
    expect(res.state.flow).toBe("browse_zones");
    expect(res.effect?.type).toBe("list_zones");
  });

  it("effect_result con zonas las lista y vuelve a idle con el menu", () => {
    const started = step(initialState, text(BUTTON.zonas));
    const shown = step(started.state, {
      kind: "effect_result",
      result: {
        type: "list_zones",
        zones: [synthPublicZone({ nombre: "Plaza Bolivar", estado: "activa" })],
      },
    });
    expect(shown.state).toEqual({ flow: "idle" });
    const txt = joinReplies(shown);
    expect(txt).toContain("Plaza Bolivar");
    expect(txt).toContain("activa");
    expect(shown.replies.at(-1)?.buttons).toBeDefined();
  });

  it("lista vacia muestra el mensaje vacio y vuelve a idle", () => {
    const started = step(initialState, text(BUTTON.zonas));
    const empty = step(started.state, {
      kind: "effect_result",
      result: { type: "list_zones", zones: [] },
    });
    expect(empty.state).toEqual({ flow: "idle" });
    expect(joinReplies(empty)).toContain("Todavia no hay puntos de encuentro");
  });

  it("texto mientras carga se ignora sin emitir respuesta", () => {
    const started = step(initialState, text(BUTTON.zonas));
    const ignored = step(started.state, text("hola"));
    expect(ignored.state).toEqual({ flow: "browse_zones", step: "loading" });
    expect(ignored.replies).toHaveLength(0);
    expect(ignored.effect).toBeUndefined();
  });
});

// ── Flujo necesidades ────────────────────────────────────────────────────────

describe("flujo necesidades", () => {
  it("entrar emite list_needs de inmediato (sin paso de query)", () => {
    const started = step(initialState, text(BUTTON.necesidades));
    expect(started.state).toEqual({ flow: "browse_needs", step: "loading" });
    expect(started.replies).toHaveLength(0);
    expect(started.effect?.type).toBe("list_needs");
  });

  it("el comando /necesidades tambien abre las necesidades", () => {
    const res = step(initialState, cmd("/necesidades"));
    expect(res.state.flow).toBe("browse_needs");
    expect(res.effect?.type).toBe("list_needs");
  });

  it("effect_result con necesidades las lista ORDENADAS por urgencia y vuelve a idle", () => {
    const started = step(initialState, text(BUTTON.necesidades));
    const shown = step(started.state, {
      kind: "effect_result",
      result: {
        type: "list_needs",
        needs: [
          synthPublicNeed({ tipo: "agua", urgencia: "baja", descripcion: "detalle agua" }),
          synthPublicNeed({ tipo: "medicinas", urgencia: "critica", descripcion: "detalle medicinas" }),
          synthPublicNeed({ tipo: "comida", urgencia: "media", descripcion: "detalle comida" }),
        ],
      },
    });
    expect(shown.state).toEqual({ flow: "idle" });
    const txt = joinReplies(shown);
    // La mas urgente (critica) sale antes que la menos urgente (baja).
    expect(txt.indexOf("medicinas")).toBeLessThan(txt.indexOf("comida"));
    expect(txt.indexOf("comida")).toBeLessThan(txt.indexOf("agua"));
    expect(txt).toContain("[critica]");
    expect(shown.replies.at(-1)?.buttons).toBeDefined();
  });

  it("lista vacia muestra el mensaje vacio y vuelve a idle", () => {
    const started = step(initialState, text(BUTTON.necesidades));
    const empty = step(started.state, {
      kind: "effect_result",
      result: { type: "list_needs", needs: [] },
    });
    expect(empty.state).toEqual({ flow: "idle" });
    expect(joinReplies(empty)).toContain("no hay necesidades publicadas");
  });

  it("texto mientras carga se ignora sin emitir respuesta", () => {
    const started = step(initialState, text(BUTTON.necesidades));
    const ignored = step(started.state, text("hola"));
    expect(ignored.state).toEqual({ flow: "browse_needs", step: "loading" });
    expect(ignored.replies).toHaveLength(0);
  });
});

// ── Flujo borrar ─────────────────────────────────────────────────────────────

describe("flujo borrar", () => {
  it("lista mis registros -> elijo -> confirmo -> emite delete_person -> ok", () => {
    const started = step(initialState, text(BUTTON.borrar));
    expect(started.state.flow).toBe("delete");
    // Al entrar se listan MIS registros (sin pedir codigos): emite el efecto y carga.
    expect(started.effect).toEqual({ type: "list_my_persons" });
    expect((started.state as Extract<ConversationState, { flow: "delete" }>).step).toBe("loading");

    const listed = step(started.state, listMine([synthOwnedPerson()]));
    expect((listed.state as Extract<ConversationState, { flow: "delete" }>).step).toBe("choosing");
    // Muestra el nombre y botones para tocar; no expone contacto.
    expect(joinReplies(listed)).toContain("Persona Sintetica");
    expect(listed.replies.at(-1)?.buttons?.flat()).toContain("1");

    const chosen = step(listed.state, text("1"));
    expect((chosen.state as Extract<ConversationState, { flow: "delete" }>).step).toBe("confirm");
    // La confirmacion muestra el NOMBRE, no un codigo.
    expect(joinReplies(chosen)).toContain("Persona Sintetica");

    const confirmed = step(chosen.state, text(BUTTON.confirmar));
    expect(confirmed.replies).toHaveLength(0);
    const effect = confirmed.effect as Extract<Effect, { type: "delete_person" }>;
    expect(effect.type).toBe("delete_person");
    expect(effect.personId).toBe(SYNTH_PERSON_ID);

    const done = step(confirmed.state, {
      kind: "effect_result",
      result: { type: "delete_person", ok: true },
    });
    expect(done.state).toEqual({ flow: "idle" });
    expect(joinReplies(done)).toContain("borrado");
  });

  it("sin registros propios avisa y vuelve al menu (no pide codigos)", () => {
    const started = step(initialState, text(BUTTON.borrar));
    const listed = step(started.state, listMine([]));
    expect(listed.state).toEqual({ flow: "idle" });
    expect(joinReplies(listed).toLowerCase()).toContain("no encontramos registros");
  });

  it("numero fuera de la lista re-pide sin emitir efecto", () => {
    const started = step(initialState, text(BUTTON.borrar));
    const listed = step(started.state, listMine([synthOwnedPerson()]));
    const res = step(listed.state, text("9"));
    expect((res.state as Extract<ConversationState, { flow: "delete" }>).step).toBe("choosing");
    expect(res.effect).toBeUndefined();
    expect(joinReplies(res).toLowerCase()).toContain("no entendi");
  });
});

// ── Flujo rescatado (Fase D: "pregunta primero" — dueno vs. encontrador) ──────
//
// startFlow("mark_found") YA NO lista los registros de inmediato: primero pregunta
// quien es quien escribe respecto a la persona (dueno / encontrador). La rama
// DUENO rejoin-ea el flujo EXISTENTE sin cambios (lista -> elige -> confirma ->
// emite mark_found). La rama ENCONTRADOR se cubre en su propio describe (search).

/** Arranca /rescatado y elige la rama DUENO ("Yo lo registré"). */
function startMarkFoundAsOwner(): StepResult {
  const started = step(initialState, text(BUTTON.rescatado));
  return step(started.state, text("Yo lo registré"));
}

describe("flujo rescatado — pregunta primero (asking_role)", () => {
  it("al entrar pregunta el rol, SIN emitir ningun efecto todavia", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    expect(started.state).toEqual({ flow: "mark_found", step: "asking_role" });
    expect(started.effect).toBeUndefined();
    expect(joinReplies(started).toLowerCase()).toMatch(/registraste|encontraste/);
  });

  it("'Yo lo registré' entra a la rama DUENO: emite list_my_persons (rejoin sin cambios)", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const roleChosen = step(started.state, text("Yo lo registré"));
    expect(roleChosen.state).toEqual({ flow: "mark_found", step: "loading" });
    expect(roleChosen.effect).toEqual({ type: "list_my_persons" });
  });

  it("'Yo lo encontré' entra a la busqueda guiada con intent 'found'", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const roleChosen = step(started.state, text("Yo lo encontré"));
    expect(roleChosen.state).toMatchObject({ flow: "search", step: "nombre", intent: "found" });
    expect(roleChosen.effect).toBeUndefined();
  });

  it.each(["Yo lo registré", "lo registre", "yo lo registre", "registre"])(
    "acepta la variante natural DUENO '%s' (sin acento, minuscula)",
    (variant) => {
      const started = step(initialState, text(BUTTON.rescatado));
      const roleChosen = step(started.state, text(variant));
      expect(roleChosen.state.flow).toBe("mark_found");
      expect((roleChosen.state as Extract<ConversationState, { flow: "mark_found" }>).step).toBe(
        "loading",
      );
    },
  );

  it.each(["lo encontre", "encontre"])(
    "acepta la variante natural ENCONTRADOR '%s' (sin acento, minuscula)",
    (variant) => {
      const started = step(initialState, text(BUTTON.rescatado));
      const roleChosen = step(started.state, text(variant));
      expect(roleChosen.state).toMatchObject({ flow: "search", intent: "found" });
    },
  );

  it("una respuesta no reconocida RE-PIDE sin avanzar (sin default silencioso)", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const invalid = step(started.state, text("no se"));
    expect(invalid.state).toEqual({ flow: "mark_found", step: "asking_role" });
    expect(invalid.effect).toBeUndefined();
    expect(joinReplies(invalid).length).toBeGreaterThan(0);
  });

  // FIX B (judgment-day): asking_role no tenia escape con Cancelar. roleButtons()
  // solo mostraba las dos opciones de rol (a diferencia de confirmButtons()/
  // skipButtons(), que siempre incluyen Cancelar); tocar/escribir "Cancelar" caia
  // en el re-pedido generico, dejando a la persona atrapada salvo que supiera
  // escribir el comando /cancelar a mano.
  it("el teclado de asking_role incluye la fila Cancelar", () => {
    expect(roleButtons()).toContainEqual([BUTTON.cancelar]);
  });

  it("'Cancelar' en asking_role sale al menu (no queda atrapado en el loop)", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const cancelled = step(started.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });

  // FIX A (judgment-day): "soy familiar" es AMBIGUO — un familiar puede ser quien
  // registro a la persona desaparecida, o quien la ENCONTRO sin haber registrado a
  // nadie. Tratarlo como DUENO desviaba a un buscador legitimo a un callejon sin
  // salida (list_my_persons vacio -> "no encontramos registros tuyos"). Debe
  // RE-PEDIR, igual que cualquier otra entrada no reconocida.
  it("'soy familiar' es AMBIGUO: RE-PIDE sin avanzar (no asume dueno)", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const ambiguous = step(started.state, text("soy familiar"));
    expect(ambiguous.state).toEqual({ flow: "mark_found", step: "asking_role" });
    expect(ambiguous.effect).toBeUndefined();
    expect(ambiguous.effect).not.toMatchObject({ type: "list_my_persons" });
  });

  it("'familiar' (solo) tambien es AMBIGUO: RE-PIDE sin avanzar", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const ambiguous = step(started.state, text("familiar"));
    expect(ambiguous.state).toEqual({ flow: "mark_found", step: "asking_role" });
    expect(ambiguous.effect).toBeUndefined();
  });
});

describe("flujo rescatado — rama DUENO (rejoin sin cambios de comportamiento)", () => {
  it("lista mis registros -> elijo -> confirmo -> emite mark_found -> ok", () => {
    const roleChosen = startMarkFoundAsOwner();
    const listed = step(roleChosen.state, listMine([synthOwnedPerson()]));
    expect((listed.state as Extract<ConversationState, { flow: "mark_found" }>).step).toBe(
      "choosing",
    );

    const chosen = step(listed.state, text("1"));
    expect((chosen.state as Extract<ConversationState, { flow: "mark_found" }>).step).toBe(
      "confirm",
    );
    // La confirmacion muestra el NOMBRE elegido, no un codigo.
    expect(joinReplies(chosen)).toContain("Persona Sintetica");

    const confirmed = step(chosen.state, text(BUTTON.confirmar));
    expect(confirmed.replies).toHaveLength(0);
    const effect = confirmed.effect as Extract<Effect, { type: "mark_found" }>;
    expect(effect.type).toBe("mark_found");
    expect(effect.personId).toBe(SYNTH_PERSON_ID);

    const done = step(confirmed.state, {
      kind: "effect_result",
      result: { type: "mark_found", ok: true },
    });
    expect(done.state).toEqual({ flow: "idle" });
    expect(joinReplies(done)).toContain("encontrado");
  });

  it("ante un fallo (incluido 'no es el dueno') vuelve al menu con mensaje amable", () => {
    const roleChosen = startMarkFoundAsOwner();
    const listed = step(roleChosen.state, listMine([synthOwnedPerson()]));
    const chosen = step(listed.state, text("1"));
    const confirmed = step(chosen.state, text(BUTTON.confirmar));

    const failed = step(confirmed.state, {
      kind: "effect_result",
      result: { type: "mark_found", ok: false },
    });
    expect(failed.state).toEqual({ flow: "idle" });
    // No revela la causa (no confirma existencia ni pertenencia a un tercero).
    const out = joinReplies(failed);
    expect(out.toLowerCase()).toContain("no pudimos");
    expect(out).not.toContain("403");
    expect(out).not.toContain("dueno");
  });

  it("sin registros propios avisa y vuelve al menu (no pide codigos)", () => {
    const roleChosen = startMarkFoundAsOwner();
    const listed = step(roleChosen.state, listMine([]));
    expect(listed.state).toEqual({ flow: "idle" });
    expect(joinReplies(listed).toLowerCase()).toContain("no encontramos registros");
  });

  it("cancela en la confirmacion sin emitir mark_found", () => {
    const roleChosen = startMarkFoundAsOwner();
    const listed = step(roleChosen.state, listMine([synthOwnedPerson()]));
    const chosen = step(listed.state, text("1"));
    const cancelled = step(chosen.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });
});

// ── Flujo rescatado — rama ENCONTRADOR ("lo encontré", Fase D) ────────────────
//
// Reusa la MISMA busqueda guiada que el reencuentro (searchByName recorre nombre ->
// apellidos -> edad -> zona -> senas -> menor), pero con intent 'found': el paso
// 'choosing' usa un prompt distinto, retiene {id,nombre} y pasa por 'confirm_found'
// (eco del nombre) antes de emitir `report_rescatado` (en vez de `request_reunion`).

describe("flujo rescatado — rama ENCONTRADOR (intent 'found')", () => {
  /** Arranca /rescatado, elige "Yo lo encontré" y completa la busqueda guiada. */
  function untilFoundChoosing(query: string): StepResult {
    const started = step(initialState, text(BUTTON.rescatado));
    const asFinder = step(started.state, text("Yo lo encontré"));
    const queried = run(asFinder.state, [
      text(query), // nombre (ya en step 'nombre')
      text(BUTTON.omitir), // apellidos
      text(BUTTON.omitir), // edad
      text(BUTTON.omitir), // zona
      text(BUTTON.omitir), // senas
      text("no"), // menor -> adulto (dispara la busqueda)
    ]);
    return step(queried.state, {
      kind: "effect_result",
      result: { type: "search_persons", results: [synthPublicPerson({ score: 0.9 })] },
    });
  }

  it("con edad < 18 salta la pregunta de menor y marca menor (misma regla que reencuentro)", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const asFinder = step(started.state, text("Yo lo encontré"));
    const res = run(asFinder.state, [
      text("Pedro"), // nombre
      text(BUTTON.omitir), // apellidos
      text("12"), // edad => menor
      text(BUTTON.omitir), // zona
      text(BUTTON.omitir), // senas
    ]);
    // La regla es COMPARTIDA por ambos intents: sin paso 'menor', dispara la busqueda.
    const state = res.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.step).toBe("searching");
    expect(state.intent).toBe("found"); // el intent se propaga intacto
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.es_menor).toBe(true);
  });

  it("con edad >= 18 tambien salta y marca adulto en 'lo encontre'", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const asFinder = step(started.state, text("Yo lo encontré"));
    const res = run(asFinder.state, [
      text("Ana"),
      text(BUTTON.omitir),
      text("30"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
    ]);
    const state = res.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.step).toBe("searching");
    expect(state.intent).toBe("found");
    const effect = res.effect as Extract<Effect, { type: "search_persons" }>;
    expect(effect.es_menor).toBe(false);
  });

  it("resultados -> 'choosing' con prompt propio (no el de reencuentro), reteniendo id+nombre", () => {
    const choosing = untilFoundChoosing("Maria");
    const state = choosing.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.step).toBe("choosing");
    expect(state.intent).toBe("found");
    expect(state.foundCandidates).toEqual([{ id: SYNTH_PERSON_ID, nombre: "Persona Sintetica" }]);
    // NO es el prompt de reencuentro (que habla de "conectar"/pedir permiso).
    expect(joinReplies(choosing).toLowerCase()).not.toContain("conectar");
  });

  it("elegir un numero valido pasa a 'confirm_found' ecoando el nombre elegido", () => {
    const choosing = untilFoundChoosing("Maria");
    const confirming = step(choosing.state, text("1"));
    expect((confirming.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "confirm_found",
    );
    expect(confirming.effect).toBeUndefined();
    expect(joinReplies(confirming)).toContain("Persona Sintetica");
  });

  it("confirmar en 'confirm_found' emite report_rescatado con SOLO el personId (sin contacto)", () => {
    const choosing = untilFoundChoosing("Maria");
    const confirming = step(choosing.state, text("1"));
    const reporting = step(confirming.state, text(BUTTON.confirmar));
    expect(reporting.replies).toHaveLength(0);
    const effect = reporting.effect as Extract<Effect, { type: "report_rescatado" }>;
    expect(effect.type).toBe("report_rescatado");
    expect(effect.personId).toBe(SYNTH_PERSON_ID);
    expect(Object.keys(effect)).toEqual(["type", "personId"]);
    expect((reporting.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "reporting",
    );
    expect(serializeAll(reporting)).not.toContain("contact");
    expect(serializeAll(reporting)).not.toContain("telefono");
  });

  it("cancelar en 'choosing' (found) vuelve al menu sin emitir report_rescatado", () => {
    const choosing = untilFoundChoosing("Maria");
    const cancelled = step(choosing.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });

  it("numero fuera de rango en 'choosing' (found) re-pide sin expulsar", () => {
    const choosing = untilFoundChoosing("Maria");
    const out = step(choosing.state, text("5"));
    expect(out.effect).toBeUndefined();
    expect((out.state as Extract<ConversationState, { flow: "search" }>).step).toBe("choosing");
    expect(joinReplies(out).toLowerCase()).toContain("no entendi");
  });

  it("cancelar en 'confirm_found' vuelve al menu sin emitir report_rescatado", () => {
    const choosing = untilFoundChoosing("Maria");
    const confirming = step(choosing.state, text("1"));
    const cancelled = step(confirming.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });

  it("una respuesta que no es confirmar/cancelar en 'confirm_found' re-pide el eco", () => {
    const choosing = untilFoundChoosing("Maria");
    const confirming = step(choosing.state, text("1"));
    const again = step(confirming.state, text("que?"));
    expect((again.state as Extract<ConversationState, { flow: "search" }>).step).toBe(
      "confirm_found",
    );
    expect(again.effect).toBeUndefined();
    expect(joinReplies(again)).toContain("Persona Sintetica");
  });

  it("sin coincidencias reusa SEARCH_NO_RESULTS (igual que el reencuentro)", () => {
    const started = step(initialState, text(BUTTON.rescatado));
    const asFinder = step(started.state, text("Yo lo encontré"));
    const queried = run(asFinder.state, [
      text("nadie"),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text(BUTTON.omitir),
      text("no"),
    ]);
    const empty = step(queried.state, {
      kind: "effect_result",
      result: { type: "search_persons", results: [] },
    });
    expect(empty.state).toEqual({ flow: "idle" });
    expect(joinReplies(empty)).toContain("No encontramos");
  });

  it.each([
    ["queued", "notificamos"],
    // Copy HONESTA: sin "equipo" ni promesas de contacto; deriva a emergencias si urge.
    ["human_review", "servicios de emergencia"],
    ["consent_pending", "en curso"],
    // Split de la antigua cola de operador en dos mensajes honestos y distintos.
    ["self_registered", "registraste"],
    ["owner_unreachable", "no pudimos contactar"],
    ["failed", "no pudimos"],
    // FIX C (judgment-day): estado dedicado para canales sin paridad HTTP (hoy,
    // WhatsApp). Copy honesta, sin insinuar un reintento que jamas va a funcionar.
    ["unavailable", "no esta disponible"],
  ] as const)("resultado '%s' muestra el mensaje correspondiente y vuelve al menu", (status, expectedFragment) => {
    const choosing = untilFoundChoosing("Maria");
    const confirming = step(choosing.state, text("1"));
    const reporting = step(confirming.state, text(BUTTON.confirmar));
    const done = step(reporting.state, {
      kind: "effect_result",
      result: { type: "report_rescatado", status },
    });
    expect(done.state).toEqual({ flow: "idle" });
    expect(joinReplies(done).toLowerCase()).toContain(expectedFragment);
    expect(serializeAll(done)).not.toContain("telefono");
  });

  // REGRESION: el path 'reunion' (intent ausente) sigue emitiendo request_reunion,
  // NUNCA report_rescatado. Espeja "flujo reencuentro (buscador elige)" mas arriba.
  it("REGRESION: sin intent (reencuentro) sigue emitiendo request_reunion, no report_rescatado", () => {
    const queried = run(initialState, searchByName("Maria"));
    const withResults = step(queried.state, {
      kind: "effect_result",
      result: { type: "search_persons", results: [synthPublicPerson({ score: 0.9 })] },
    });
    const state = withResults.state as Extract<ConversationState, { flow: "search" }>;
    expect(state.intent).toBeUndefined();
    const chosen = step(withResults.state, text("1"));
    const effect = chosen.effect as Extract<Effect, { type: "request_reunion" }>;
    expect(effect.type).toBe("request_reunion");
  });
});

// ── /cancelar en mitad de un flujo ───────────────────────────────────────────

describe("/cancelar vuelve a idle limpiando el draft", () => {
  it("cancela en mitad del registro", () => {
    const midway = run(initialState, [
      text(BUTTON.registrar),
      text("Pedro"),
      text("Gomez"),
    ]);
    expect(midway.state.flow).toBe("register");

    const cancelled = step(midway.state, cmd("/cancelar"));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.replies[0]?.buttons).toBeDefined();
  });

  it("cancela en mitad de buscar y de borrar", () => {
    const search = run(initialState, [text(BUTTON.buscar)]);
    expect(step(search.state, cmd("/cancelar")).state).toEqual({ flow: "idle" });

    const del = run(initialState, [text(BUTTON.borrar)]);
    const listed = step(del.state, listMine([synthOwnedPerson()]));
    expect(step(listed.state, cmd("/cancelar")).state).toEqual({ flow: "idle" });
  });

  it("cancela en mitad de buscar mascota", () => {
    const pets = run(initialState, [text(BUTTON.buscarMascota)]);
    expect(pets.state.flow).toBe("search_pets");
    const cancelled = step(pets.state, cmd("/cancelar"));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.replies[0]?.buttons).toBeDefined();
  });
});

// ── Contrato de privacidad ───────────────────────────────────────────────────

describe("contrato de privacidad: ninguna Reply ni Effect filtra contacto", () => {
  const FORBIDDEN_CONTACT_ID = "99999999-9999-4999-8999-999999999999";
  // Telefono sintetico SIN formato venezolano real: prueba el filtrado de contacto
  // sin disparar el escaner de guardrails (que prohibe telefonos +58... versionados).
  const FORBIDDEN_PHONE = "000-000-0000";

  it("el efecto create_person no contiene contact_id ni telefono", () => {
    const res = run(initialState, [
      text(BUTTON.registrar),
      text("Carmen"),
      text("Rivas"),
      text("40"),
      text("Maracay"),
      text("Chaqueta verde"),
      text(BUTTON.confirmar),
    ]);
    const blob = serializeAll(res);
    expect(blob).not.toContain("contact_id");
    expect(blob).not.toContain("telefono");
    expect(blob).not.toContain("chat_id");
  });

  it("el efecto search_persons no incluye contacto sensible inesperado", () => {
    const res = run(initialState, searchByName("alguien"));
    const blob = serializeAll(res);
    expect(blob).not.toContain("contact_id");
    expect(blob).not.toContain("chat_id");
  });

  it("los resultados mostrados nunca incluyen contact_id aunque el adaptador lo cuele", () => {
    // Aunque un resultado trajera contacto, la vista publica ya lo excluye; aqui
    // verificamos que la maquina solo renderiza los campos publicos esperados.
    const queried = run(initialState, searchByName("alguien"));
    const withResults = step(queried.state, {
      kind: "effect_result",
      result: {
        type: "search_persons",
        // Inyectamos un objeto contaminado para asegurar que el render no lo expone.
        results: [
          {
            ...synthPublicPerson(),
            // @ts-expect-error contaminacion deliberada para el test de privacidad
            contact_id: FORBIDDEN_CONTACT_ID,
            // @ts-expect-error contaminacion deliberada para el test de privacidad
            telefono: FORBIDDEN_PHONE,
          },
        ],
      },
    });
    const blob = serializeAll(withResults);
    expect(blob).not.toContain(FORBIDDEN_CONTACT_ID);
    expect(blob).not.toContain(FORBIDDEN_PHONE);
  });
});

// FIX 2 (judgment-day): `isGlobalCommand` exportado (aditivo) para que los adaptadores
// reconozcan TODOS los comandos que la maquina atiende con prioridad en cualquier
// estado, sin mantener su propia lista corta desincronizada de `CMD_TO_FLOW`.
describe("isGlobalCommand (export aditivo para adaptadores)", () => {
  it("reconoce /start, /ayuda y /cancelar", () => {
    expect(isGlobalCommand("/start")).toBe(true);
    expect(isGlobalCommand("/ayuda")).toBe(true);
    expect(isGlobalCommand("/cancelar")).toBe(true);
  });

  it("reconoce los comandos que arrancan un flujo del menu (CMD_TO_FLOW)", () => {
    for (const cmd of [
      "/registrar",
      "/buscar",
      "/mascota",
      "/registrarmascota",
      "/borrar",
      "/rescatado",
      "/rescatada",
      "/mascota_rescatada",
      "/mascota_encontrada",
      "/zonas",
      "/puntos",
      "/necesidades",
    ]) {
      expect(isGlobalCommand(cmd), cmd).toBe(true);
    }
  });

  it("devuelve false para texto libre o comandos desconocidos", () => {
    expect(isGlobalCommand("Rocío")).toBe(false);
    expect(isGlobalCommand("/inventado")).toBe(false);
    expect(isGlobalCommand("")).toBe(false);
  });
});

// ── Flujo rescatado de MASCOTA (Slice 1: "pregunta primero" — dueno vs. encontrador) ──
//
// startFlow("mark_found_pet") NO lista de inmediato: primero pregunta el rol. La rama
// DUENO espeja mark_found (lista -> elige -> confirma -> emite mark_found_pet). La rama
// ENCONTRADOR muestra la copy honesta de "todavia no disponible" y termina — CRITICO:
// NUNCA enruta a la busqueda de personas (a diferencia de la persona, que si lo hace).

/** Arranca "Marcar mascota como encontrada" y elige la rama DUENO ("Yo la registré"). */
function startMarkFoundPetAsOwner(): StepResult {
  const started = step(initialState, text(BUTTON.rescatadoMascota));
  return step(started.state, text("Yo la registré"));
}

describe("flujo rescatado de mascota — pregunta primero (asking_role)", () => {
  it("al entrar pregunta el rol, SIN emitir ningun efecto todavia", () => {
    const started = step(initialState, text(BUTTON.rescatadoMascota));
    expect(started.state).toEqual({ flow: "mark_found_pet", step: "asking_role" });
    expect(started.effect).toBeUndefined();
    expect(joinReplies(started).toLowerCase()).toMatch(/registraste|encontraste/);
  });

  it("el comando /mascota_rescatada arranca el mismo flujo", () => {
    const started = step(initialState, cmd("/mascota_rescatada"));
    expect(started.state).toEqual({ flow: "mark_found_pet", step: "asking_role" });
    expect(started.effect).toBeUndefined();
  });

  it("'Yo la registré' entra a la rama DUENO: emite list_my_pets", () => {
    const started = step(initialState, text(BUTTON.rescatadoMascota));
    const roleChosen = step(started.state, text("Yo la registré"));
    expect(roleChosen.state).toEqual({ flow: "mark_found_pet", step: "loading" });
    expect(roleChosen.effect).toEqual({ type: "list_my_pets" });
  });

  it.each(["Yo la registré", "la registre", "yo la registre", "registre"])(
    "acepta la variante natural DUENO '%s' (sin acento, minuscula)",
    (variant) => {
      const started = step(initialState, text(BUTTON.rescatadoMascota));
      const roleChosen = step(started.state, text(variant));
      expect(roleChosen.state).toEqual({ flow: "mark_found_pet", step: "loading" });
      expect(roleChosen.effect).toEqual({ type: "list_my_pets" });
    },
  );

  it("una respuesta no reconocida RE-PIDE sin avanzar (sin default silencioso)", () => {
    const started = step(initialState, text(BUTTON.rescatadoMascota));
    const invalid = step(started.state, text("no se"));
    expect(invalid.state).toEqual({ flow: "mark_found_pet", step: "asking_role" });
    expect(invalid.effect).toBeUndefined();
    expect(joinReplies(invalid).length).toBeGreaterThan(0);
  });

  it("el teclado de asking_role incluye la fila Cancelar", () => {
    expect(roleButtonsPet()).toContainEqual([BUTTON.cancelar]);
  });

  it("'Cancelar' en asking_role sale al menu (no queda atrapado en el loop)", () => {
    const started = step(initialState, text(BUTTON.rescatadoMascota));
    const cancelled = step(started.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });
});

describe("flujo rescatado de mascota — rama DUENO", () => {
  it("lista mis mascotas -> elijo -> confirmo -> emite mark_found_pet -> ok", () => {
    const roleChosen = startMarkFoundPetAsOwner();
    const listed = step(roleChosen.state, listMinePets([synthOwnedPet()]));
    expect((listed.state as Extract<ConversationState, { flow: "mark_found_pet" }>).step).toBe(
      "choosing",
    );

    const chosen = step(listed.state, text("1"));
    expect((chosen.state as Extract<ConversationState, { flow: "mark_found_pet" }>).step).toBe(
      "confirm",
    );
    // La confirmacion muestra el NOMBRE elegido, no un codigo.
    expect(joinReplies(chosen)).toContain("Firulais");

    const confirmed = step(chosen.state, text(BUTTON.confirmar));
    expect(confirmed.replies).toHaveLength(0);
    const effect = confirmed.effect as Extract<Effect, { type: "mark_found_pet" }>;
    expect(effect.type).toBe("mark_found_pet");
    expect(effect.petId).toBe(SYNTH_PET_ID);

    const done = step(confirmed.state, {
      kind: "effect_result",
      result: { type: "mark_found_pet", ok: true },
    });
    expect(done.state).toEqual({ flow: "idle" });
    expect(joinReplies(done).toLowerCase()).toContain("encontrada");
  });

  it("una mascota sin nombre se confirma con un termino generico (no un codigo)", () => {
    const roleChosen = startMarkFoundPetAsOwner();
    const listed = step(roleChosen.state, listMinePets([synthOwnedPet({ nombre: null })]));
    const chosen = step(listed.state, text("1"));
    // No revela el id como "nombre": usa la copy generica.
    expect(joinReplies(chosen)).not.toContain(SYNTH_PET_ID);
    expect(joinReplies(chosen).toLowerCase()).toContain("mascota");
  });

  it("ante un fallo (incluido 'no es el dueno') vuelve al menu con mensaje amable", () => {
    const roleChosen = startMarkFoundPetAsOwner();
    const listed = step(roleChosen.state, listMinePets([synthOwnedPet()]));
    const chosen = step(listed.state, text("1"));
    const confirmed = step(chosen.state, text(BUTTON.confirmar));

    const failed = step(confirmed.state, {
      kind: "effect_result",
      result: { type: "mark_found_pet", ok: false },
    });
    expect(failed.state).toEqual({ flow: "idle" });
    const out = joinReplies(failed);
    expect(out.toLowerCase()).toContain("no pudimos");
    expect(out).not.toContain("403");
    expect(out).not.toContain("dueno");
  });

  it("sin mascotas propias avisa y vuelve al menu (no pide codigos)", () => {
    const roleChosen = startMarkFoundPetAsOwner();
    const listed = step(roleChosen.state, listMinePets([]));
    expect(listed.state).toEqual({ flow: "idle" });
    expect(joinReplies(listed).toLowerCase()).toContain("no encontramos mascotas");
  });

  it("cancela en la confirmacion sin emitir mark_found_pet", () => {
    const roleChosen = startMarkFoundPetAsOwner();
    const listed = step(roleChosen.state, listMinePets([synthOwnedPet()]));
    const chosen = step(listed.state, text("1"));
    const cancelled = step(chosen.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });

  it("un numero fuera de rango re-pide sin salir del flujo", () => {
    const roleChosen = startMarkFoundPetAsOwner();
    const listed = step(roleChosen.state, listMinePets([synthOwnedPet()]));
    const invalid = step(listed.state, text("9"));
    expect((invalid.state as Extract<ConversationState, { flow: "mark_found_pet" }>).step).toBe(
      "choosing",
    );
    expect(invalid.effect).toBeUndefined();
    expect(joinReplies(invalid).toLowerCase()).toContain("no entendi");
  });
});

describe("flujo rescatado de mascota — rama ENCONTRADOR (Slice 2: conectar con el dueno)", () => {
  type SearchPetsState = Extract<ConversationState, { flow: "search_pets" }>;

  it("'Yo la encontré' entra a la busqueda de MASCOTAS con intent 'found' (NO a personas)", () => {
    const started = step(initialState, text(BUTTON.rescatadoMascota));
    const asFinder = step(started.state, text("Yo la encontré"));
    expect(asFinder.state.flow).toBe("search_pets");
    expect((asFinder.state as SearchPetsState).intent).toBe("found");
    expect((asFinder.state as SearchPetsState).step).toBe("query");
    // Aun no busca: primero pide que mascota encontro.
    expect(asFinder.effect).toBeUndefined();
  });

  it("la rama ENCONTRADOR NUNCA enruta a la busqueda de PERSONAS ni reporta a una persona", () => {
    const started = step(initialState, text(BUTTON.rescatadoMascota));
    const asFinder = step(started.state, text("Yo la encontré"));
    // Nunca entra a flow:"search" (personas): eso reportaria/conectaria a una PERSONA.
    expect(asFinder.state.flow).not.toBe("search");
    expect(serializeAll(asFinder)).not.toContain("search_persons");
    expect(serializeAll(asFinder)).not.toContain("report_rescatado");
    expect(serializeAll(asFinder)).not.toContain("mark_found");
  });

  it("recorre encontraste -> busca -> elijo -> emite connect_found_pet con el petId elegido", () => {
    const s0 = step(initialState, text(BUTTON.rescatadoMascota));
    const s1 = step(s0.state, text(BUTTON.roleFinderPet));
    // query -> emite el efecto de busqueda de mascotas
    const s2 = step(s1.state, text("Firulais"));
    expect((s2.effect as Extract<Effect, { type: "search_pets" }>).type).toBe("search_pets");
    expect((s2.state as SearchPetsState).step).toBe("searching");

    // resultados -> paso de eleccion (choosing)
    const s3 = step(s2.state, {
      kind: "effect_result",
      result: { type: "search_pets", results: [synthPublicPet({ id: SYNTH_PET_ID, nombre: "Firulais" })] },
    });
    expect((s3.state as SearchPetsState).step).toBe("choosing");
    expect(joinReplies(s3)).toContain("Firulais");

    // elijo "1" -> emite connect_found_pet con el id de la mascota elegida
    const s4 = step(s3.state, text("1"));
    const eff = s4.effect as Extract<Effect, { type: "connect_found_pet" }>;
    expect(eff.type).toBe("connect_found_pet");
    expect(eff.petId).toBe(SYNTH_PET_ID);
    expect((s4.state as SearchPetsState).step).toBe("requesting");

    // 'requested' -> mensaje calido y vuelta a idle
    const s5 = step(s4.state, {
      kind: "effect_result",
      result: { type: "connect_found_pet", status: "requested" },
    });
    expect(s5.state).toEqual({ flow: "idle" });
    expect(joinReplies(s5).toLowerCase()).toContain("permiso");
  });

  it("resultados vacios: mensaje honesto y vuelve a idle SIN emitir connect_found_pet", () => {
    const walk = run(initialState, [
      text(BUTTON.rescatadoMascota),
      text(BUTTON.roleFinderPet),
      text("ninguna"),
    ]);
    const empty = step(walk.state, {
      kind: "effect_result",
      result: { type: "search_pets", results: [] },
    });
    expect(empty.state).toEqual({ flow: "idle" });
    expect(empty.effect).toBeUndefined();
    expect(joinReplies(empty)).toContain("No encontramos");
  });

  it("Cancelar en la eleccion vuelve al menu SIN emitir connect_found_pet", () => {
    const walk = run(initialState, [
      text(BUTTON.rescatadoMascota),
      text(BUTTON.roleFinderPet),
      text("Firu"),
    ]);
    const withResults = step(walk.state, {
      kind: "effect_result",
      result: { type: "search_pets", results: [synthPublicPet({ nombre: "Firu" })] },
    });
    const cancelled = step(withResults.state, text(BUTTON.cancelar));
    expect(cancelled.state).toEqual({ flow: "idle" });
    expect(cancelled.effect).toBeUndefined();
  });

  it("un numero fuera de rango re-pide sin expulsar ni emitir efecto", () => {
    const walk = run(initialState, [
      text(BUTTON.rescatadoMascota),
      text(BUTTON.roleFinderPet),
      text("Firu"),
    ]);
    const withResults = step(walk.state, {
      kind: "effect_result",
      result: { type: "search_pets", results: [synthPublicPet({ nombre: "Firu" })] },
    });
    const bad = step(withResults.state, text("9"));
    expect(bad.effect).toBeUndefined();
    expect((bad.state as SearchPetsState).step).toBe("choosing");
  });

  it("status 'unavailable' y 'failed' muestran su copy y vuelven a idle", () => {
    for (const status of ["unavailable", "failed"] as const) {
      const walk = run(initialState, [
        text(BUTTON.rescatadoMascota),
        text(BUTTON.roleFinderPet),
        text("Firu"),
      ]);
      const withResults = step(walk.state, {
        kind: "effect_result",
        result: { type: "search_pets", results: [synthPublicPet({ nombre: "Firu" })] },
      });
      const picked = step(withResults.state, text("1"));
      const done = step(picked.state, {
        kind: "effect_result",
        result: { type: "connect_found_pet", status },
      });
      expect(done.state, status).toEqual({ flow: "idle" });
      expect(done.effect).toBeUndefined();
    }
  });

  it.each(["la encontre", "yo la encontre", "encontre"])(
    "acepta la variante natural ENCONTRADOR '%s' y entra a search_pets found",
    (variant) => {
      const started = step(initialState, text(BUTTON.rescatadoMascota));
      const asFinder = step(started.state, text(variant));
      expect(asFinder.state.flow).toBe("search_pets");
      expect((asFinder.state as SearchPetsState).intent).toBe("found");
    },
  );

  it("una mascota SIN nombre puede elegirse igual (nombre opcional)", () => {
    const walk = run(initialState, [
      text(BUTTON.rescatadoMascota),
      text(BUTTON.roleFinderPet),
      text("perro"),
    ]);
    const withResults = step(walk.state, {
      kind: "effect_result",
      result: { type: "search_pets", results: [synthPublicPet({ id: SYNTH_PET_ID, nombre: null })] },
    });
    const picked = step(withResults.state, text("1"));
    const eff = picked.effect as Extract<Effect, { type: "connect_found_pet" }>;
    expect(eff.type).toBe("connect_found_pet");
    expect(eff.petId).toBe(SYNTH_PET_ID);
  });
});
