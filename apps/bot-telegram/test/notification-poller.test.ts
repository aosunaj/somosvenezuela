import { describe, expect, it } from "vitest";
import {
  HttpNotificationsClient,
  pollOnce,
  type MessageSender,
  type NotificationsClient,
  type PendingNotification,
  type PollerLogger,
} from "../src/notification-poller.js";

// Pruebas de la logica pura del poller de notificaciones (sin red ni timers).
// Verifican que: entrega solo lo de su plataforma, marca como enviado solo tras
// un envio exitoso, y degrada con seguridad ante fallos (no marca, no crashea).

// ── Dobles en memoria ──────────────────────────────────────────────────────────

class FakeNotificationsClient implements NotificationsClient {
  readonly marked: string[] = [];
  readonly markAttempts: string[] = [];
  #pending: PendingNotification[];
  #failMark: Set<string>;
  readonly #failFetch: boolean;

  constructor(
    pending: PendingNotification[],
    opts: { failMark?: readonly string[]; failFetch?: boolean } = {},
  ) {
    this.#pending = pending;
    this.#failMark = new Set(opts.failMark ?? []);
    this.#failFetch = opts.failFetch ?? false;
  }

  async fetchPending(): Promise<readonly PendingNotification[]> {
    if (this.#failFetch) throw new Error("backend caido (sintetico)");
    return this.#pending;
  }

  async markSent(id: string): Promise<void> {
    this.markAttempts.push(id);
    if (this.#failMark.has(id)) throw new Error("marcado fallido (sintetico)");
    this.marked.push(id);
  }

  /** Permite que un id que antes fallaba al marcar ahora tenga exito. */
  stopFailingMark(id: string): void {
    this.#failMark.delete(id);
  }
}

interface SentMessage {
  readonly chatId: string;
  readonly text: string;
}

class FakeSender implements MessageSender {
  readonly sent: SentMessage[] = [];
  readonly #failFor: Set<string>;

  constructor(failForChatIds: readonly string[] = []) {
    this.#failFor = new Set(failForChatIds);
  }

  async send(chatId: string, text: string): Promise<void> {
    if (this.#failFor.has(chatId)) throw new Error("envio fallido (sintetico)");
    this.sent.push({ chatId, text });
  }
}

/** Logger silencioso: no queremos ruido en la salida de los tests. */
const silentLogger: PollerLogger = { error: (): void => undefined };

// chat_id sintetico (id numerico de Telegram como cadena, no PII real).
const CHAT_A = "100100100";
const CHAT_B = "200200200";

function notif(
  overrides: Partial<PendingNotification> & { id: string },
): PendingNotification {
  return {
    plataforma: "telegram",
    chat_id: CHAT_A,
    payload: { mensaje: "Hay una novedad sobre tu busqueda." },
    ...overrides,
  };
}

describe("pollOnce", () => {
  it("entrega cada notificacion de telegram y la marca como enviada", async () => {
    const client = new FakeNotificationsClient([
      notif({ id: "n1", chat_id: CHAT_A }),
      notif({ id: "n2", chat_id: CHAT_B }),
    ]);
    const sender = new FakeSender();

    const outcome = await pollOnce(client, sender, silentLogger);

    expect(outcome).toEqual({ delivered: 2, skipped: 0, failed: 0 });
    expect(sender.sent).toEqual([
      { chatId: CHAT_A, text: "Hay una novedad sobre tu busqueda." },
      { chatId: CHAT_B, text: "Hay una novedad sobre tu busqueda." },
    ]);
    expect(client.marked).toEqual(["n1", "n2"]);
  });

  it("ignora las notificaciones de otra plataforma (no las envia ni las marca)", async () => {
    const client = new FakeNotificationsClient([
      notif({ id: "n1", plataforma: "whatsapp" }),
      notif({ id: "n2", plataforma: "telegram" }),
    ]);
    const sender = new FakeSender();

    const outcome = await pollOnce(client, sender, silentLogger);

    expect(outcome).toEqual({ delivered: 1, skipped: 1, failed: 0 });
    expect(sender.sent.map((m) => m.chatId)).toEqual([CHAT_A]);
    expect(client.marked).toEqual(["n2"]);
  });

  it("acepta el cuerpo en payload.text ademas de payload.mensaje", async () => {
    const client = new FakeNotificationsClient([
      { id: "n1", plataforma: "telegram", chat_id: CHAT_A, payload: { text: "Texto alterno." } },
    ]);
    const sender = new FakeSender();

    await pollOnce(client, sender, silentLogger);

    expect(sender.sent).toEqual([{ chatId: CHAT_A, text: "Texto alterno." }]);
    expect(client.marked).toEqual(["n1"]);
  });

  it("NO marca como enviada si el envio falla (se reintentara)", async () => {
    const client = new FakeNotificationsClient([notif({ id: "n1", chat_id: CHAT_A })]);
    const sender = new FakeSender([CHAT_A]);

    const outcome = await pollOnce(client, sender, silentLogger);

    expect(outcome).toEqual({ delivered: 0, skipped: 0, failed: 1 });
    expect(sender.sent).toHaveLength(0);
    expect(client.marked).toHaveLength(0);
  });

  it("no crashea ni marca si fetchPending falla", async () => {
    const client = new FakeNotificationsClient([], { failFetch: true });
    const sender = new FakeSender();

    const outcome = await pollOnce(client, sender, silentLogger);

    expect(outcome).toEqual({ delivered: 0, skipped: 0, failed: 0 });
    expect(client.marked).toHaveLength(0);
  });

  it("cuenta como fallo si entrega pero no puede marcar", async () => {
    const client = new FakeNotificationsClient([notif({ id: "n1", chat_id: CHAT_A })], {
      failMark: ["n1"],
    });
    const sender = new FakeSender();

    const outcome = await pollOnce(client, sender, silentLogger);

    expect(outcome).toEqual({ delivered: 0, skipped: 0, failed: 1 });
    // Se entrego (posible doble entrega futura) pero quedo sin marcar.
    expect(sender.sent).toHaveLength(1);
    expect(client.marked).toHaveLength(0);
  });

  it("DEDUP (FIX S2): si markSent fallo, el siguiente ciclo NO reenvia y reintenta marcar", async () => {
    const client = new FakeNotificationsClient([notif({ id: "n1", chat_id: CHAT_A })], {
      failMark: ["n1"],
    });
    const sender = new FakeSender();
    // El set persiste entre ciclos (como en runNotificationPoller).
    const deliveredUnmarked = new Set<string>();

    // Ciclo 1: se entrega pero el marcado falla -> queda en el set, sin reenviar.
    const first = await pollOnce(client, sender, silentLogger, deliveredUnmarked);
    expect(first).toEqual({ delivered: 0, skipped: 0, failed: 1 });
    expect(sender.sent).toHaveLength(1);
    expect(deliveredUnmarked.has("n1")).toBe(true);

    // Ciclo 2: misma notificacion sigue pendiente, pero NO se reenvia; solo se
    // reintenta el marcado. Ahora dejamos que el marcado tenga exito.
    client.stopFailingMark("n1");
    const second = await pollOnce(client, sender, silentLogger, deliveredUnmarked);

    // send NO se volvio a llamar: una sola entrega en total.
    expect(sender.sent).toHaveLength(1);
    // El marcado se reintento (2 intentos) y el segundo tuvo exito.
    expect(client.markAttempts).toEqual(["n1", "n1"]);
    expect(client.marked).toEqual(["n1"]);
    expect(second).toEqual({ delivered: 1, skipped: 0, failed: 0 });
    expect(deliveredUnmarked.has("n1")).toBe(false);
  });
});

// FIX 2 (judgment-day): HttpNotificationsClient usaba `fetch` crudo (sin timeout) en
// `fetchPending`/`markSent`. Un backend en cold start dejaba la peticion colgada hasta
// el default de undici (~300s), congelando el `for(;;)` de `runNotificationPoller` y
// deteniendo TODA la entrega de notificaciones (incluidas las de "estoy vivo").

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

describe("HttpNotificationsClient: timeout de red (nunca colgado)", () => {
  it("fetchPending aborta y rechaza en vez de colgarse indefinidamente", async () => {
    const client = new HttpNotificationsClient("https://backend.test", "svc-token", 5);
    await withFetch(makeHangingFetch(), async () => {
      await expect(client.fetchPending()).rejects.toThrow();
    });
  });

  it("markSent aborta y rechaza en vez de colgarse indefinidamente", async () => {
    const client = new HttpNotificationsClient("https://backend.test", "svc-token", 5);
    await withFetch(makeHangingFetch(), async () => {
      await expect(client.markSent("n1")).rejects.toThrow();
    });
  });

  it("un fetchPending colgado NO bloquea el ciclo: pollOnce se degrada y el loop sigue", async () => {
    // Cliente REAL (no el fake de arriba) con timeout corto: prueba que la capa de
    // red completa (HttpNotificationsClient + fetchWithTimeout) no cuelga el ciclo
    // de pollOnce, que ya sabe degradarse ante un fetchPending que lanza.
    const client = new HttpNotificationsClient("https://backend.test", "svc-token", 5);
    const sender = new FakeSender();

    await withFetch(makeHangingFetch(), async () => {
      const outcome = await pollOnce(client, sender, silentLogger);
      // Se degrada en silencio (sin PII) y deja el ciclo listo para el siguiente:
      // el loop de runNotificationPoller puede continuar en la proxima iteracion.
      expect(outcome).toEqual({ delivered: 0, skipped: 0, failed: 0 });
    });
  });
});
