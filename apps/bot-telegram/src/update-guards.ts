// Guardas de robustez del adaptador para un unico proceso: idempotencia de updates
// y serializacion de escrituras por chat.
//
// LIMITACION MULTI-INSTANCIA (IMPORTANTE): ambas guardas viven EN MEMORIA de ESTE
// proceso. Espejan al InMemorySessionStore (Fase 2, una sola instancia). Con varias
// instancias (escalado horizontal) NO se comparten: dos instancias podrian procesar
// el mismo update o el mismo chat en paralelo. Para ese escenario habria que mover el
// dedup y el lock a un store compartido (Redis/Supabase). La interfaz no cambiaria.

/**
 * Registro en memoria de los `update_id` ya procesados, con TTL. Telegram REINTREGA el
 * mismo update (mismo `update_id`) si no recibe el 200 a tiempo — algo habitual tras un
 * cold start del hosting gratuito. Sin dedup, ese reintento reprocesa los efectos (p. ej.
 * un segundo `create_person`). `markIfNew` es SINCRONO a proposito: marca antes de
 * cualquier `await`, de modo que un reintento concurrente ve el id ya tomado.
 */
export class UpdateDeduplicator {
  /** update_id -> epoch ms en que expira su registro. */
  readonly #seen = new Map<number, number>();
  readonly #ttlMs: number;

  constructor(ttlMs: number = 5 * 60_000) {
    this.#ttlMs = ttlMs;
  }

  /**
   * Marca `updateId` como visto y devuelve `true` si era NUEVO, o `false` si ya se
   * habia procesado (dentro del TTL). `now` es inyectable para tests deterministas.
   */
  markIfNew(updateId: number, now: number = Date.now()): boolean {
    this.#sweep(now);
    const expiresAt = this.#seen.get(updateId);
    if (expiresAt !== undefined && expiresAt > now) return false;
    this.#seen.set(updateId, now + this.#ttlMs);
    return true;
  }

  /** Elimina los registros vencidos para que el mapa no crezca sin limite. */
  #sweep(now: number): void {
    for (const [id, expiresAt] of this.#seen) {
      if (expiresAt <= now) this.#seen.delete(id);
    }
  }
}

/**
 * Serializa el procesamiento por `chatId`: dos updates concurrentes del MISMO chat se
 * ejecutan uno tras otro, nunca en paralelo. Evita que un doble-tap de "Confirmar"
 * (dos updates casi simultaneos) lea el mismo estado y dispare dos veces el efecto de
 * escritura (doble create). Updates de chats DISTINTOS no se bloquean entre si.
 */
export class ChatLock {
  /** chatId -> cola de la ultima tarea encadenada (nunca rechaza). */
  readonly #tails = new Map<number, Promise<void>>();

  /** Ejecuta `task` en exclusion mutua para `chatId` y devuelve su resultado. */
  run<T>(chatId: number, task: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(chatId) ?? Promise.resolve();
    // La tarea corre estrictamente DESPUES de que la anterior termine (previous nunca
    // rechaza), asi las escrituras del mismo chat no se solapan.
    const result = previous.then(() => task());
    // Cola que nunca rechaza: encadena al siguiente llamador y limpia al vaciarse.
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(chatId, tail);
    void tail.then(() => {
      if (this.#tails.get(chatId) === tail) this.#tails.delete(chatId);
    });
    return result;
  }
}
