// Handler del flujo unificado buscar/registrar en el adaptador de Telegram (Slice U).
//
// Intercepta updates de texto cuando la sesion activa es un UnifiedEntryState,
// delega al reducer puro `stepUnifiedEntry`, ejecuta los efectos (busqueda,
// suscripcion al caso), y persiste el nuevo estado.
//
// Contrato de privacidad (guardrail #1):
//   - El candidato se presenta via `safeCandidateSummary` en core: nunca expone
//     contact_id, channel_id ni numeros de telefono del registrante.
//   - B-1 dedup: la suscripcion llama SOLO a subscribeToCase; NUNCA abre relay.
//
// Retorna true si el update fue manejado; false si el llamador debe seguir.

import {
  stepUnifiedEntry,
  type UnifiedEntryState,
  type SearchCandidate,
  type AiExtractEffect,
  type AiExtractOutcome,
  type AiProposal,
  type SearchUnifiedEffect,
} from "core/unified-entry";
import {
  extractIntent,
  type ClaudeNluClient,
  type Extraction,
  type ExtractIntentDeps,
} from "ai";
import type { TelegramTransport } from "../ports.js";
import { sendReplies } from "../send-replies.js";

// ── Tipos del handler ─────────────────────────────────────────────────────────

/**
 * Subconjunto del BackendClient que este handler necesita.
 * Los metodos son mas estrechos que el full BackendClient para evitar acoplar
 * el handler a metodos que no usa.
 */
export interface UnifiedEntryBackendPort {
  /** Busca personas por texto libre. Devuelve candidatos publicos (sin PII). */
  searchPersonsUnified(query: string): Promise<readonly SearchCandidate[]>;
  /** Busca mascotas por texto libre. Devuelve candidatos publicos (sin PII). */
  searchPetsUnified(query: string): Promise<readonly SearchCandidate[]>;
  /** Suscribe el canal al caso (interes, sin relay ni consentimiento). */
  subscribeToCase(caseId: string, domain: string): Promise<{ readonly ok: boolean }>;
}

/**
 * Puerto de la capa de IA (NLU) para el handler. Transporta el `ClaudeNluClient`
 * (inyectado en `index.ts`) y los umbrales opcionales. `client` puede ser null: en
 * ese caso `extractIntent` degrada a `unavailable` y el bot cae al flujo clasico.
 */
export interface UnifiedEntryAiDeps {
  readonly client: ClaudeNluClient | null;
  readonly timeoutMs?: number;
  readonly confidenceMin?: number;
}

/** Dependencias inyectables del handler del flujo unificado. */
export interface UnifiedEntryHandlerDeps {
  readonly transport: TelegramTransport;
  readonly backend: UnifiedEntryBackendPort;
  readonly sessions: {
    get(chatId: number): unknown;
    set(chatId: number, state: unknown): void;
  };
  /**
   * Capa de IA OPCIONAL. Ausente o con `client: null` → la IA queda desactivada y el
   * flujo unificado busca por keywords exactamente como hoy (fail-open, Fase C).
   */
  readonly ai?: UnifiedEntryAiDeps;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Extrae chatId y texto de un update de Telegram de tipo mensaje. Toma `text` o, si no
 * viene, el `caption` (Telegram pone al pie de una foto el texto en `caption`, no en
 * `text`): asi una foto CON descripcion al pie no pierde el dato dentro del flujo
 * unificado (paridad con handle-update, que ya usa `text ?? caption`).
 */
function parseTextMessage(
  rawUpdate: unknown,
): { chatId: number; text: string } | null {
  if (typeof rawUpdate !== "object" || rawUpdate === null) return null;
  const message = (rawUpdate as Record<string, unknown>)["message"];
  if (typeof message !== "object" || message === null) return null;
  const chat = (message as Record<string, unknown>)["chat"];
  const rawText = (message as Record<string, unknown>)["text"];
  const rawCaption = (message as Record<string, unknown>)["caption"];
  const text =
    typeof rawText === "string"
      ? rawText
      : typeof rawCaption === "string"
        ? rawCaption
        : undefined;
  if (text === undefined) return null;
  const chatId = (chat as Record<string, unknown> | null | undefined)?.["id"];
  if (typeof chatId !== "number") return null;
  return { chatId, text };
}

/** Comprueba si un estado es un UnifiedEntryState. */
function isUnifiedEntryState(state: unknown): state is UnifiedEntryState {
  return (
    typeof state === "object" &&
    state !== null &&
    (state as Record<string, unknown>)["flow"] === "unified_entry"
  );
}

// ── Handler principal ─────────────────────────────────────────────────────────

/**
 * Procesa un update de Telegram cuando la sesion esta en flujo `unified_entry`.
 *
 * Devuelve true si el update fue manejado; false si la sesion no esta en el
 * flujo unificado (el llamador debe seguir con el handler de la maquina normal).
 */
export async function handleUnifiedEntryUpdate(
  rawUpdate: unknown,
  deps: UnifiedEntryHandlerDeps,
): Promise<boolean> {
  // Solo procesa mensajes de texto.
  const parsed = parseTextMessage(rawUpdate);
  if (parsed === null) return false;

  const { chatId, text } = parsed;
  const session = deps.sessions.get(chatId);

  // Solo actua si la sesion esta en el flujo unificado.
  if (!isUnifiedEntryState(session)) return false;

  // ── Paso 1: reduccion pura ────────────────────────────────────────────────
  const input: { kind: "text"; text: string } = { kind: "text", text };
  const { state: nextState, replies, effect } = stepUnifiedEntry(session, input);

  // Persiste el nuevo estado.
  deps.sessions.set(chatId, nextState);

  // Envia las replies previas al efecto (el menu principal sale como inline via marcador).
  await sendReplies(chatId, replies, deps.transport);

  // ── Paso 2: ejecucion del efecto (si lo hay) ──────────────────────────────
  if (effect === undefined) return true;

  if (effect.type === "ai_extract") {
    await runAiExtract(chatId, effect, deps);
    return true;
  }

  if (effect.type === "search_unified") {
    await runSearchUnified(chatId, effect, deps);
    return true;
  }

  if (effect.type === "subscribe_to_case") {
    // Suscribir al canal al caso (B-1 dedup: nunca relay).
    let ok = false;
    try {
      const result = await deps.backend.subscribeToCase(effect.caseId, effect.domain);
      ok = result.ok;
    } catch {
      ok = false;
    }

    // Re-inject el resultado en la maquina.
    const currentState = deps.sessions.get(chatId);
    if (!isUnifiedEntryState(currentState)) return true;

    const { state: afterSubscribe, replies: subReplies } = stepUnifiedEntry(
      currentState as UnifiedEntryState,
      { kind: "effect_result", result: { type: "subscribe_to_case", ok } },
    );
    deps.sessions.set(chatId, afterSubscribe);
    await sendReplies(chatId, subReplies, deps.transport);
    return true;
  }

  if (effect.type === "start_register") {
    // La transicion al flujo register ya la hace el reducer pure (no-match + si).
    // El adaptador no necesita hacer nada extra aqui: el nuevo estado (register/register_pet)
    // ya fue persistido arriba. Las replies ya se enviaron.
    return true;
  }

  return true;
}

// ── Ejecucion de efectos ────────────────────────────────────────────────────

/**
 * Ejecuta un `ai_extract`: llama a `extractIntent` (con fallback GARANTIZADO a
 * `ok:false`), re-inyecta el `AiExtractOutcome` y, si el reducer degrada a una
 * busqueda (search_unified), la ejecuta en cadena. La IA NUNCA deja el efecto sin
 * cerrar: siempre re-inyecta un resultado y el bot responde.
 */
async function runAiExtract(
  chatId: number,
  effect: AiExtractEffect,
  deps: UnifiedEntryHandlerDeps,
): Promise<void> {
  const outcome = await extractProposal(effect.text, deps.ai);

  const currentState = deps.sessions.get(chatId);
  if (!isUnifiedEntryState(currentState)) return;

  const afterExtract = stepUnifiedEntry(currentState as UnifiedEntryState, {
    kind: "effect_result",
    result: { type: "ai_extract", outcome },
  });
  deps.sessions.set(chatId, afterExtract.state);
  await sendReplies(chatId, afterExtract.replies, deps.transport);

  // Cadena de efecto: la degradacion (o una propuesta no accionable) emite una
  // busqueda clasica que hay que ejecutar en la misma vuelta.
  if (afterExtract.effect?.type === "search_unified") {
    await runSearchUnified(chatId, afterExtract.effect, deps);
  }
}

/**
 * Ejecuta un `search_unified` contra el backend y re-inyecta el resultado. Ante un
 * fallo de la busqueda, informa y re-inyecta un resultado vacio para que la maquina
 * transite limpiamente (sin colgar). Factorizado para reusarse desde `runAiExtract`.
 */
async function runSearchUnified(
  chatId: number,
  effect: SearchUnifiedEffect,
  deps: UnifiedEntryHandlerDeps,
): Promise<void> {
  let results: readonly SearchCandidate[] = [];
  try {
    results =
      effect.domain === "pet"
        ? await deps.backend.searchPetsUnified(effect.query)
        : await deps.backend.searchPersonsUnified(effect.query);
  } catch {
    // Si la busqueda falla, informamos al usuario y volvemos al inicio.
    await deps.transport.sendMessage(
      chatId,
      "No pudimos buscar en este momento. Por favor, intentalo de nuevo en un rato.",
    );
    const currentState = deps.sessions.get(chatId);
    if (isUnifiedEntryState(currentState)) {
      const errorResult = stepUnifiedEntry(currentState as UnifiedEntryState, {
        kind: "effect_result",
        result: { type: "search_result", results: [] },
      });
      deps.sessions.set(chatId, errorResult.state);
      await sendReplies(chatId, errorResult.replies, deps.transport);
    }
    return;
  }

  const currentState = deps.sessions.get(chatId);
  if (!isUnifiedEntryState(currentState)) return;

  const { state: afterSearch, replies: searchReplies } = stepUnifiedEntry(
    currentState as UnifiedEntryState,
    { kind: "effect_result", result: { type: "search_result", results } },
  );
  deps.sessions.set(chatId, afterSearch);
  await sendReplies(chatId, searchReplies, deps.transport);
}

// ── Puente IA (ai.ExtractionOutcome → core.AiExtractOutcome) ──────────────────

/**
 * Llama a `extractIntent` y MAPEA su `ExtractionOutcome` al `AiExtractOutcome` de
 * core. Blindaje absoluto (REGLA DE ORO): aunque `extractIntent` nunca deberia
 * lanzar, un try/catch garantiza que ante CUALQUIER cosa devolvemos `{ ok:false }`,
 * de modo que la IA jamas cuelga el bot ni deja el efecto abierto.
 *
 * PRIVACIDAD (guardrail #1): NUNCA loggea el texto del usuario; solo un enum de
 * `reason` + `latencyMs` cuando la extraccion no se uso por un motivo interesante.
 */
async function extractProposal(
  text: string,
  ai: UnifiedEntryAiDeps | undefined,
): Promise<AiExtractOutcome> {
  const startedAt = Date.now();
  try {
    const deps: ExtractIntentDeps = {
      client: ai?.client ?? null,
      ...(ai?.timeoutMs !== undefined ? { timeoutMs: ai.timeoutMs } : {}),
      ...(ai?.confidenceMin !== undefined ? { confidenceMin: ai.confidenceMin } : {}),
    };
    const outcome = await extractIntent({ text }, deps);
    if (outcome.ok) {
      return { ok: true, proposal: mapExtractionToProposal(outcome.extraction) };
    }
    // `unavailable` es el estado NORMAL sin clave (no ruido); el resto se observa.
    if (outcome.reason !== "unavailable") {
      logNluFailure(outcome.reason, Date.now() - startedAt);
    }
    return { ok: false };
  } catch {
    logNluFailure("error", Date.now() - startedAt);
    return { ok: false };
  }
}

/** Mapea la extraccion de `ai` a la propuesta plana de core (evita el ciclo core→ai). */
function mapExtractionToProposal(extraction: Extraction): AiProposal {
  const e = extraction.entidades;
  return {
    intencion: extraction.intencion,
    dominio: extraction.dominio,
    entidades: {
      nombre: e.nombre ?? null,
      edad: e.edad ?? null,
      zona: e.zona ?? null,
      descripcion: e.descripcion ?? null,
      tipo: e.tipo ?? null,
      raza: e.raza ?? null,
    },
    confianza: extraction.confianza,
  };
}

/** Log PII-free de una extraccion no usada: solo `reason` + `latencyMs`. */
function logNluFailure(reason: string, latencyMs: number): void {
  // NUNCA el texto del usuario ni el cuerpo del modelo (guardrail #1).
  console.warn(`[bot-telegram][nlu] extraccion no usada { reason: ${reason}, latencyMs: ${latencyMs} }`);
}
