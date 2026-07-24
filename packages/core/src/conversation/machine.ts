import { edadSchema, personCreateSchema, petCreateSchema } from "../schemas.js";
import type { OwnedPerson, OwnedPet, PersonCreate, PetCreate } from "../schemas.js";
import { DEFAULT_FUENTE } from "../enums.js";
import { esMenor } from "../rules.js";
import * as M from "./messages.js";
import {
  initialState,
  type ConversationInput,
  type ConversationState,
  type Effect,
  type PetDraft,
  type RegisterDraft,
  type Reply,
  type RequestReunionResult,
  type SearchDraft,
  type StepResult,
} from "./state.js";

// Maquina de conversacion COMPARTIDA como REDUCER PURO.
//   step(state, input) -> { state, replies, effect? }
//
// Sin efectos secundarios: no toca red, BD ni Telegram. Es 100% testeable.
// Toda entrada del usuario se valida con los schemas de core antes de aceptarla;
// ante un dato invalido, la maquina RE-PIDE el dato (no avanza, no lanza).

// Comandos universales que el adaptador normaliza (en minusculas, con barra).
const CMD_START = "/start";
const CMD_HELP = "/ayuda";
const CMD_CANCEL = "/cancelar";
// Comandos con barra que INICIAN un flujo del menu. Incluye alias con y sin guion
// bajo para que coincidan con cualquier lista de comandos de BotFather (p. ej.
// /buscar_mascota y /buscarmascota apuntan al mismo flujo). /start, /ayuda y
// /cancelar se manejan aparte (no inician un flujo).
const CMD_TO_FLOW: Record<string, FlowChoice> = {
  "/registrar": "register",
  "/registrarpersona": "register",
  "/buscar": "search",
  "/buscarpersona": "search",
  "/mascota": "search_pets",
  "/buscarmascota": "search_pets",
  "/buscar_mascota": "search_pets",
  "/registrarmascota": "register_pet",
  "/registrar_mascota": "register_pet",
  "/borrar": "delete",
  "/rescatado": "mark_found",
  "/rescatada": "mark_found",
  "/mascota_rescatada": "mark_found_pet",
  "/mascota_encontrada": "mark_found_pet",
  "/zonas": "browse_zones",
  "/puntos": "browse_zones",
  "/necesidades": "browse_needs",
};

// Etiquetas de menu que, como texto, equivalen a elegir una opcion. Permite que
// el adaptador mande el texto del boton sin tener que mapearlo a un comando.
const MENU_TEXT: Record<
  string,
  | "register"
  | "register_pet"
  | "search"
  | "search_pets"
  | "browse_zones"
  | "browse_needs"
  | "delete"
  | "mark_found"
  | "mark_found_pet"
  | "help"
> = {
  [M.BUTTON.registrar.toLowerCase()]: "register",
  [M.BUTTON.registrarMascota.toLowerCase()]: "register_pet",
  [M.BUTTON.buscar.toLowerCase()]: "search",
  [M.BUTTON.buscarMascota.toLowerCase()]: "search_pets",
  [M.BUTTON.zonas.toLowerCase()]: "browse_zones",
  [M.BUTTON.necesidades.toLowerCase()]: "browse_needs",
  [M.BUTTON.rescatado.toLowerCase()]: "mark_found",
  [M.BUTTON.rescatadoMascota.toLowerCase()]: "mark_found_pet",
  [M.BUTTON.borrar.toLowerCase()]: "delete",
  [M.BUTTON.ayuda.toLowerCase()]: "help",
};

/** Normaliza una entrada corta: minusculas, sin espacios extremos ni acentos. */
function normalizeToken(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
}

// Sinonimos aceptados para confirmar / cancelar / omitir. La gente no escribe la
// etiqueta EXACTA del boton: bajo estres tipea "si", "ok", "dale", "no". Aceptamos
// lo natural para que el flujo no se trabe (CLAUDE.md: gente no tecnica, emergencia).
const CONFIRM_TOKENS: ReadonlySet<string> = new Set([
  normalizeToken(M.BUTTON.confirmar),
  "confirmo",
  "si",
  "s",
  "ok",
  "okay",
  "dale",
  "vale",
  "claro",
  "correcto",
  "yes",
  "y",
]);
const CANCEL_TOKENS: ReadonlySet<string> = new Set([
  normalizeToken(M.BUTTON.cancelar),
  "cancel",
  "no",
]);
const SKIP_TOKENS: ReadonlySet<string> = new Set([
  normalizeToken(M.BUTTON.omitir),
  "saltar",
  "skip",
  "-",
]);
// Salida explicita del paso de conectar (boton "No, volver al inicio"). Aceptamos el
// texto del boton mas variantes naturales para no atrapar a la gente en el flujo.
const NO_CONECTAR_TOKENS: ReadonlySet<string> = new Set([
  normalizeToken(M.BUTTON.noConectar),
  "volver al inicio",
  "volver",
  "inicio",
  "menu",
]);

// ── Helpers de construccion de salida ────────────────────────────────────────

function reply(text: string, buttons?: readonly (readonly string[])[]): Reply {
  return buttons ? { text, buttons } : { text };
}

function result(
  state: ConversationState,
  replies: readonly Reply[],
  effect?: Effect,
): StepResult {
  return effect ? { state, replies, effect } : { state, replies };
}

/** Vuelve a idle mostrando el menu principal (marcado para que el adaptador lo emita). */
function toMenu(text: string): StepResult {
  return result(initialState, [M.mainMenuReply(text)]);
}

// ── Entradas globales (comandos que aplican en cualquier estado) ─────────────

/**
 * Devuelve true si `command` (ya normalizado por el adaptador, p. ej. via su propio
 * mapa de alias) es un comando GLOBAL que la maquina atiende con prioridad en
 * cualquier estado (ver `handleGlobalCommand` y el paso 1 de `step`, mas abajo):
 * /start, /ayuda, /cancelar, o cualquier alias de `CMD_TO_FLOW` que arranca un flujo
 * del menu (/registrar, /buscar, /borrar, /rescatado, /puntos, /necesidades...).
 *
 * Exportado (aditivo) para que los adaptadores (Telegram/WhatsApp) puedan decidir si
 * un comando debe SALIR de un flujo propio del adaptador (p. ej. `unified_entry`, que
 * la maquina no modela) e ir SIEMPRE a `step`, en vez de tragarse como texto libre
 * del flujo. Antes de este export, cada adaptador mantenia su propia lista corta a
 * mano (p. ej. solo /ayuda y /cancelar), que quedaba desincronizada de `CMD_TO_FLOW`
 * apenas se agregaba un comando nuevo aqui.
 */
export function isGlobalCommand(command: string): boolean {
  return (
    command === CMD_START ||
    command === CMD_HELP ||
    command === CMD_CANCEL ||
    command in CMD_TO_FLOW
  );
}

function handleGlobalCommand(command: string): StepResult | null {
  switch (command) {
    case CMD_START:
      return toMenu(M.WELCOME);
    case CMD_HELP:
      return result(initialState, [reply(M.HELP), M.mainMenuReply(M.WELCOME)]);
    case CMD_CANCEL:
      // /cancelar limpia cualquier draft y vuelve a idle (requisito MVP).
      return toMenu(M.CANCELLED);
    default: {
      // Cualquier otro comando que inicie un flujo del menu (con alias BotFather).
      const flow = CMD_TO_FLOW[command];
      return flow ? startFlow(flow) : null;
    }
  }
}

/** Detecta si un texto del menu inicia un flujo; devuelve el arranque o null. */
function startFlowFromText(text: string): StepResult | null {
  const choice = MENU_TEXT[text.trim().toLowerCase()];
  if (!choice) return null;
  return startFlow(choice);
}

type FlowChoice =
  | "register"
  | "register_pet"
  | "search"
  | "search_pets"
  | "browse_zones"
  | "browse_needs"
  | "delete"
  | "mark_found"
  | "mark_found_pet"
  | "help";

function startFlow(choice: FlowChoice): StepResult {
  switch (choice) {
    case "register":
      return result(
        { flow: "register", step: "nombre", draft: {} },
        [reply(M.REGISTER_ASK_NOMBRE)],
      );
    case "register_pet":
      return result(
        { flow: "register_pet", step: "nombre", draft: {} },
        [reply(M.REGISTER_PET_ASK_NOMBRE, M.skipButtons())],
      );
    case "search":
      // Busqueda GUIADA: arranca pidiendo el nombre (salteable), igual que registrar.
      return result(
        { flow: "search", step: "nombre", draft: {} },
        [reply(M.SEARCH_ASK_NOMBRE, M.skipButtons())],
      );
    case "search_pets":
      return result(
        { flow: "search_pets", step: "query" },
        [reply(M.SEARCH_PET_ASK_QUERY)],
      );
    case "browse_zones":
      // Vista de solo lectura: sin paso de query. Emite el effect de inmediato y
      // queda en loading hasta que el adaptador re-inyecte la lista de zonas.
      return result({ flow: "browse_zones", step: "loading" }, [], { type: "list_zones" });
    case "browse_needs":
      // Igual que zonas: sin query, emite el effect y espera la lista de necesidades.
      return result({ flow: "browse_needs", step: "loading" }, [], { type: "list_needs" });
    case "delete":
      // Al entrar listamos los registros del DUENO (por canal). YA NO se pegan
      // codigos: emitimos el efecto y esperamos la lista (espeja browse_zones).
      return result({ flow: "delete", step: "loading" }, [], { type: "list_my_persons" });
    case "mark_found":
      // Fase D ("pregunta primero"): antes de listar, preguntamos si quien escribe
      // REGISTRO a la persona o la ENCONTRO (ver stepAskingRole, mas abajo).
      return result(
        { flow: "mark_found", step: "asking_role" },
        [reply(M.ASK_ROLE_PERSON, M.roleButtons())],
      );
    case "mark_found_pet":
      // Slice 1 de mascotas ("pregunta primero"): antes de listar, preguntamos si quien
      // escribe REGISTRO a la mascota o la ENCONTRO (ver stepAskingRolePet, mas abajo).
      return result(
        { flow: "mark_found_pet", step: "asking_role" },
        [reply(M.ASK_ROLE_PET, M.roleButtonsPet())],
      );
    case "help":
      return result(initialState, [reply(M.HELP), M.mainMenuReply(M.WELCOME)]);
  }
}

// ── Reducer principal ────────────────────────────────────────────────────────

/**
 * Funcion pura: dado un estado y una entrada, produce el nuevo estado, las
 * respuestas y, como mucho, un efecto para que el adaptador lo ejecute.
 */
export function step(state: ConversationState, input: ConversationInput): StepResult {
  // 1) Comandos globales tienen prioridad en cualquier estado.
  if (input.kind === "command") {
    const handled = handleGlobalCommand(input.command);
    if (handled) return handled;
    // Comando desconocido: no rompe el flujo; avisa y mantiene el estado.
    return result(state, [reply(M.UNKNOWN_COMMAND)]);
  }

  // 2) Despacho por flujo activo. Aqui `input` ya esta acotado a texto/resultado
  //    (los comandos retornaron arriba).
  switch (state.flow) {
    case "idle":
      return stepIdle(input);
    case "register":
      return stepRegister(state, input);
    case "register_pet":
      return stepRegisterPet(state, input);
    case "search":
      return stepSearch(state, input);
    case "search_pets":
      return stepSearchPets(state, input);
    case "browse_zones":
      return stepBrowseZones(state, input);
    case "browse_needs":
      return stepBrowseNeeds(state, input);
    case "delete":
      return stepDelete(state, input);
    case "mark_found":
      return stepMarkFound(state, input);
    case "mark_found_pet":
      return stepMarkFoundPet(state, input);
    default:
      // Red de seguridad: un `flow` que la maquina no modela (estado ajeno
      // deserializado, p. ej. `unified_entry`) NO puede devolver `undefined` y dejar
      // al adaptador sin respuesta (usuario colgado). Volvemos al menu de forma segura.
      return toMenu(M.WELCOME);
  }
}

/** Entrada acotada que reciben los handlers de flujo (sin comandos). */
type FlowInput = Extract<ConversationInput, { kind: "text" | "effect_result" }>;

// ── Flujo: idle / menu ───────────────────────────────────────────────────────

function stepIdle(
  input: Extract<ConversationInput, { kind: "text" | "effect_result" }>,
): StepResult {
  if (input.kind === "effect_result") {
    // No esperabamos un resultado en idle; lo ignoramos y reofrecemos el menu.
    return toMenu(M.WELCOME);
  }
  const started = startFlowFromText(input.text);
  if (started) return started;
  // Texto libre en idle: guiamos con el menu.
  return toMenu(M.WELCOME);
}

// ── Flujo: registrar persona ─────────────────────────────────────────────────

type RegisterState = Extract<ConversationState, { flow: "register" }>;

function stepRegister(state: RegisterState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    if (state.step !== "submitting" || input.result.type !== "create_person") {
      // Resultado inesperado: volvemos a 'confirm' (NO mantenemos el step actual, que
      // podria ser 'submitting' con botones muertos) reofreciendo confirmar sin perder
      // el draft, de modo que Confirmar/Cancelar siempre funcionen.
      return result(
        { flow: "register", step: "confirm", draft: state.draft },
        [reply(M.registerSummary(requireNombre(state.draft)), M.confirmButtons())],
      );
    }
    if (input.result.ok) {
      return toMenu(M.registerDone(input.result.id));
    }
    // El backend fallo: volvemos a 'confirm' (NO 'submitting') para que los botones
    // Confirmar/Cancelar vuelvan a funcionar y la persona pueda reintentar el envio
    // sin perder los datos cargados. En 'submitting' el texto se ignora y la dejaba
    // atascada (emergencia: un usuario trabado al registrar = una persona fuera del sistema).
    return result(
      { flow: "register", step: "confirm", draft: state.draft },
      [reply(M.REGISTER_FAILED, M.confirmButtons())],
    );
  }

  // input.kind === 'text'
  const text = input.text;
  switch (state.step) {
    case "nombre":
      return registerSetNombre(state.draft, text);
    case "apellidos":
      return registerSetOptionalTexto(state, text, "apellidos", "edad", M.REGISTER_ASK_EDAD, M.skipButtons());
    case "edad":
      return registerSetEdad(state, text);
    case "zona":
      return registerSetOptionalTexto(state, text, "zona", "descripcion", M.REGISTER_ASK_DESCRIPCION, M.skipButtons());
    case "descripcion":
      return registerSetDescripcion(state, text);
    case "confirm":
      return registerConfirm(state, text);
    case "submitting":
      // Esperando el effect_result; ignoramos el texto sin emitir respuesta.
      return result(state, []);
  }
}

/** El nombre es obligatorio: si queda vacio, re-pide sin avanzar. */
function registerSetNombre(draft: RegisterDraft, text: string): StepResult {
  const parsed = personCreateSchema.shape.nombre.safeParse(text);
  if (!parsed.success) {
    return result(
      { flow: "register", step: "nombre", draft },
      [reply(M.REGISTER_INVALID_NOMBRE)],
    );
  }
  return result(
    { flow: "register", step: "apellidos", draft: { ...draft, nombre: parsed.data } },
    [reply(M.REGISTER_ASK_APELLIDOS, M.skipButtons())],
  );
}

/** Edad opcional: vacio/Omitir => null; numero invalido => re-pide. */
function registerSetEdad(state: RegisterState, text: string): StepResult {
  if (isSkip(text)) {
    return advanceRegister(state, { edad: null }, "zona", M.REGISTER_ASK_ZONA, M.skipButtons());
  }
  const n = Number(text.trim());
  // Number("") es 0; exigimos que el texto sea realmente numerico.
  const looksNumeric = text.trim() !== "" && Number.isFinite(n);
  const parsed = looksNumeric ? edadSchema.safeParse(n) : { success: false as const };
  if (!parsed.success) {
    return result(
      { flow: "register", step: "edad", draft: state.draft },
      [reply(M.REGISTER_INVALID_EDAD, M.skipButtons())],
    );
  }
  return advanceRegister(state, { edad: parsed.data }, "zona", M.REGISTER_ASK_ZONA, M.skipButtons());
}

/**
 * Paso de texto opcional generico (apellidos, zona): Omitir => null; texto no
 * vacio => se valida con el schema correspondiente; vacio sin omitir => re-pide.
 */
function registerSetOptionalTexto(
  state: RegisterState,
  text: string,
  field: "apellidos" | "zona",
  nextStep: "edad" | "descripcion",
  nextPrompt: string,
  nextButtons: readonly (readonly string[])[],
): StepResult {
  if (isSkip(text)) {
    return advanceRegister(state, { [field]: null }, nextStep, nextPrompt, nextButtons);
  }
  const parsed = personCreateSchema.shape[field].safeParse(text);
  if (!parsed.success || parsed.data == null) {
    return result(
      { flow: "register", step: field, draft: state.draft },
      [reply(M.REGISTER_INVALID_TEXTO, M.skipButtons())],
    );
  }
  return advanceRegister(state, { [field]: parsed.data }, nextStep, nextPrompt, nextButtons);
}

/** Ultimo paso opcional (descripcion): tras el va el resumen + confirmacion. */
function registerSetDescripcion(state: RegisterState, text: string): StepResult {
  let value: string | null;
  if (isSkip(text)) {
    value = null;
  } else {
    const parsed = personCreateSchema.shape.descripcion.safeParse(text);
    if (!parsed.success || parsed.data == null) {
      return result(
        { flow: "register", step: "descripcion", draft: state.draft },
        [reply(M.REGISTER_INVALID_TEXTO, M.skipButtons())],
      );
    }
    value = parsed.data;
  }
  const draft: RegisterDraft = { ...state.draft, descripcion: value };
  return result(
    { flow: "register", step: "confirm", draft },
    [reply(M.registerSummary(requireNombre(draft)), M.confirmButtons())],
  );
}

/** En confirm: Confirmar => emite el efecto create_person; otro => re-pide resumen. */
function registerConfirm(state: RegisterState, text: string): StepResult {
  if (isCancel(text)) {
    // Cancelar desde la confirmacion: descartamos el borrador y volvemos al menu.
    return toMenu(M.CANCELLED);
  }
  if (!isConfirm(text)) {
    return result(state, [reply(M.registerSummary(requireNombre(state.draft)), M.confirmButtons())]);
  }
  const data = buildPersonCreate(state.draft);
  return result(
    { flow: "register", step: "submitting", draft: state.draft },
    [], // sin respuesta aun: la final llega tras el effect_result
    { type: "create_person", data },
  );
}

/** Construye el `PersonCreate` validado a partir del draft acumulado. */
function buildPersonCreate(draft: RegisterDraft): PersonCreate {
  // El registro nace propio/sin_verificar/desaparecida por los defaults del dominio;
  // aqui solo fijamos la fuente. NO incluimos contact_id (guardrail #1).
  return personCreateSchema.parse({
    nombre: draft.nombre,
    apellidos: draft.apellidos ?? undefined,
    edad: draft.edad ?? undefined,
    zona: draft.zona ?? undefined,
    descripcion: draft.descripcion ?? undefined,
    fuente: DEFAULT_FUENTE,
  });
}

/** Avanza el registro fusionando el draft y pasando al siguiente paso. */
function advanceRegister(
  state: RegisterState,
  patch: Partial<RegisterDraft>,
  nextStep: RegisterState["step"],
  prompt: string,
  buttons?: readonly (readonly string[])[],
): StepResult {
  const draft: RegisterDraft = { ...state.draft, ...patch };
  return result({ flow: "register", step: nextStep, draft }, [reply(prompt, buttons)]);
}

/** Garantiza que el resumen siempre recibe un nombre (ya validado antes). */
function requireNombre(draft: RegisterDraft): RegisterDraft & { nombre: string } {
  return { ...draft, nombre: draft.nombre ?? "" };
}

// ── Flujo: registrar mascota ─────────────────────────────────────────────────

type RegisterPetState = Extract<ConversationState, { flow: "register_pet" }>;

/** Pasos de texto opcional del registro de mascota y a que paso saltan. */
const PET_NEXT: Record<
  "nombre" | "tipo" | "raza",
  { field: "nombre" | "tipo" | "raza"; nextStep: "tipo" | "raza" | "zona"; prompt: string }
> = {
  nombre: { field: "nombre", nextStep: "tipo", prompt: M.REGISTER_PET_ASK_TIPO },
  tipo: { field: "tipo", nextStep: "raza", prompt: M.REGISTER_PET_ASK_RAZA },
  raza: { field: "raza", nextStep: "zona", prompt: M.REGISTER_PET_ASK_ZONA },
};

function stepRegisterPet(state: RegisterPetState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    if (state.step !== "submitting" || input.result.type !== "create_pet") {
      // Resultado inesperado: volvemos a 'confirm' (NO mantenemos el step actual, que
      // podria ser 'submitting' con botones muertos) reofreciendo confirmar sin perder
      // el draft, de modo que Confirmar/Cancelar siempre funcionen.
      return result(
        { flow: "register_pet", step: "confirm", draft: state.draft },
        [reply(M.petSummary(state.draft), M.confirmButtons())],
      );
    }
    if (input.result.ok) {
      return toMenu(M.registerPetDone(input.result.id));
    }
    // El backend fallo: volvemos a 'confirm' (NO 'submitting') para que los botones
    // Confirmar/Cancelar vuelvan a funcionar y se pueda reintentar el envio sin perder
    // los datos cargados (en 'submitting' el texto se ignora y dejaba el flujo atascado).
    return result(
      { flow: "register_pet", step: "confirm", draft: state.draft },
      [reply(M.REGISTER_PET_FAILED, M.confirmButtons())],
    );
  }

  // input.kind === 'text'
  const text = input.text;
  switch (state.step) {
    case "nombre":
    case "tipo":
    case "raza":
      return registerPetSetOptionalTexto(state, text, PET_NEXT[state.step]);
    case "zona":
      return registerPetSetZona(state, text);
    case "confirm":
      return registerPetConfirm(state, text);
    case "submitting":
      // Esperando el effect_result; ignoramos el texto sin emitir respuesta.
      return result(state, []);
  }
}

/**
 * Paso de texto opcional (nombre/tipo/raza): Omitir => null; texto no vacio => se
 * valida con el schema; vacio sin omitir => re-pide el mismo paso. Avanza al siguiente.
 */
function registerPetSetOptionalTexto(
  state: RegisterPetState,
  text: string,
  next: { field: "nombre" | "tipo" | "raza"; nextStep: "tipo" | "raza" | "zona"; prompt: string },
): StepResult {
  if (isSkip(text)) {
    return advanceRegisterPet(state, { [next.field]: null }, next.nextStep, next.prompt);
  }
  const parsed = petCreateSchema.shape[next.field].safeParse(text);
  if (!parsed.success || parsed.data == null) {
    return result(
      { flow: "register_pet", step: next.field, draft: state.draft },
      [reply(M.REGISTER_PET_INVALID_TEXTO, M.skipButtons())],
    );
  }
  return advanceRegisterPet(state, { [next.field]: parsed.data }, next.nextStep, next.prompt);
}

/** Ultimo paso opcional (zona): tras el va el resumen + confirmacion. */
function registerPetSetZona(state: RegisterPetState, text: string): StepResult {
  let value: string | null;
  if (isSkip(text)) {
    value = null;
  } else {
    const parsed = petCreateSchema.shape.zona.safeParse(text);
    if (!parsed.success || parsed.data == null) {
      return result(
        { flow: "register_pet", step: "zona", draft: state.draft },
        [reply(M.REGISTER_PET_INVALID_TEXTO, M.skipButtons())],
      );
    }
    value = parsed.data;
  }
  const draft: PetDraft = { ...state.draft, zona: value };
  return result(
    { flow: "register_pet", step: "confirm", draft },
    [reply(M.petSummary(draft), M.confirmButtons())],
  );
}

/**
 * En confirm: Cancelar => menu; Confirmar con al menos un dato => emite create_pet;
 * Confirmar con TODO vacio => re-pide desde nombre (una mascota sin dato no sirve
 * para buscar); cualquier otra respuesta => re-muestra el resumen.
 */
function registerPetConfirm(state: RegisterPetState, text: string): StepResult {
  if (isCancel(text)) {
    return toMenu(M.CANCELLED);
  }
  if (!isConfirm(text)) {
    return result(state, [reply(M.petSummary(state.draft), M.confirmButtons())]);
  }
  if (petDraftIsEmpty(state.draft)) {
    // Sin ningun dato no se puede buscar: volvemos a pedir desde el nombre.
    return result(
      { flow: "register_pet", step: "nombre", draft: {} },
      [reply(M.REGISTER_PET_EMPTY), reply(M.REGISTER_PET_ASK_NOMBRE, M.skipButtons())],
    );
  }
  const data = buildPetCreate(state.draft);
  return result(
    { flow: "register_pet", step: "submitting", draft: state.draft },
    [], // sin respuesta aun: la final llega tras el effect_result
    { type: "create_pet", data },
  );
}

/** Una mascota sin nombre, tipo, raza ni zona es inutil para buscar. */
function petDraftIsEmpty(draft: PetDraft): boolean {
  const fields = [draft.nombre, draft.tipo, draft.raza, draft.zona];
  return fields.every((v) => v == null || v === "");
}

/** Construye el `PetCreate` validado a partir del draft acumulado. */
function buildPetCreate(draft: PetDraft): PetCreate {
  // El registro nace estado/verificacion por defecto del dominio; aqui solo fijamos
  // la fuente. NO incluimos contact_id (guardrail #1): el vinculo lo gestiona el canal.
  return petCreateSchema.parse({
    nombre: draft.nombre ?? undefined,
    tipo: draft.tipo ?? undefined,
    raza: draft.raza ?? undefined,
    zona: draft.zona ?? undefined,
    fuente: DEFAULT_FUENTE,
  });
}

/** Avanza el registro de mascota fusionando el draft y pasando al siguiente paso. */
function advanceRegisterPet(
  state: RegisterPetState,
  patch: Partial<PetDraft>,
  nextStep: RegisterPetState["step"],
  prompt: string,
): StepResult {
  const draft: PetDraft = { ...state.draft, ...patch };
  return result({ flow: "register_pet", step: nextStep, draft }, [reply(prompt, M.skipButtons())]);
}

// ── Flujo: buscar (GUIADO, espeja registrar) ──────────────────────────────────

type SearchState = Extract<ConversationState, { flow: "search" }>;

function stepSearch(state: SearchState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    // Resultado de la BUSQUEDA: reencuentro ofrece conectar; "lo encontré" (Fase D,
    // intent 'found') ofrece confirmar el nombre antes de reportar.
    if (state.step === "searching" && input.result.type === "search_persons") {
      const { results } = input.result;
      if (results.length === 0) {
        // Sin coincidencias: volvemos a idle con el menu.
        return result(initialState, [reply(M.SEARCH_NO_RESULTS), M.mainMenuReply(M.WELCOME)]);
      }
      if (state.intent === "found") {
        // Con coincidencias: pasamos a 'choosing' guardando {id,nombre} (necesitamos
        // el nombre para el eco de confirmacion en 'confirm_found').
        const foundCandidates = results.map((r) => ({ id: r.id, nombre: r.nombre }));
        return result(
          { flow: "search", step: "choosing", intent: "found", foundCandidates },
          [
            reply(M.searchResults(results)),
            reply(M.foundPickPrompt(results.length), M.pickPersonButtons(results.length)),
          ],
        );
      }
      // Con coincidencias: pasamos a 'choosing' guardando los ids PUBLICOS en orden.
      // El buscador podra elegir UNO por su numero para iniciar el reencuentro.
      const candidates = results.map((r) => r.id);
      return result(
        { flow: "search", step: "choosing", candidates },
        [
          reply(M.searchResults(results)),
          // Botones para TOCAR (1, 2...) + "No, volver al inicio": evita confundir
          // "su numero" con un telefono, que dejaba a la gente colgada.
          reply(M.searchConnectPrompt(results.length), M.connectButtons(results.length)),
        ],
      );
    }
    // Resultado de la SOLICITUD de reencuentro: mensaje calido segun el estado.
    if (state.step === "requesting" && input.result.type === "request_reunion") {
      const REUNION_REQUEST_MESSAGES: Record<
        RequestReunionResult["status"],
        string
      > = {
        requested: M.REUNION_REQUESTED,
        minor: M.REUNION_MINOR_BLOCKED,
        human_review: M.REUNION_HUMAN_REVIEW,
        // Reusa la copy honesta del flujo "lo encontré" (misma capa de mensajes): el
        // texto es identico en ambos flujos y con una unica fuente evitamos drift.
        self_registered: M.FOUND_SELF_REGISTERED,
        owner_unreachable: M.FOUND_OWNER_UNREACHABLE,
        failed: M.REUNION_REQUEST_FAILED,
      };
      const message = REUNION_REQUEST_MESSAGES[input.result.status];
      return result(initialState, [reply(message), M.mainMenuReply(M.WELCOME)]);
    }
    // Resultado del REPORTE "lo encontré" (Fase D): mensaje calido segun el estado.
    if (state.step === "reporting" && input.result.type === "report_rescatado") {
      const message = M.reportRescatadoMessage(input.result.status);
      return result(initialState, [reply(message), M.mainMenuReply(M.WELCOME)]);
    }
    // Resultado inesperado para el paso actual: reofrecemos la busqueda desde el inicio.
    return result(
      { flow: "search", step: "nombre", draft: {} },
      [reply(M.SEARCH_ASK_NOMBRE, M.skipButtons())],
    );
  }

  // input.kind === 'text'
  if (state.step === "searching" || state.step === "requesting" || state.step === "reporting") {
    // Esperando un resultado del adaptador; ignoramos texto.
    return result(state, []);
  }

  if (state.step === "choosing") {
    if (state.intent === "found") {
      return searchChoosingFound(state.foundCandidates ?? [], input.text);
    }
    // El buscador elige a quien conectar TOCANDO el boton con su numero de la lista.
    const candidates = state.candidates ?? [];
    // Boton explicito "No, volver al inicio": unica salida sin conectar. Asi un numero
    // mal escrito NO expulsa en silencio (lo que confundia a la gente); re-pedimos.
    if (isNoConectar(input.text)) {
      return toMenu(M.CANCELLED);
    }
    const personId = pickCandidate(input.text, candidates);
    if (personId === null) {
      // No es un numero valido de la lista: re-pedimos sin expulsar, manteniendo los
      // botones para que solo tenga que tocar. (Para salir, el boton de arriba.)
      return result(
        { flow: "search", step: "choosing", candidates },
        [reply(M.REUNION_REQUEST_INVALID, M.connectButtons(candidates.length))],
      );
    }
    // Emite el efecto de reencuentro; el adaptador anade el canal del buscador y el
    // backend pide el consentimiento de la otra parte. Sin contacto aqui (guardrail #1).
    return result(
      { flow: "search", step: "requesting", candidates },
      [],
      { type: "request_reunion", personId },
    );
  }

  if (state.step === "confirm_found") {
    return searchConfirmFound(state.chosen, input.text);
  }

  // Pasos GUIADOS de recoleccion: cada uno salteable (espeja el registro de persona).
  const draft = state.draft ?? {};
  const intent = state.intent;
  const text = input.text;
  switch (state.step) {
    case "nombre":
      return searchSetOptionalTexto(
        draft,
        text,
        "nombre",
        "apellidos",
        M.SEARCH_ASK_APELLIDOS,
        intent,
      );
    case "apellidos":
      return searchSetOptionalTexto(draft, text, "apellidos", "edad", M.SEARCH_ASK_EDAD, intent);
    case "edad":
      return searchSetEdad(draft, text, intent);
    case "zona":
      return searchSetOptionalTexto(
        draft,
        text,
        "zona",
        "descripcion",
        M.SEARCH_ASK_DESCRIPCION,
        intent,
      );
    case "descripcion":
      return searchSetDescripcion(draft, text, intent);
    case "menor":
      return searchSetMenor(draft, text, intent);
  }
}

/**
 * Rama 'choosing' con intent 'found' (Fase D): elige a la persona encontrada de la
 * lista TOCANDO su numero. Espeja `pickCandidate`/'choosing' del reencuentro, pero
 * retiene {id,nombre} (necesario para el eco de 'confirm_found') y usa Cancelar en
 * vez de "No, volver al inicio" (mismo patron que elegir de TUS registros).
 */
function searchChoosingFound(
  candidates: readonly { readonly id: string; readonly nombre: string }[],
  text: string,
): StepResult {
  if (isCancel(text)) {
    return toMenu(M.CANCELLED);
  }
  const chosen = pickFoundCandidate(text, candidates);
  if (chosen === null) {
    return result(
      { flow: "search", step: "choosing", intent: "found", foundCandidates: candidates },
      [reply(M.FOUND_PICK_INVALID, M.pickPersonButtons(candidates.length))],
    );
  }
  return result(
    { flow: "search", step: "confirm_found", intent: "found", chosen },
    [reply(M.foundConfirm(chosen.nombre), M.confirmButtons())],
  );
}

/**
 * Rama 'confirm_found' (Fase D): confirma antes de avisar a quien registro a la
 * persona. Cancelar => menu; Confirmar => emite `report_rescatado` con SOLO el id
 * (guardrail #1); cualquier otra respuesta re-pide el eco del nombre.
 */
function searchConfirmFound(
  chosenState: { readonly id: string; readonly nombre: string } | undefined,
  text: string,
): StepResult {
  const chosen = chosenState ?? { id: "", nombre: "" };
  if (isCancel(text)) {
    return toMenu(M.CANCELLED);
  }
  if (!isConfirm(text)) {
    return result(
      { flow: "search", step: "confirm_found", intent: "found", chosen },
      [reply(M.foundConfirm(chosen.nombre), M.confirmButtons())],
    );
  }
  return result(
    { flow: "search", step: "reporting", intent: "found", chosen },
    [],
    { type: "report_rescatado", personId: chosen.id },
  );
}

/**
 * Resuelve la persona elegida por quien dice haberla encontrado (Fase D). Acepta un
 * numero 1..N (1-indexado, como se muestra). Devuelve null si el texto no es un
 * numero valido dentro del rango.
 */
function pickFoundCandidate(
  text: string,
  candidates: readonly { readonly id: string; readonly nombre: string }[],
): { readonly id: string; readonly nombre: string } | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > candidates.length) return null;
  return candidates[n - 1] ?? null;
}

/**
 * Construye el estado 'search' para un paso guiado, preservando `intent` SOLO si
 * viene definido (exactOptionalPropertyTypes no permite asignar `intent: undefined`
 * explicitamente). Ausente => 'reunion' (DEFAULT), como antes de la Fase D.
 */
function searchStepState(
  step: "nombre" | "apellidos" | "edad" | "zona" | "descripcion" | "menor" | "searching",
  draft: SearchDraft,
  intent: "reunion" | "found" | undefined,
): ConversationState {
  const state: {
    flow: "search";
    step: typeof step;
    draft: SearchDraft;
    intent?: "reunion" | "found";
  } = { flow: "search", step, draft };
  if (intent !== undefined) state.intent = intent;
  return state;
}

/**
 * Paso de texto opcional (nombre/apellidos/zona): Omitir => null; texto no vacio => se
 * valida con el schema de persona; vacio sin omitir => re-pide el mismo paso. Avanza al
 * siguiente paso guiado de la busqueda. `intent` se propaga sin tocar (Fase D).
 */
function searchSetOptionalTexto(
  draft: SearchDraft,
  text: string,
  field: "nombre" | "apellidos" | "zona",
  nextStep: "apellidos" | "edad" | "descripcion",
  nextPrompt: string,
  intent: "reunion" | "found" | undefined,
): StepResult {
  if (isCancel(text)) {
    // FIX E (judgment-day): skipButtons() SIEMPRE muestra un boton Cancelar, pero
    // este paso solo atendia Omitir; "Cancelar" se guardaba como si fuera el dato
    // (nombre/apellidos/zona) y el flujo avanzaba, dejando a la persona atrapada.
    // Aplica a AMBOS caminos que comparten este reductor: reencuentro (intent
    // ausente) y "lo encontré" (intent 'found').
    return toMenu(M.CANCELLED);
  }
  if (isSkip(text)) {
    return advanceSearch({ ...draft, [field]: null }, nextStep, nextPrompt, intent);
  }
  // Reusamos los schemas de persona: nombre/apellidos/zona comparten validacion de texto.
  const shape =
    field === "nombre" ? personCreateSchema.shape.nombre : personCreateSchema.shape[field];
  const parsed = shape.safeParse(text);
  if (!parsed.success || parsed.data == null) {
    return result(
      searchStepState(field, draft, intent),
      [reply(M.SEARCH_INVALID_TEXTO, M.skipButtons())],
    );
  }
  return advanceSearch({ ...draft, [field]: parsed.data }, nextStep, nextPrompt, intent);
}

/** Edad opcional de la busqueda: vacio/Omitir => null; numero invalido => re-pide. */
function searchSetEdad(
  draft: SearchDraft,
  text: string,
  intent: "reunion" | "found" | undefined,
): StepResult {
  if (isCancel(text)) {
    // FIX E (judgment-day): ver nota en searchSetOptionalTexto.
    return toMenu(M.CANCELLED);
  }
  if (isSkip(text)) {
    return advanceSearch({ ...draft, edad: null }, "zona", M.SEARCH_ASK_ZONA, intent);
  }
  const n = Number(text.trim());
  // Number("") es 0; exigimos que el texto sea realmente numerico.
  const looksNumeric = text.trim() !== "" && Number.isFinite(n);
  const parsed = looksNumeric ? edadSchema.safeParse(n) : { success: false as const };
  if (!parsed.success) {
    return result(
      searchStepState("edad", draft, intent),
      [reply(M.SEARCH_INVALID_EDAD, M.skipButtons())],
    );
  }
  return advanceSearch({ ...draft, edad: parsed.data }, "zona", M.SEARCH_ASK_ZONA, intent);
}

/**
 * Ultimo paso guiado (senas/descripcion): Omitir => null; texto no vacio => se valida.
 * Tras el, si hay AL MENOS UN dato se dispara la busqueda; si todo quedo vacio, no se
 * busca con vacio: se pide amablemente al menos un dato y se reinicia la recoleccion.
 */
function searchSetDescripcion(
  draft: SearchDraft,
  text: string,
  intent: "reunion" | "found" | undefined,
): StepResult {
  if (isCancel(text)) {
    // FIX E (judgment-day): ver nota en searchSetOptionalTexto.
    return toMenu(M.CANCELLED);
  }
  let value: string | null;
  if (isSkip(text)) {
    value = null;
  } else {
    const parsed = personCreateSchema.shape.descripcion.safeParse(text);
    if (!parsed.success || parsed.data == null) {
      return result(
        searchStepState("descripcion", draft, intent),
        [reply(M.SEARCH_INVALID_TEXTO, M.skipButtons())],
      );
    }
    value = parsed.data;
  }
  const full: SearchDraft = { ...draft, descripcion: value };
  if (searchDraftIsEmpty(full)) {
    // Sin ningun dato no se puede buscar: re-pedimos desde el nombre (al menos un dato).
    return result(
      searchStepState("nombre", {}, intent),
      [reply(M.SEARCH_EMPTY), reply(M.SEARCH_ASK_NOMBRE, M.skipButtons())],
    );
  }
  // Si la edad ya se recogio, NO se vuelve a preguntar si es menor: la edad ya lo
  // dice. Se DERIVA es_menor de la edad declarada (regla de dominio esMenor, umbral
  // 18) y se busca directo. Decision de producto: no re-preguntar un dato que el
  // usuario ya dio.
  //
  // Nota de seguridad: la edad se pide "aproximadamente", asi que este es_menor es
  // una SEÑAL del buscador, no la verdad — y NO es el gate de proteccion de menores.
  // Los gates reales (guardrail #2) usan el registro PROPIO de la persona registrada
  // (isMinorById en services/rescatado.ts y reunion-connect.ts), no la declaracion
  // del buscador; ese gate queda intacto pase lo que pase con esta señal. Solo cuando
  // la edad se OMITIO (null) se pregunta de forma explicita: no hay dato del que derivar.
  if (full.edad != null) {
    const derivado: SearchDraft = {
      ...full,
      es_menor: esMenor({ edad: full.edad, tieneRefuerzoMinors: false }),
    };
    return result(
      searchStepState("searching", derivado, intent),
      [],
      buildSearchEffect(derivado),
    );
  }
  // Edad omitida: sin dato del que derivar, se recoge es_menor de forma explícita.
  return result(
    searchStepState("menor", full, intent),
    [reply(M.SEARCH_ASK_MENOR, M.menorButtons())],
  );
}

// Tokens para la pregunta de menor (R2-4a): sí / no.
const MENOR_SI_TOKENS: ReadonlySet<string> = new Set([
  "si",
  "sí",
  "s",
  "yes",
  "y",
  "menor",
  normalizeToken("Sí"),
]);

const MENOR_NO_TOKENS: ReadonlySet<string> = new Set([
  "no",
  "n",
  "adulto",
  "adulta",
  "mayor",
  normalizeToken("No"),
]);

// Tokens para la pregunta de rol (Fase D, "pregunta primero"): dueno / encontrador.
// Espeja el patron de MENOR_*_TOKENS: la etiqueta normalizada del boton + variantes
// naturales sin acento en minuscula, para que el teclado de texto de WhatsApp
// tambien funcione (no solo el toque del boton).
const ROLE_OWNER_TOKENS: ReadonlySet<string> = new Set([
  normalizeToken(M.BUTTON.roleOwner),
  "lo registre",
  "yo lo registre",
  "registre",
  "soy quien lo registro",
]);
// NOTA (judgment-day FIX A): "soy familiar" / "familiar" NO son tokens de dueno.
// Un familiar puede ser quien registro a la persona desaparecida, o quien la
// ENCONTRO sin haber registrado a nadie: es AMBIGUO. Tratarlo como dueno desviaba
// a un buscador legitimo a un callejon sin salida (list_my_persons vacio ->
// "no encontramos registros tuyos", sin ofrecerle nunca la rama encontrador).
// Debe caer en el re-pedido de `stepAskingRole` (guardrail: sin default
// silencioso ante una respuesta ambigua).

const ROLE_FINDER_TOKENS: ReadonlySet<string> = new Set([
  normalizeToken(M.BUTTON.roleFinder),
  "lo encontre",
  "yo lo encontre",
  "encontre",
  "lo encontre yo",
]);

// Tokens de rol para MASCOTAS (Slice 1). Espejan ROLE_*_TOKENS con el femenino ("la").
// Igual criterio: la etiqueta normalizada del boton + variantes naturales sin acento en
// minuscula, para que el teclado de texto de WhatsApp funcione (no solo el toque).
const ROLE_OWNER_PET_TOKENS: ReadonlySet<string> = new Set([
  normalizeToken(M.BUTTON.roleOwnerPet),
  "la registre",
  "yo la registre",
  "registre",
]);
const ROLE_FINDER_PET_TOKENS: ReadonlySet<string> = new Set([
  normalizeToken(M.BUTTON.roleFinderPet),
  "la encontre",
  "yo la encontre",
  "encontre",
]);

/**
 * Paso EXPLÍCITO (R2-4a): recoge si la persona buscada es menor de edad.
 * Acepta Sí / No. Cualquier otra entrada re-pide. Nunca tiene default silencioso.
 * Al confirmar, emite el efecto search_persons con es_menor. `intent` se propaga sin
 * tocar (Fase D): la pregunta de menor aplica IGUAL a reencuentro y a "lo encontré".
 */
function searchSetMenor(
  draft: SearchDraft,
  text: string,
  intent: "reunion" | "found" | undefined,
): StepResult {
  const token = normalizeToken(text);
  if (MENOR_SI_TOKENS.has(token)) {
    const full: SearchDraft = { ...draft, es_menor: true };
    return result(searchStepState("searching", full, intent), [], buildSearchEffect(full));
  }
  if (MENOR_NO_TOKENS.has(token)) {
    const full: SearchDraft = { ...draft, es_menor: false };
    return result(searchStepState("searching", full, intent), [], buildSearchEffect(full));
  }
  // Respuesta no reconocida: re-pide sin avanzar.
  return result(
    searchStepState("menor", draft, intent),
    [reply(M.SEARCH_MENOR_INVALID, M.menorButtons())],
  );
}

/** Una busqueda sin nombre, apellidos, edad, zona ni senas no sirve para buscar. */
function searchDraftIsEmpty(draft: SearchDraft): boolean {
  const fields = [draft.nombre, draft.apellidos, draft.edad, draft.zona, draft.descripcion];
  return fields.every((v) => v == null || v === "");
}

/**
 * Construye el efecto `search_persons` a partir del draft. Mapea al scoring del matcher:
 *   - `query` = nombre + apellidos juntos (el matcher puntua el nombre token a token).
 *   - `zona`  = filtro/score de zona (campo ponderado del matcher).
 *   - `descripcion` (senas) = campo de texto libre ponderado del matcher.
 * La edad se recoge pero el matcher de hoy no la usa; no se envia (no rompe nada).
 */
function buildSearchEffect(draft: SearchDraft): Effect {
  const query = [draft.nombre, draft.apellidos]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ")
    .trim();
  const effect: {
    type: "search_persons";
    query: string;
    zona?: string;
    descripcion?: string;
    es_menor?: boolean;
  } = { type: "search_persons", query };
  if (draft.zona != null && draft.zona !== "") effect.zona = draft.zona;
  if (draft.descripcion != null && draft.descripcion !== "") {
    effect.descripcion = draft.descripcion;
  }
  // Propaga es_menor si quedó fijado (R2-4a): DERIVADO de la edad declarada cuando
  // se conoce, o de la respuesta EXPLÍCITA del paso 'menor' cuando la edad se omitió.
  // Es una señal del buscador, no el gate de menores (ese usa el registro propio de
  // la persona). El backend lo confirma server-side de forma conservadora (judgment-r3 item 5).
  if (draft.es_menor != null) effect.es_menor = draft.es_menor;
  return effect;
}

/** Avanza la busqueda guiada al siguiente paso con su draft y prompt (con Omitir). */
function advanceSearch(
  draft: SearchDraft,
  nextStep: "apellidos" | "edad" | "zona" | "descripcion",
  prompt: string,
  intent: "reunion" | "found" | undefined,
): StepResult {
  return result(searchStepState(nextStep, draft, intent), [reply(prompt, M.skipButtons())]);
}

/**
 * Resuelve el id de la persona elegida a partir del texto del buscador y la lista de
 * candidatos. Acepta un numero 1..N (1-indexado, como se muestra). Devuelve el id, o
 * null si el texto no es un numero valido dentro del rango.
 */
function pickCandidate(text: string, candidates: readonly string[]): string | null {
  const trimmed = text.trim();
  // Solo digitos: evita que Number(" 2 cosas ") cuele.
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > candidates.length) return null;
  return candidates[n - 1] ?? null;
}

// ── Flujo: buscar mascota ─────────────────────────────────────────────────────

type SearchPetsState = Extract<ConversationState, { flow: "search_pets" }>;

function stepSearchPets(state: SearchPetsState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    // Resultado de la BUSQUEDA de mascotas.
    if (state.step === "searching" && input.result.type === "search_pets") {
      const { results } = input.result;
      // Rama FINDER (intent 'found', Slice 2): tras los resultados se ofrece elegir la
      // mascota encontrada para conectar con su dueno.
      if (state.intent === "found") {
        if (results.length === 0) {
          // Sin coincidencias: mensaje honesto y vuelta a idle (NO emite conexion).
          return result(initialState, [reply(M.SEARCH_PET_NO_RESULTS), M.mainMenuReply(M.WELCOME)]);
        }
        // Guardamos {id, nombre?} (el nombre de una mascota es OPCIONAL) para la copy.
        const foundCandidates = results.map((r) =>
          r.nombre != null ? { id: r.id, nombre: r.nombre } : { id: r.id },
        );
        return result(
          { flow: "search_pets", step: "choosing", intent: "found", foundCandidates },
          [
            reply(M.searchPetResults(results)),
            reply(M.foundPetPickPrompt(results.length), M.pickPersonButtons(results.length)),
          ],
        );
      }
      // Rama por DEFECTO (buscar mascota, sin intent): mostrar y volver a idle.
      const text = results.length === 0 ? M.SEARCH_PET_NO_RESULTS : M.searchPetResults(results);
      return result(initialState, [reply(text), M.mainMenuReply(M.WELCOME)]);
    }
    // Resultado de la CONEXION con el dueno (finder): mensaje calido segun el estado.
    if (state.step === "requesting" && input.result.type === "connect_found_pet") {
      const message = M.foundPetConnectMessage(input.result.status, state.chosen?.nombre);
      return result(initialState, [reply(message), M.mainMenuReply(M.WELCOME)]);
    }
    // Resultado inesperado para el paso actual: reofrecemos la query (preservando intent).
    return result(searchPetsQueryState(state.intent), [reply(M.SEARCH_PET_ASK_QUERY)]);
  }

  // input.kind === 'text'
  if (state.step === "searching" || state.step === "requesting") {
    // Esperando un resultado del adaptador; ignoramos texto.
    return result(state, []);
  }
  if (state.step === "choosing") {
    // Rama FINDER: elige la mascota encontrada TOCANDO su numero (o Cancelar).
    return searchPetChoosingFound(state.foundCandidates ?? [], input.text);
  }
  // step === 'query'
  const query = input.text.trim();
  if (query.length === 0) {
    return result(searchPetsQueryState(state.intent), [reply(M.SEARCH_PET_INVALID_QUERY)]);
  }
  // Emite el efecto; el adaptador buscara y re-inyectara los resultados. No incluimos
  // contacto: la busqueda usa la vista publica (guardrail #1). `intent` se propaga.
  return result(
    searchPetsSearchingState(query, state.intent),
    [],
    { type: "search_pets", query },
  );
}

/**
 * Construye el estado 'search_pets' en 'query' preservando `intent` SOLO si viene
 * definido (exactOptionalPropertyTypes no permite asignar `intent: undefined`). Ausente
 * => busqueda publica normal (DEFAULT), como antes del Slice 2.
 */
function searchPetsQueryState(intent: "found" | undefined): ConversationState {
  return intent !== undefined
    ? { flow: "search_pets", step: "query", intent }
    : { flow: "search_pets", step: "query" };
}

/** Igual que `searchPetsQueryState` pero en 'searching' y llevando la query. */
function searchPetsSearchingState(
  query: string,
  intent: "found" | undefined,
): ConversationState {
  return intent !== undefined
    ? { flow: "search_pets", step: "searching", query, intent }
    : { flow: "search_pets", step: "searching", query };
}

/**
 * Rama 'choosing' de la busqueda de mascotas con intent 'found' (Slice 2): elige la
 * mascota encontrada TOCANDO su numero. Espeja `searchChoosingFound` de personas, pero
 * el nombre de la mascota es OPCIONAL y, al elegir, emite `connect_found_pet` (conexion
 * AUTOMATICA con el dueno) en vez de `report_rescatado`. Cancelar => menu; numero
 * invalido => re-pide sin expulsar.
 */
function searchPetChoosingFound(
  candidates: readonly { readonly id: string; readonly nombre?: string }[],
  text: string,
): StepResult {
  if (isCancel(text)) {
    return toMenu(M.CANCELLED);
  }
  const chosen = pickFoundPet(text, candidates);
  if (chosen === null) {
    return result(
      { flow: "search_pets", step: "choosing", intent: "found", foundCandidates: candidates },
      [reply(M.FOUND_PET_PICK_INVALID, M.pickPersonButtons(candidates.length))],
    );
  }
  // Emite la conexion; el adaptador anade el canal del finder y el backend pide el
  // consentimiento del dueno. Sin contacto aqui (guardrail #1): solo el id de la mascota.
  return result(
    { flow: "search_pets", step: "requesting", intent: "found", chosen },
    [],
    { type: "connect_found_pet", petId: chosen.id },
  );
}

/**
 * Resuelve la mascota elegida por el finder. Acepta un numero 1..N (1-indexado, como se
 * muestra). Espeja `pickFoundCandidate` de personas pero con el nombre OPCIONAL (una
 * mascota puede no tener nombre). Devuelve null si el texto no es un numero valido.
 */
function pickFoundPet(
  text: string,
  candidates: readonly { readonly id: string; readonly nombre?: string }[],
): { readonly id: string; readonly nombre?: string } | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > candidates.length) return null;
  return candidates[n - 1] ?? null;
}

// ── Flujo: ver puntos de encuentro (zonas) ───────────────────────────────────

type BrowseZonesState = Extract<ConversationState, { flow: "browse_zones" }>;

/**
 * Vista de SOLO LECTURA. Al entrar ya se emitio `list_zones`; aqui solo esperamos
 * el `effect_result` con la lista. Cuando llega, la mostramos (o el mensaje vacio) y
 * volvemos a idle con el menu. Texto recibido en loading se ignora (espeja stepSearch).
 */
function stepBrowseZones(state: BrowseZonesState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    if (input.result.type !== "list_zones") {
      // Resultado inesperado: volvemos a idle ofreciendo el menu.
      return toMenu(M.WELCOME);
    }
    const { zones } = input.result;
    const text = zones.length === 0 ? M.ZONES_EMPTY : M.zonesList(zones);
    return result(initialState, [reply(text), M.mainMenuReply(M.WELCOME)]);
  }
  // Texto mientras carga: lo ignoramos sin emitir respuesta.
  return result(state, []);
}

// ── Flujo: ver necesidades por zona ──────────────────────────────────────────

type BrowseNeedsState = Extract<ConversationState, { flow: "browse_needs" }>;

/**
 * Vista de SOLO LECTURA. Espejo de `stepBrowseZones`: espera el `effect_result` con
 * las necesidades, las muestra (ordenadas por urgencia) o el mensaje vacio, y vuelve
 * a idle con el menu. Texto recibido en loading se ignora.
 */
function stepBrowseNeeds(state: BrowseNeedsState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    if (input.result.type !== "list_needs") {
      return toMenu(M.WELCOME);
    }
    const { needs } = input.result;
    const text = needs.length === 0 ? M.NEEDS_EMPTY : M.needsList(needs);
    return result(initialState, [reply(text), M.mainMenuReply(M.WELCOME)]);
  }
  return result(state, []);
}

// ── Flujo: borrar ────────────────────────────────────────────────────────────

type DeleteState = Extract<ConversationState, { flow: "delete" }>;

function stepDelete(state: DeleteState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    // Llego la lista de MIS registros: la mostramos para elegir, o avisamos si no hay.
    if (state.step === "loading" && input.result.type === "list_my_persons") {
      return showMyPersons(input.result.persons, "delete");
    }
    // Llego el resultado del BORRADO en si.
    if (state.step === "deleting" && input.result.type === "delete_person") {
      return input.result.ok
        ? toMenu(M.DELETE_DONE)
        : result(initialState, [reply(M.DELETE_FAILED), M.mainMenuReply(M.WELCOME)]);
    }
    // Resultado inesperado para el paso actual: reintentamos listando.
    return result({ flow: "delete", step: "loading" }, [], { type: "list_my_persons" });
  }

  // input.kind === 'text'
  switch (state.step) {
    case "loading":
      // Esperando la lista; ignoramos texto (espeja browse_zones).
      return result(state, []);
    case "choosing": {
      const persons = state.persons ?? [];
      if (isCancel(input.text)) return toMenu(M.CANCELLED);
      const chosen = pickPerson(input.text, persons);
      if (chosen === null) {
        // No es un numero valido de la lista: re-pedimos sin expulsar, con botones.
        return result(
          { flow: "delete", step: "choosing", persons },
          [reply(M.DELETE_PICK_INVALID, M.pickPersonButtons(persons.length))],
        );
      }
      return result(
        { flow: "delete", step: "confirm", personId: chosen.id, nombre: chosen.nombre },
        [reply(M.deleteConfirm(chosen.nombre), M.confirmButtons())],
      );
    }
    case "confirm": {
      if (isCancel(input.text)) {
        // Cancelar desde la confirmacion de borrado: volvemos al menu sin borrar.
        return toMenu(M.CANCELLED);
      }
      if (!isConfirm(input.text)) {
        // Cualquier respuesta que no sea confirmar re-pide la confirmacion.
        const nombre = state.nombre ?? "";
        return result(state, [reply(M.deleteConfirm(nombre), M.confirmButtons())]);
      }
      const personId = state.personId ?? "";
      // La autorizacion real (que sea el dueno) la hace el adaptador/backend.
      return result(
        { flow: "delete", step: "deleting", personId },
        [],
        { type: "delete_person", personId },
      );
    }
    case "deleting":
      // Esperando el effect_result; ignoramos texto.
      return result(state, []);
  }
}

/**
 * Muestra los registros del DUENO para que elija uno (borrar/marcar). Si no hay
 * ninguno ligado a este canal, lo dice claro y vuelve al menu. Comparte el mismo
 * picker para ambos flujos; solo cambian los textos del prompt y el "ninguno".
 */
function showMyPersons(
  persons: readonly OwnedPerson[],
  flow: "delete" | "mark_found",
): StepResult {
  if (persons.length === 0) {
    const none = flow === "delete" ? M.DELETE_NONE : M.MARK_FOUND_NONE;
    return result(initialState, [reply(none), M.mainMenuReply(M.WELCOME)]);
  }
  const prompt = flow === "delete" ? M.DELETE_PICK : M.MARK_FOUND_PICK;
  return result(
    { flow, step: "choosing", persons },
    [reply(M.myPersonsList(persons)), reply(prompt, M.pickPersonButtons(persons.length))],
  );
}

/**
 * Resuelve el registro elegido a partir del texto del usuario y la lista mostrada.
 * Acepta un numero 1..N (1-indexado, como se muestra). Devuelve el registro, o null
 * si el texto no es un numero valido dentro del rango.
 */
function pickPerson(text: string, persons: readonly OwnedPerson[]): OwnedPerson | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > persons.length) return null;
  return persons[n - 1] ?? null;
}

/**
 * Muestra las mascotas del DUENO para que elija una (marcar). Espeja `showMyPersons`
 * pero para el flujo mark_found_pet (Slice 1). Si no hay ninguna ligada a este canal,
 * lo dice claro y vuelve al menu.
 */
function showMyPets(pets: readonly OwnedPet[]): StepResult {
  if (pets.length === 0) {
    return result(initialState, [reply(M.MARK_FOUND_PET_NONE), M.mainMenuReply(M.WELCOME)]);
  }
  return result(
    { flow: "mark_found_pet", step: "choosing", pets },
    [reply(M.myPetsList(pets)), reply(M.MARK_FOUND_PET_PICK, M.pickPersonButtons(pets.length))],
  );
}

/**
 * Resuelve la mascota elegida a partir del texto del usuario y la lista mostrada.
 * Espeja `pickPerson`: acepta un numero 1..N (1-indexado). Devuelve la mascota, o null
 * si el texto no es un numero valido dentro del rango.
 */
function pickPet(text: string, pets: readonly OwnedPet[]): OwnedPet | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > pets.length) return null;
  return pets[n - 1] ?? null;
}

// ── Flujo: rescatado (el dueno marca como encontrado con vida) ────────────────

type MarkFoundState = Extract<ConversationState, { flow: "mark_found" }>;

/**
 * Espejo de `stepDelete`: pide el id -> confirma -> emite el efecto `mark_found` ->
 * espera el resultado. El backend autoriza por canal (solo el dueno) igual que el
 * borrado; el "no es el dueno" llega como `ok:false` y se muestra el fallo generico
 * sin revelar si el registro existe ni de quien es (guardrail #1).
 */
function stepMarkFound(state: MarkFoundState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    // Llego la lista de MIS registros: la mostramos para elegir, o avisamos si no hay.
    if (state.step === "loading" && input.result.type === "list_my_persons") {
      return showMyPersons(input.result.persons, "mark_found");
    }
    // Llego el resultado del MARCADO en si.
    if (state.step === "marking" && input.result.type === "mark_found") {
      return input.result.ok
        ? toMenu(M.MARK_FOUND_DONE)
        : result(initialState, [reply(M.MARK_FOUND_FAILED), M.mainMenuReply(M.WELCOME)]);
    }
    // Resultado inesperado para el paso actual: reintentamos listando.
    return result({ flow: "mark_found", step: "loading" }, [], { type: "list_my_persons" });
  }

  // input.kind === 'text'
  switch (state.step) {
    case "asking_role":
      // Fase D ("pregunta primero"): dueno rejoin-ea 'loading' sin cambios; buscador
      // sale hacia la busqueda guiada con intent 'found'; lo demas RE-PIDE (sin
      // default silencioso, espeja el paso 'menor' de busqueda).
      return stepAskingRole(input.text);
    case "loading":
      // Esperando la lista; ignoramos texto (espeja browse_zones).
      return result(state, []);
    case "choosing": {
      const persons = state.persons ?? [];
      if (isCancel(input.text)) return toMenu(M.CANCELLED);
      const chosen = pickPerson(input.text, persons);
      if (chosen === null) {
        return result(
          { flow: "mark_found", step: "choosing", persons },
          [reply(M.MARK_FOUND_PICK_INVALID, M.pickPersonButtons(persons.length))],
        );
      }
      return result(
        { flow: "mark_found", step: "confirm", personId: chosen.id, nombre: chosen.nombre },
        [reply(M.markFoundConfirm(chosen.nombre), M.confirmButtons())],
      );
    }
    case "confirm": {
      if (isCancel(input.text)) {
        // Cancelar desde la confirmacion: volvemos al menu sin marcar.
        return toMenu(M.CANCELLED);
      }
      if (!isConfirm(input.text)) {
        // Cualquier respuesta que no sea confirmar re-pide la confirmacion.
        const nombre = state.nombre ?? "";
        return result(state, [reply(M.markFoundConfirm(nombre), M.confirmButtons())]);
      }
      const personId = state.personId ?? "";
      // La autorizacion real (que sea el dueno) la hace el adaptador/backend.
      return result(
        { flow: "mark_found", step: "marking", personId },
        [],
        { type: "mark_found", personId },
      );
    }
    case "marking":
      // Esperando el effect_result; ignoramos texto.
      return result(state, []);
  }
}

/**
 * Rama 'asking_role' de `mark_found` (Fase D, "pregunta primero"): resuelve quien es
 * quien escribe respecto a la persona.
 *  - DUENO ("Yo lo registré"): rejoin-ea el flujo EXISTENTE sin cambios (emite
 *    list_my_persons, step 'loading' -> choosing -> confirm -> marking).
 *  - ENCONTRADOR ("Yo lo encontré"): sale hacia la busqueda guiada EXISTENTE con
 *    intent 'found' (ver stepSearch), reusando los mismos pasos que 'reunion'.
 *  - Cualquier otra entrada: RE-PIDE sin avanzar (sin default silencioso, guardrail
 *    de seguridad: no asumimos un rol ante una respuesta ambigua).
 */
function stepAskingRole(text: string): StepResult {
  if (isCancel(text)) {
    // Salida explicita (FIX B, judgment-day): asking_role no tenia escape salvo el
    // comando /cancelar a mano. roleButtons() ahora muestra Cancelar; lo atendemos
    // igual que el resto de los pasos (toMenu, sin emitir efecto).
    return toMenu(M.CANCELLED);
  }
  const token = normalizeToken(text);
  if (ROLE_OWNER_TOKENS.has(token)) {
    return result({ flow: "mark_found", step: "loading" }, [], { type: "list_my_persons" });
  }
  if (ROLE_FINDER_TOKENS.has(token)) {
    return result(
      { flow: "search", step: "nombre", draft: {}, intent: "found" },
      [reply(M.SEARCH_ASK_NOMBRE, M.skipButtons())],
    );
  }
  return result(
    { flow: "mark_found", step: "asking_role" },
    [reply(M.ASK_ROLE_INVALID, M.roleButtons())],
  );
}

// ── Flujo: rescatado de MASCOTA (el dueno marca su mascota como encontrada) ────

type MarkFoundPetState = Extract<ConversationState, { flow: "mark_found_pet" }>;

/**
 * Espejo de `stepMarkFound` para MASCOTAS (Slice 1): pregunta el rol -> (dueno) lista
 * -> elige -> confirma -> emite `mark_found_pet` -> espera el resultado. El backend
 * autoriza por canal (solo el dueno); el "no es el dueno" llega como `ok:false` y se
 * muestra el fallo generico sin revelar si el registro existe (guardrail #1).
 */
function stepMarkFoundPet(state: MarkFoundPetState, input: FlowInput): StepResult {
  if (input.kind === "effect_result") {
    // Llego la lista de MIS mascotas: la mostramos para elegir, o avisamos si no hay.
    if (state.step === "loading" && input.result.type === "list_my_pets") {
      return showMyPets(input.result.pets);
    }
    // Llego el resultado del MARCADO en si.
    if (state.step === "marking" && input.result.type === "mark_found_pet") {
      return input.result.ok
        ? toMenu(M.MARK_FOUND_PET_DONE)
        : result(initialState, [reply(M.MARK_FOUND_PET_FAILED), M.mainMenuReply(M.WELCOME)]);
    }
    // Resultado inesperado para el paso actual: reintentamos listando.
    return result({ flow: "mark_found_pet", step: "loading" }, [], { type: "list_my_pets" });
  }

  // input.kind === 'text'
  switch (state.step) {
    case "asking_role":
      // Slice 1 ("pregunta primero"): dueno rejoin-ea 'loading' (emite list_my_pets);
      // ENCONTRADOR recibe la copy honesta de "todavia no disponible" y termina (NUNCA
      // enruta a la busqueda de personas); lo demas RE-PIDE (sin default silencioso).
      return stepAskingRolePet(input.text);
    case "loading":
      // Esperando la lista; ignoramos texto (espeja browse_zones).
      return result(state, []);
    case "choosing": {
      const pets = state.pets ?? [];
      if (isCancel(input.text)) return toMenu(M.CANCELLED);
      const chosen = pickPet(input.text, pets);
      if (chosen === null) {
        return result(
          { flow: "mark_found_pet", step: "choosing", pets },
          [reply(M.MARK_FOUND_PET_PICK_INVALID, M.pickPersonButtons(pets.length))],
        );
      }
      // El nombre de una mascota puede faltar: guardamos el que haya (la copy usa un
      // termino generico cuando no hay nombre).
      const confirmState: MarkFoundPetState =
        chosen.nombre != null
          ? { flow: "mark_found_pet", step: "confirm", petId: chosen.id, nombre: chosen.nombre }
          : { flow: "mark_found_pet", step: "confirm", petId: chosen.id };
      return result(confirmState, [reply(M.markFoundPetConfirm(chosen.nombre), M.confirmButtons())]);
    }
    case "confirm": {
      if (isCancel(input.text)) {
        // Cancelar desde la confirmacion: volvemos al menu sin marcar.
        return toMenu(M.CANCELLED);
      }
      if (!isConfirm(input.text)) {
        // Cualquier respuesta que no sea confirmar re-pide la confirmacion.
        return result(state, [reply(M.markFoundPetConfirm(state.nombre ?? null), M.confirmButtons())]);
      }
      const petId = state.petId ?? "";
      // La autorizacion real (que sea el dueno) la hace el adaptador/backend.
      return result(
        { flow: "mark_found_pet", step: "marking", petId },
        [],
        { type: "mark_found_pet", petId },
      );
    }
    case "marking":
      // Esperando el effect_result; ignoramos texto.
      return result(state, []);
  }
}

/**
 * Rama 'asking_role' de `mark_found_pet` (Slice 1). Espeja `stepAskingRole` PERO la
 * rama ENCONTRADOR es distinta:
 *  - DUENO ("Yo la registré"): emite list_my_pets y entra al flujo del dueno.
 *  - ENCONTRADOR ("Yo la encontré"): copy HONESTA de "todavia no disponible" y fin del
 *    flujo (idle). CRITICO: NUNCA enruta a la busqueda de personas (`flow:"search"`,
 *    intent 'found') como hace la persona — eso reportaria a una PERSONA por error.
 *    El reporte real de mascota encontrada llega en el Slice 2.
 *  - Cualquier otra entrada: RE-PIDE sin avanzar (sin default silencioso).
 */
function stepAskingRolePet(text: string): StepResult {
  if (isCancel(text)) {
    return toMenu(M.CANCELLED);
  }
  const token = normalizeToken(text);
  if (ROLE_OWNER_PET_TOKENS.has(token)) {
    return result({ flow: "mark_found_pet", step: "loading" }, [], { type: "list_my_pets" });
  }
  if (ROLE_FINDER_PET_TOKENS.has(token)) {
    // Slice 2: quien ENCONTRO una mascota entra a la busqueda de MASCOTAS con intent
    // 'found'. CRITICO: entra a `flow:"search_pets"`, NUNCA a `flow:"search"` (personas)
    // — eso conectaria a una PERSONA por error. Tras elegir, se conecta con el dueno.
    return result(
      { flow: "search_pets", step: "query", intent: "found" },
      [reply(M.SEARCH_PET_FINDER_ASK_QUERY)],
    );
  }
  return result(
    { flow: "mark_found_pet", step: "asking_role" },
    [reply(M.ASK_ROLE_PET_INVALID, M.roleButtonsPet())],
  );
}

// ── Tokens de entrada ────────────────────────────────────────────────────────

function isSkip(text: string): boolean {
  return SKIP_TOKENS.has(normalizeToken(text));
}

function isConfirm(text: string): boolean {
  return CONFIRM_TOKENS.has(normalizeToken(text));
}

function isCancel(text: string): boolean {
  return CANCEL_TOKENS.has(normalizeToken(text));
}

function isNoConectar(text: string): boolean {
  return NO_CONECTAR_TOKENS.has(normalizeToken(text));
}
