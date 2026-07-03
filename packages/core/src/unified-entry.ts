// Flujo unificado buscar/registrar (Slice U, spec-delta nucleo-ux).
// Reducer PURO: sin red, BD ni efectos. Compatible con la maquina existente.
//
// Este modulo es ADITIVO respecto a machine.ts: agrega un nuevo flujo
// "unified_entry" a ConversationState sin tocar los flujos existentes.
// La coordinacion con PR3 es segura: este archivo es nuevo, no modifica machine.ts.
//
// Flujo:
//   collecting → (texto acumulado) → buscar → searching
//   searching → (resultado vacio) → no_match
//   searching → (candidato) → confirming
//   confirming → (SI) → subscribing → idle
//   confirming → (NO) → no_match
//   no_match → (SI registrar) → registro existente (register/register_pet)
//   no_match → (NO) → idle

import type { ConversationState, Reply } from "./conversation/state.js";
import { initialState } from "./conversation/state.js";
import * as M from "./conversation/messages.js";
import { isTrivialInput } from "./trivial-input.js";

// ── Tipos del dominio ─────────────────────────────────────────────────────────

/** Dominio al que aplica el flujo unificado. */
export type UnifiedEntryDomain = "person" | "pet";

/** Draft de datos recogidos en la fase de recoleccion libre. */
export interface UnifiedEntryDraft {
  readonly rawInput?: string;
}

/**
 * Candidato de busqueda devuelto por el efecto search_unified.
 * Vista publica (sin contact_id — guardrail #1).
 */
export interface SearchCandidate {
  readonly id: string;
  readonly nombre?: string | null;
  readonly apellidos?: string | null;
  readonly edad?: number | null;
  readonly zona?: string | null;
  readonly descripcion?: string | null;
  readonly tipo?: string | null;
  readonly raza?: string | null;
  readonly foto_url?: string | null;
  readonly estado: string;
  readonly fuente: string;
  readonly verificacion: string;
  readonly created_at: string;
  readonly score?: number;
}

// ── Propuesta de la capa de IA (NLU, Fase C) ───────────────────────────────────
//
// Copia ESTRUCTURAL de la extraccion de `packages/ai` (intencion + dominio +
// entidades + confianza). Se define AQUI, en core, a proposito: el ADAPTADOR
// mapea el `ExtractionOutcome` de `ai` a este tipo antes de re-inyectarlo, de modo
// que core NUNCA importa de `ai` (evita el ciclo core → ai, ya que ai depende de
// core). El reducer solo consume esta forma plana; la IA sigue siendo OPCIONAL.

/** Intencion propuesta por la IA. Espeja los literales de `ai` sin importarlos. */
export type AiProposalIntent = "buscar" | "registrar" | "desconocida";

/** Dominio propuesto por la IA. Espeja los literales de `ai` sin importarlos. */
export type AiProposalDomain = "persona" | "mascota" | "desconocido";

/**
 * Entidades extraidas por la IA. Todas opcionales (el modelo rellena solo lo que
 * lee). NUNCA contiene datos de contacto (guardrail #1): el prompt de `ai` redacta
 * telefonos antes de llegar al modelo.
 */
export interface AiProposalEntities {
  readonly nombre?: string | null;
  readonly edad?: number | null;
  readonly zona?: string | null;
  readonly descripcion?: string | null;
  readonly tipo?: string | null;
  readonly raza?: string | null;
}

/**
 * Propuesta completa de la IA para REVISION HUMANA (principio #4: la IA sugiere,
 * el humano confirma). El reducer la muestra y pide un Si/No antes de actuar.
 */
export interface AiProposal {
  readonly intencion: AiProposalIntent;
  readonly dominio: AiProposalDomain;
  readonly entidades: AiProposalEntities;
  readonly confianza: number;
}

// ── Estado del flujo unificado ────────────────────────────────────────────────

/** Pasos del flujo unificado. */
const UNIFIED_STEPS = {
  COLLECTING: "collecting",
  EXTRACTING: "extracting",
  AI_CONFIRMING: "ai_confirming",
  SEARCHING: "searching",
  CONFIRMING: "confirming",
  SUBSCRIBING: "subscribing",
  NO_MATCH: "no_match",
} as const;

type UnifiedEntryStep = (typeof UNIFIED_STEPS)[keyof typeof UNIFIED_STEPS];

/**
 * Estado de la conversacion del flujo unificado.
 * Un estado unico con step discriminado — candidatos presentes cuando se esta
 * en confirming. Los pasos que no necesitan candidatos tienen la propiedad como undefined.
 */
export interface UnifiedEntryState {
  readonly flow: "unified_entry";
  readonly domain: UnifiedEntryDomain;
  readonly step: UnifiedEntryStep;
  readonly draft: UnifiedEntryDraft;
  /** Solo presente en step="confirming". */
  readonly candidates?: readonly SearchCandidate[];
  /** Solo presente en step="ai_confirming": la propuesta de la IA a confirmar. */
  readonly proposal?: AiProposal;
}

// ── Efectos del flujo unificado ────────────────────────────────────────────────

/**
 * Efecto de busqueda unificada: lanza una busqueda por texto libre en el dominio.
 * El adaptador ejecuta la busqueda y re-inyecta search_result.
 */
export interface SearchUnifiedEffect {
  readonly type: "search_unified";
  readonly query: string;
  readonly domain: UnifiedEntryDomain;
}

/**
 * Efecto de suscripcion al caso: el usuario confirma que el candidato
 * es la misma persona/mascota y quiere recibir avisos (B-1 dedup).
 *
 * NUNCA abre relay ni consentimiento entre buscadores (guardrail Slice B).
 * Solo marca el interes del canal en el caso para futuras notificaciones.
 */
export interface SubscribeToCaseEffect {
  readonly type: "subscribe_to_case";
  readonly caseId: string;
  readonly domain: UnifiedEntryDomain;
}

/**
 * Efecto de inicio de registro: cuando no hay coincidencia y el usuario acepta,
 * el adaptador transiciona al flujo register/register_pet existente.
 */
export interface StartRegisterEffect {
  readonly type: "start_register";
  readonly domain: UnifiedEntryDomain;
  readonly prefillData?: UnifiedEntryDraft;
}

/**
 * Efecto de extraccion de intencion por IA (Fase C). El reducer lo emite en
 * `collecting` con el texto acumulado; el ADAPTADOR llama a `extractIntent` de
 * `ai`, mapea el resultado a un `AiExtractOutcome` y lo re-inyecta.
 *
 * REGLA DE ORO: la IA NUNCA cuelga el bot. El adaptador GARANTIZA re-inyectar un
 * resultado (ok:false ante cualquier fallo/timeout/sin-clave), de modo que el
 * reducer siempre cae al flujo clasico de busqueda por keywords.
 */
export interface AiExtractEffect {
  readonly type: "ai_extract";
  readonly text: string;
}

export type UnifiedEntryEffect =
  | AiExtractEffect
  | SearchUnifiedEffect
  | SubscribeToCaseEffect
  | StartRegisterEffect;

// ── Inputs del flujo unificado ────────────────────────────────────────────────

/**
 * Resultado de la extraccion de IA re-inyectado por el adaptador. `ok:true` trae la
 * propuesta (ya mapeada a la forma de core); `ok:false` es la DEGRADACION segura
 * (sin clave, timeout, salida invalida, baja confianza o error) → flujo clasico.
 */
export type AiExtractOutcome =
  | { readonly ok: true; readonly proposal: AiProposal }
  | { readonly ok: false };

export type UnifiedEntryEffectResult =
  | {
      readonly type: "search_result";
      readonly results: readonly SearchCandidate[];
    }
  | {
      readonly type: "subscribe_to_case";
      readonly ok: boolean;
    }
  | {
      readonly type: "ai_extract";
      readonly outcome: AiExtractOutcome;
    };

export type UnifiedEntryInput =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "effect_result"; readonly result: UnifiedEntryEffectResult };

// ── Resultado del reducer ─────────────────────────────────────────────────────

/**
 * Estado de salida: puede ser UnifiedEntryState (continua el flujo)
 * o un ConversationState de la maquina principal (cuando se delega al registro
 * existente o se vuelve al menu principal).
 */
export type UnifiedEntryNextState = UnifiedEntryState | ConversationState;

export interface UnifiedEntryStepResult {
  readonly state: UnifiedEntryNextState;
  readonly replies: readonly Reply[];
  readonly effect?: UnifiedEntryEffect;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Estado inicial del flujo unificado para un dominio dado. */
export function initialUnifiedEntryState(domain: UnifiedEntryDomain): UnifiedEntryState {
  return {
    flow: "unified_entry",
    domain,
    step: UNIFIED_STEPS.COLLECTING,
    draft: {},
  };
}

function reply(text: string, buttons?: readonly (readonly string[])[]): Reply {
  return buttons ? { text, buttons } : { text };
}

/** Tokens de confirmacion (si/yes y equivalentes naturales). */
const CONFIRM_TOKENS: ReadonlySet<string> = new Set([
  "si", "s", "ok", "okay", "dale", "vale", "claro", "yes", "y", "correcto", "confirmo",
]);

/** Tokens de cancelacion/negacion. */
const CANCEL_TOKENS: ReadonlySet<string> = new Set([
  "no", "cancel", "cancelar", "nope",
]);

/** Aliases para iniciar la busqueda desde la fase de recoleccion. */
const SEARCH_TRIGGER_TOKENS: ReadonlySet<string> = new Set([
  "buscar", "busca", "search", "ya", "listo",
]);

function normalizeToken(text: string): string {
  return text.trim().toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
}

function isConfirm(text: string): boolean {
  return CONFIRM_TOKENS.has(normalizeToken(text));
}

function isCancel(text: string): boolean {
  return CANCEL_TOKENS.has(normalizeToken(text));
}

function isSearchTrigger(text: string): boolean {
  return SEARCH_TRIGGER_TOKENS.has(normalizeToken(text));
}

/** Construye un resumen SEGURO del candidato (sin PII del registrante — guardrail #1). */
function safeCandidateSummary(candidate: SearchCandidate, domain: UnifiedEntryDomain): string {
  if (domain === "pet") {
    const nombre = candidate.nombre ?? "Sin nombre";
    const tipo = candidate.tipo ? `, tipo: ${candidate.tipo}` : "";
    const raza = candidate.raza ? `, raza: ${candidate.raza}` : "";
    const zona = candidate.zona ? `, zona: ${candidate.zona}` : "";
    const score = typeof candidate.score === "number"
      ? ` · parecido: ${Math.round(candidate.score * 100)}%`
      : "";
    return (
      `Encontramos una posible mascota:\n${nombre}${tipo}${raza}${zona}${score}\n` +
      `Estado: ${candidate.estado} · Verificacion: ${candidate.verificacion}`
    );
  }
  const nombre = candidate.nombre ?? "(sin nombre)";
  const apellidos = candidate.apellidos ? ` ${candidate.apellidos}` : "";
  const edad = candidate.edad != null ? `, ${candidate.edad} anos` : "";
  const zona = candidate.zona ? `, zona: ${candidate.zona}` : "";
  const score = typeof candidate.score === "number"
    ? ` · parecido: ${Math.round(candidate.score * 100)}%`
    : "";
  return (
    `Encontramos una posible coincidencia:\n${nombre}${apellidos}${edad}${zona}${score}\n` +
    `Estado: ${candidate.estado} · Verificacion: ${candidate.verificacion}`
  );
}

/** Texto de confirmacion "es la misma persona/mascota?". Sin PII de contacto. */
function confirmationPrompt(candidate: SearchCandidate, domain: UnifiedEntryDomain): string {
  const summary = safeCandidateSummary(candidate, domain);
  const subject = domain === "pet" ? "mascota" : "persona";
  return (
    `${summary}\n\n` +
    `Es la misma ${subject}? (Responde Si o No)`
  );
}

// ── Reducer principal ─────────────────────────────────────────────────────────

/**
 * Reducer puro del flujo unificado buscar/registrar.
 * step(state, input) → { state, replies, effect? }
 *
 * NUNCA conecta dos buscadores entre si (guardrail Slice B / B-1 dedup).
 * NUNCA expone PII del registrante en las replies (guardrail #1).
 */
export function stepUnifiedEntry(
  state: UnifiedEntryState,
  input: UnifiedEntryInput,
): UnifiedEntryStepResult {
  switch (state.step) {
    case UNIFIED_STEPS.COLLECTING:
      return stepCollecting(state, input);
    case UNIFIED_STEPS.EXTRACTING:
      return stepExtracting(state, input);
    case UNIFIED_STEPS.AI_CONFIRMING:
      return stepAiConfirming(state, input);
    case UNIFIED_STEPS.SEARCHING:
      return stepSearching(state, input);
    case UNIFIED_STEPS.CONFIRMING:
      return stepConfirming(state, input);
    case UNIFIED_STEPS.SUBSCRIBING:
      return stepSubscribing(state, input);
    case UNIFIED_STEPS.NO_MATCH:
      return stepNoMatch(state, input);
  }
}

// ── Deteccion de dominio por palabras clave (FIX 4, judgment-day) ─────────────
//
// Antes, el cold-start (adaptador) SIEMPRE arrancaba en dominio "person" a
// ciegas: si la IA degradaba (sin clave, timeout, error), una mascota se
// buscaba en la tabla de PERSONAS ("se perdio mi perro" -> busca personas).
//
// `detectDomainFromText` es el fallback SEGURO cuando no hay (o falla) la IA:
// una funcion PURA por palabras clave, CONSERVADORA — solo devuelve "pet" ante
// una mencion EXPLICITA de mascota; cualquier otro caso cae en "person" (el
// default de siempre).

/** Palabras que indican explicitamente que el mensaje trata de una MASCOTA. */
const PET_KEYWORDS: ReadonlySet<string> = new Set([
  "mascota",
  "mascotas",
  "perro",
  "perra",
  "gato",
  "gata",
  "cachorro",
  "cachorra",
  "animal",
]);

/** Minusculas, sin acentos — para comparar tokens contra `PET_KEYWORDS`. */
function normalizeForDomainMatch(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
}

/**
 * Detecta el dominio (persona/mascota) a partir de palabras clave EXPLICITAS en
 * `text`. Tokeniza por letras (no por substrings) para no confundir, p. ej.,
 * "zapato" con "gato". Devuelve "pet" SOLO si encuentra una palabra clave de
 * mascota; en cualquier otro caso devuelve "person" (default conservador).
 */
export function detectDomainFromText(text: string): UnifiedEntryDomain {
  const normalized = normalizeForDomainMatch(text);
  const tokens = normalized.split(/[^\p{L}]+/u).filter((t) => t.length > 0);
  const hasPetKeyword = tokens.some((token) => PET_KEYWORDS.has(token));
  return hasPetKeyword ? "pet" : "person";
}

// ── Helpers de la capa de IA (Fase C) ──────────────────────────────────────────

/**
 * Traduce el dominio propuesto por la IA (`persona`/`mascota`/`desconocido`) al
 * dominio del flujo unificado (`person`/`pet`). Cuando la IA no lo sabe, respeta el
 * dominio con el que se arranco el flujo (la eleccion del menu manda).
 */
function resolveProposalDomain(
  proposalDomain: AiProposalDomain,
  fallback: UnifiedEntryDomain,
): UnifiedEntryDomain {
  if (proposalDomain === "persona") return "person";
  if (proposalDomain === "mascota") return "pet";
  return fallback;
}

/**
 * Arma la query de busqueda a partir de las entidades propuestas (nombre +
 * descripcion + zona; para mascotas TAMBIEN tipo + raza — extra de judgment-day:
 * antes se perdian, y son datos estructurados clave para encontrar una mascota).
 * Si la IA no extrajo ninguna, cae al texto crudo del usuario para no buscar en vacio.
 */
function buildQueryFromEntities(
  entities: AiProposalEntities,
  rawText: string,
  domain: UnifiedEntryDomain,
): string {
  const fields =
    domain === "pet"
      ? [entities.nombre, entities.tipo, entities.raza, entities.descripcion, entities.zona]
      : [entities.nombre, entities.descripcion, entities.zona];
  const parts = fields.filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  const query = parts.join(" ").trim();
  return query.length > 0 ? query : rawText;
}

/**
 * Resumen SEGURO de la propuesta de la IA para revision humana (principio #4). Solo
 * incluye lo que la IA leyo del mensaje del usuario; nunca datos de contacto.
 */
function aiProposalPrompt(proposal: AiProposal, fallbackDomain: UnifiedEntryDomain): string {
  const domain = resolveProposalDomain(proposal.dominio, fallbackDomain);
  const subject = domain === "pet" ? "una mascota" : "una persona";
  const action = proposal.intencion === "registrar" ? "registrar" : "buscar";
  const lines: string[] = [`Entendi que quieres ${action} ${subject}.`];
  const e = proposal.entidades;
  if (e.nombre) lines.push(`Nombre: ${e.nombre}`);
  if (e.edad != null) lines.push(`Edad: ${e.edad}`);
  if (e.tipo) lines.push(`Tipo: ${e.tipo}`);
  if (e.raza) lines.push(`Raza: ${e.raza}`);
  if (e.zona) lines.push(`Zona: ${e.zona}`);
  if (e.descripcion) lines.push(`Descripcion: ${e.descripcion}`);
  lines.push("");
  lines.push("Es correcto? (Responde Si o No)");
  return lines.join("\n");
}

/** Construye el estado `searching` (sin propuesta) para lanzar la busqueda clasica. */
function toSearchingState(
  domain: UnifiedEntryDomain,
  draft: UnifiedEntryDraft,
): UnifiedEntryState {
  return { flow: "unified_entry", domain, step: UNIFIED_STEPS.SEARCHING, draft };
}

// ── Paso: recoleccion libre de datos ─────────────────────────────────────────

function stepCollecting(
  state: UnifiedEntryState,
  input: UnifiedEntryInput,
): UnifiedEntryStepResult {
  if (input.kind === "effect_result") {
    // No esperamos resultado en collecting; ignoramos y repedimos.
    return { state, replies: [reply(collectingPrompt(state.domain))] };
  }

  const text = input.text.trim();

  // Texto vacio: pedimos al menos un dato.
  if (text.length === 0) {
    return {
      state,
      replies: [reply("Necesitamos al menos un dato para continuar. Cuentanos el nombre, zona u otras senas.")],
    };
  }

  // Token de busqueda explícito: si hay draft acumulado, arranca la extraccion de IA.
  if (isSearchTrigger(text)) {
    const query = state.draft.rawInput ?? "";
    if (query.trim().length === 0) {
      return {
        state,
        replies: [reply("Necesitamos al menos un dato para buscar. Cuentanos el nombre, zona u otras senas.")],
      };
    }
    // FIX 3 (judgment-day): si lo acumulado es trivial (saludo, digitos cortos...),
    // no vale la pena invocar la IA — vamos DIRECTO a la busqueda clasica por keywords.
    if (isTrivialInput(query)) {
      return {
        state: toSearchingState(state.domain, state.draft),
        replies: [],
        effect: { type: "search_unified", query, domain: state.domain },
      };
    }
    const newState: UnifiedEntryState = { ...state, step: UNIFIED_STEPS.EXTRACTING };
    return {
      state: newState,
      replies: [],
      effect: { type: "ai_extract", text: query },
    };
  }

  // Texto libre: acumula en el draft y arranca la extraccion de IA (Fase C).
  // La IA es OPCIONAL: si el adaptador no tiene cliente, re-inyecta ok:false y el
  // paso `extracting` cae AL INSTANTE a la busqueda clasica por keywords (sin AI el
  // comportamiento es identico al de antes).
  const accumulated = state.draft.rawInput
    ? `${state.draft.rawInput} ${text}`
    : text;

  // FIX 3 (judgment-day, ALTO): un texto trivial (saludo, "1", "gracias"...) NO
  // dispara la IA — sigue el camino clasico de busqueda por keywords, igual que si
  // la IA no estuviera disponible. El stack es 100% GRATUITO: no gastamos cuota de
  // IA en texto que evidentemente no describe a nadie.
  if (isTrivialInput(accumulated)) {
    return {
      state: toSearchingState(state.domain, { rawInput: accumulated }),
      replies: [],
      effect: { type: "search_unified", query: accumulated, domain: state.domain },
    };
  }

  const newState: UnifiedEntryState = {
    flow: "unified_entry",
    domain: state.domain,
    step: UNIFIED_STEPS.EXTRACTING,
    draft: { rawInput: accumulated },
  };
  return {
    state: newState,
    replies: [],
    effect: { type: "ai_extract", text: accumulated },
  };
}

// ── Paso: esperando la extraccion de IA (Fase C) ──────────────────────────────

/**
 * Espera el `ai_extract` effect-result re-inyectado por el adaptador.
 *   - ok:true con intencion accionable (buscar/registrar) → `ai_confirming` con la
 *     propuesta y una pregunta Si/No (revision humana, principio #4).
 *   - ok:false, o ok:true con intencion `desconocida` (no accionable) → busqueda
 *     CLASICA por keywords con el texto crudo = flujo exacto de antes (DEGRADACION).
 *
 * Ignora texto mientras espera (como `searching`): el estado es transitorio (el
 * adaptador procesa el efecto en la misma vuelta) y los comandos globales salen por
 * el mecanismo del adaptador (Fase B). Nunca queda sin salida.
 */
function stepExtracting(
  state: UnifiedEntryState,
  input: UnifiedEntryInput,
): UnifiedEntryStepResult {
  if (input.kind === "text") {
    // Esperamos el resultado de la extraccion; ignoramos texto entretanto.
    return { state, replies: [] };
  }

  if (input.result.type !== "ai_extract") {
    // Resultado inesperado: volvemos al inicio sin colgar.
    return { state: initialState, replies: [M.mainMenuReply(M.WELCOME)] };
  }

  const rawText = state.draft.rawInput ?? "";
  const { outcome } = input.result;

  // Degradacion o propuesta no accionable → busqueda clasica (identica a la de antes).
  if (!outcome.ok || outcome.proposal.intencion === "desconocida") {
    // FIX 4 (judgment-day): si el texto acumulado menciona una mascota de forma
    // explicita, usamos ESE dominio para la busqueda clasica (nunca al reves: un
    // dominio "pet" ya elegido, p. ej. via el menu, NUNCA se degrada a "person"
    // solo porque el texto acumulado no repite la palabra clave).
    const domain = detectDomainFromText(rawText) === "pet" ? "pet" : state.domain;
    return {
      state: toSearchingState(domain, state.draft),
      replies: [],
      effect: { type: "search_unified", query: rawText, domain },
    };
  }

  // Propuesta accionable → confirmacion humana antes de actuar.
  const { proposal } = outcome;
  const newState: UnifiedEntryState = {
    flow: "unified_entry",
    domain: state.domain,
    step: UNIFIED_STEPS.AI_CONFIRMING,
    draft: state.draft,
    proposal,
  };
  return {
    state: newState,
    replies: [reply(aiProposalPrompt(proposal, state.domain))],
  };
}

// ── Paso: confirmacion humana de la propuesta de IA (Fase C) ──────────────────

/**
 * El usuario confirma o rechaza la propuesta de la IA (principio #4).
 *   - "Si" + intencion buscar   → busqueda con la query de las entidades.
 *   - "Si" + intencion registrar → arranca el registro existente (como `stepNoMatch`).
 *   - "No"                       → busqueda CLASICA por keywords con el texto crudo.
 *   - No reconocido              → re-pregunta sin avanzar.
 *
 * La IA SOLO sugiere: no cambia ninguna puerta de reencuentro verificado de menores
 * (ese gate vive en el flujo de registro/reunion, intacto).
 */
function stepAiConfirming(
  state: UnifiedEntryState,
  input: UnifiedEntryInput,
): UnifiedEntryStepResult {
  if (input.kind === "effect_result") {
    // No esperamos efecto en ai_confirming; ignoramos.
    return { state, replies: [] };
  }

  const text = input.text;
  const proposal = state.proposal;
  const rawText = state.draft.rawInput ?? "";

  if (isConfirm(text)) {
    // Defensivo: sin propuesta guardada, caemos al clasico con el texto crudo.
    if (proposal === undefined) {
      return {
        state: toSearchingState(state.domain, state.draft),
        replies: [],
        effect: { type: "search_unified", query: rawText, domain: state.domain },
      };
    }

    const domain = resolveProposalDomain(proposal.dominio, state.domain);

    if (proposal.intencion === "registrar") {
      // Arranca el flujo de registro existente de la maquina principal (como stepNoMatch).
      if (domain === "pet") {
        const newState: ConversationState = { flow: "register_pet", step: "nombre", draft: {} };
        return {
          state: newState,
          replies: [reply(M.REGISTER_PET_ASK_NOMBRE, M.skipButtons())],
        };
      }
      const newState: ConversationState = { flow: "register", step: "nombre", draft: {} };
      return {
        state: newState,
        replies: [reply(M.REGISTER_ASK_NOMBRE)],
      };
    }

    // intencion buscar: query a partir de las entidades (nombre + descripcion + zona;
    // tipo + raza tambien si es mascota).
    const query = buildQueryFromEntities(proposal.entidades, rawText, domain);
    return {
      state: toSearchingState(domain, state.draft),
      replies: [],
      effect: { type: "search_unified", query, domain },
    };
  }

  if (isCancel(text)) {
    // La propuesta era incorrecta: busqueda clasica por keywords con lo que dijo el usuario.
    return {
      state: toSearchingState(state.domain, state.draft),
      replies: [],
      effect: { type: "search_unified", query: rawText, domain: state.domain },
    };
  }

  // Respuesta no reconocida: re-preguntar sin avanzar.
  const promptText = proposal
    ? aiProposalPrompt(proposal, state.domain)
    : "Es correcto? Responde Si o No.";
  return {
    state,
    replies: [reply(`No entendi. Responde Si o No.\n\n${promptText}`)],
  };
}

/** Prompt inicial de la fase de recoleccion segun el dominio. */
function collectingPrompt(domain: UnifiedEntryDomain): string {
  if (domain === "pet") {
    return "Cuentanos sobre la mascota: nombre, especie, raza, zona o senas. Puedes dar cualquier dato que conozcas.";
  }
  return "Cuentanos sobre la persona: nombre, apellidos, edad, zona o senas. Puedes dar cualquier dato que conozcas.";
}

// ── Paso: esperando resultado de busqueda ─────────────────────────────────────

function stepSearching(
  state: UnifiedEntryState,
  input: UnifiedEntryInput,
): UnifiedEntryStepResult {
  if (input.kind === "text") {
    // Ignoramos texto mientras esperamos el resultado.
    return { state, replies: [] };
  }

  if (input.result.type !== "search_result") {
    // Resultado inesperado: volvemos al inicio.
    return { state: initialState, replies: [M.mainMenuReply(M.WELCOME)] };
  }

  const { results } = input.result;

  if (results.length === 0) {
    const subject = state.domain === "pet" ? "mascotas" : "personas";
    const newState: UnifiedEntryState = {
      flow: "unified_entry",
      domain: state.domain,
      step: UNIFIED_STEPS.NO_MATCH,
      draft: state.draft,
    };
    return {
      state: newState,
      replies: [
        reply(
          `No encontramos coincidencias entre las ${subject} registradas. ` +
          `Quieres registrar la ausencia para recibir avisos si aparece? (Responde Si o No)`,
        ),
      ],
    };
  }

  // Tomamos el primer candidato (mejor score) para confirmar.
  const best = results[0]!;
  const newState: UnifiedEntryState = {
    flow: "unified_entry",
    domain: state.domain,
    step: UNIFIED_STEPS.CONFIRMING,
    draft: state.draft,
    candidates: results,
  };
  return {
    state: newState,
    replies: [reply(confirmationPrompt(best, state.domain))],
  };
}

// ── Paso: confirmacion "es la misma persona/mascota?" ────────────────────────

function stepConfirming(
  state: UnifiedEntryState,
  input: UnifiedEntryInput,
): UnifiedEntryStepResult {
  if (input.kind === "effect_result") {
    // No esperamos efecto en confirming; ignoramos.
    return { state, replies: [] };
  }

  const text = input.text;

  if (isConfirm(text)) {
    // Usuario confirma: suscribirse al caso (B-1: NO abre relay/consentimiento entre buscadores).
    const best = state.candidates?.[0];
    if (best === undefined) {
      return { state: initialState, replies: [M.mainMenuReply(M.WELCOME)] };
    }
    const newState: UnifiedEntryState = {
      flow: "unified_entry",
      domain: state.domain,
      step: UNIFIED_STEPS.SUBSCRIBING,
      draft: state.draft,
    };
    return {
      state: newState,
      replies: [],
      effect: { type: "subscribe_to_case", caseId: best.id, domain: state.domain },
    };
  }

  if (isCancel(text)) {
    // Usuario dice NO: ofrecer registro como caso nuevo.
    const subject = state.domain === "pet" ? "mascota" : "persona";
    const newState: UnifiedEntryState = {
      flow: "unified_entry",
      domain: state.domain,
      step: UNIFIED_STEPS.NO_MATCH,
      draft: state.draft,
    };
    return {
      state: newState,
      replies: [
        reply(
          `Entendido. Quieres registrar la ${subject} como un caso nuevo para recibir avisos? (Responde Si o No)`,
        ),
      ],
    };
  }

  // Respuesta no reconocida: re-preguntar.
  const best = state.candidates?.[0];
  const promptText = best
    ? confirmationPrompt(best, state.domain)
    : "Es la misma persona? Responde Si o No.";
  return {
    state,
    replies: [reply(`No entendi. Responde Si o No.\n\n${promptText}`)],
  };
}

// ── Paso: esperando confirmacion de suscripcion ────────────────────────────────

function stepSubscribing(
  state: UnifiedEntryState,
  input: UnifiedEntryInput,
): UnifiedEntryStepResult {
  if (input.kind === "text") {
    return { state, replies: [] };
  }

  if (input.result.type !== "subscribe_to_case") {
    return { state: initialState, replies: [M.mainMenuReply(M.WELCOME)] };
  }

  if (input.result.ok) {
    // Suscripcion exitosa: confirmar sin mencionar conexion con otros buscadores.
    return {
      state: initialState,
      replies: [
        M.mainMenuReply(
          "Te avisaremos si hay novedades sobre este caso. " +
          "Gracias por ayudar a que nadie se quede atras.",
        ),
      ],
    };
  }

  // Fallo: mensaje generico.
  return {
    state: initialState,
    replies: [
      M.mainMenuReply(
        "No pudimos registrar tu seguimiento ahora mismo. Por favor, intentalo de nuevo en un momento.",
      ),
    ],
  };
}

// ── Paso: sin coincidencia — ofrecer registro ──────────────────────────────────

function stepNoMatch(
  state: UnifiedEntryState,
  input: UnifiedEntryInput,
): UnifiedEntryStepResult {
  if (input.kind === "effect_result") {
    return { state, replies: [] };
  }

  const text = input.text;

  if (isConfirm(text)) {
    // Usuario quiere registrar el caso nuevo.
    // Transicionamos al flujo de registro existente de la maquina principal.
    if (state.domain === "pet") {
      const newState: ConversationState = { flow: "register_pet", step: "nombre", draft: {} };
      return {
        state: newState,
        replies: [reply(M.REGISTER_PET_ASK_NOMBRE, M.skipButtons())],
      };
    }
    const newState: ConversationState = { flow: "register", step: "nombre", draft: {} };
    return {
      state: newState,
      replies: [reply(M.REGISTER_ASK_NOMBRE)],
    };
  }

  if (isCancel(text)) {
    return {
      state: initialState,
      replies: [M.mainMenuReply(M.CANCELLED)],
    };
  }

  // Respuesta no reconocida: re-preguntar.
  const subject = state.domain === "pet" ? "mascota" : "persona";
  return {
    state,
    replies: [
      reply(`Quieres registrar la ${subject} como caso nuevo para recibir avisos? (Responde Si o No)`),
    ],
  };
}
