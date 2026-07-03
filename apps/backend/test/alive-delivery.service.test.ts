import { describe, expect, it } from "vitest";
import type { Notification, NotificationCreate } from "db";
import {
  buildAliveDeliveryPayload,
  deliverAliveMessage,
  REDACTED_MINOR_MESSAGE,
  type AliveDeliveryContext,
  type AliveDeliveryMessage,
} from "../src/services/alive-delivery.js";

// Tests del servicio COMPARTIDO de entrega de mensajes "estoy vivo" (issue #16).
// Datos SINTETICOS (guardrail #5). Sin Fastify: se prueba la unidad en aislamiento.

const MSG: AliveDeliveryMessage = {
  id: "a1000000-0000-4000-8000-000000000001",
  autorNombre: "Ana Lopez",
  contenido: "estoy bien, refugio norte",
  zona: "Zona Secreta Norte",
};

const CTX_ADULT: AliveDeliveryContext = {
  buscadorContactId: "c0000000-0000-4000-8000-000000000001",
  channelId: "e0000000-0000-4000-8000-000000000001",
  personId: "a0000000-0000-4000-8000-000000000001",
  isMinor: false,
  matchId: "b0000000-0000-4000-8000-000000000001",
};

const CTX_MINOR: AliveDeliveryContext = { ...CTX_ADULT, isMinor: true };

/** Notificacion sintetica que devuelve un create exitoso. */
function fakeNotif(input: NotificationCreate): Notification {
  return {
    id: "f0000000-0000-4000-8000-000000000001",
    contact_id: input.contact_id ?? null,
    channel_id: input.channel_id ?? null,
    tipo: input.tipo,
    prioridad: input.prioridad ?? "normal",
    payload: input.payload ?? null,
    estado: "pendiente",
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

/** Logger espia minimo (compatible con DeliveryLogger). */
function makeSpyLogger() {
  const errors: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  return {
    errors,
    error(obj: Record<string, unknown>, msg: string) {
      errors.push({ obj, msg });
    },
  };
}

describe("buildAliveDeliveryPayload", () => {
  it("ADULTO: payload COMPLETO con nombre, contenido, zona e ids internos; sin redacted", () => {
    const payload = buildAliveDeliveryPayload(MSG, CTX_ADULT);
    const str = JSON.stringify(payload);
    expect(str).toContain("Ana Lopez");
    expect(str).toContain("estoy bien, refugio norte");
    expect(str).toContain("Zona Secreta Norte");
    expect(payload["alive_message_id"]).toBe(MSG.id);
    expect(payload["match_id"]).toBe(CTX_ADULT.matchId);
    expect(payload["person_id"]).toBe(CTX_ADULT.personId);
    expect(payload["redacted"]).toBeUndefined();
    // GUARDRAIL #1: nunca el contact_id del buscador dentro del payload.
    expect(str).not.toContain(CTX_ADULT.buscadorContactId);
  });

  it("MENOR: payload REDACTADO — sin zona, sin contenido, sin nombre; deriva a entidad verificada", () => {
    const payload = buildAliveDeliveryPayload(MSG, CTX_MINOR);
    const str = JSON.stringify(payload);
    // GUARDRAIL #2 (antitrata): jamas la zona ni el contenido del menor.
    expect(str).not.toContain("Zona Secreta Norte");
    expect(str).not.toContain("estoy bien, refugio norte");
    expect(str).not.toContain("Ana Lopez");
    expect(payload["mensaje"]).toBe(REDACTED_MINOR_MESSAGE);
    expect(payload["redacted"]).toBe(true);
    // Aun redactado, conserva los ids internos para trazabilidad.
    expect(payload["alive_message_id"]).toBe(MSG.id);
    expect(payload["match_id"]).toBe(CTX_MINOR.matchId);
  });
});

describe("deliverAliveMessage", () => {
  it("exito: crea la notificacion, marca el mensaje y devuelve 'delivered'", async () => {
    const created: NotificationCreate[] = [];
    const marked: string[] = [];
    const log = makeSpyLogger();

    const outcome = await deliverAliveMessage(
      {
        notificationRepo: {
          async create(input) {
            created.push(input);
            return fakeNotif(input);
          },
        },
        aliveMessagesRepo: {
          async markDelivered(id) {
            marked.push(id);
          },
        },
      },
      MSG,
      CTX_ADULT,
      log,
    );

    expect(outcome).toBe("delivered");
    expect(created).toHaveLength(1);
    expect(created[0]?.tipo).toBe("mensaje_entregado");
    expect(created[0]?.contact_id).toBe(CTX_ADULT.buscadorContactId);
    expect(marked).toEqual([MSG.id]);
    expect(log.errors).toHaveLength(0);
  });

  it("duplicado (unique_violation 23505): NO es error, marca el mensaje y devuelve 'duplicate'", async () => {
    const marked: string[] = [];
    const log = makeSpyLogger();

    const outcome = await deliverAliveMessage(
      {
        notificationRepo: {
          async create() {
            throw Object.assign(new Error("duplicate key value (synthetic)"), {
              code: "23505",
            });
          },
        },
        aliveMessagesRepo: {
          async markDelivered(id) {
            marked.push(id);
          },
        },
      },
      MSG,
      CTX_ADULT,
      log,
    );

    expect(outcome).toBe("duplicate");
    // Idempotencia: el mensaje se marca igual (otro flujo ya lo encolo).
    expect(marked).toEqual([MSG.id]);
    // Un duplicado NO se registra como error (es comportamiento esperado).
    expect(log.errors).toHaveLength(0);
  });

  it("fallo transitorio (sin code): NO marca el mensaje, registra el error y devuelve 'failed'", async () => {
    const marked: string[] = [];
    const log = makeSpyLogger();

    const outcome = await deliverAliveMessage(
      {
        notificationRepo: {
          async create() {
            throw new Error("transient DB error (synthetic)");
          },
        },
        aliveMessagesRepo: {
          async markDelivered(id) {
            marked.push(id);
          },
        },
      },
      MSG,
      CTX_ADULT,
      log,
    );

    expect(outcome).toBe("failed");
    // Queda pendiente (entregado=false) para que el sweep lo reintente.
    expect(marked).toHaveLength(0);
    expect(log.errors).toHaveLength(1);
    expect(log.errors[0]?.msg).toContain("failed to deliver");
  });

  it("markDelivered falla tras crear la notif: sigue siendo 'delivered', registra el error, no lanza", async () => {
    const created: NotificationCreate[] = [];
    const log = makeSpyLogger();

    const outcome = await deliverAliveMessage(
      {
        notificationRepo: {
          async create(input) {
            created.push(input);
            return fakeNotif(input);
          },
        },
        aliveMessagesRepo: {
          async markDelivered() {
            throw new Error("mark failed (synthetic)");
          },
        },
      },
      MSG,
      CTX_ADULT,
      log,
    );

    // La notificacion YA se encolo una vez: el resultado es 'delivered' pese al fallo
    // al marcar. El sweep reintentara marcar (chocara con el indice unico -> duplicate).
    expect(outcome).toBe("delivered");
    expect(created).toHaveLength(1);
    expect(log.errors).toHaveLength(1);
    expect(log.errors[0]?.msg).toContain("mark delivered");
  });
});
