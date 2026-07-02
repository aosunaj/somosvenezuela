import { describe, expect, it } from "vitest";
import type { AliveMessage } from "core";
import type { MatchConfirmContext, Notification, NotificationCreate } from "db";
import {
  sweepUndeliveredAliveMessages,
  type SweepAliveDeps,
} from "../src/services/alive-delivery.js";

// Tests del sweep de re-entrega de mensajes "estoy vivo" (issue #16 WU2). Fakes de
// repos PROPIOS (no toca BD). Datos SINTETICOS (guardrail #5).

const SEARCH_ID = "d0000000-0000-4000-8000-000000000001";
const PERSON_A = "a0000000-0000-4000-8000-000000000001";
const PERSON_B = "a0000000-0000-4000-8000-000000000002";
const CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const CHANNEL_ID = "e0000000-0000-4000-8000-000000000001";
const MATCH_1 = "b0000000-0000-4000-8000-000000000001";
const MATCH_2 = "b0000000-0000-4000-8000-000000000002";
const MSG_A = "f1000000-0000-4000-8000-000000000001";
const MSG_B = "f1000000-0000-4000-8000-000000000002";

function makeMsg(id: string, personId: string | null = PERSON_A): AliveMessage {
  return {
    id,
    autorNombre: "Ana Lopez",
    tipo: "texto",
    contenido: "estoy bien, refugio norte",
    zona: null,
    personId,
    entregado: false,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeCtx(matchId: string, overrides: Partial<MatchConfirmContext> = {}): MatchConfirmContext {
  return {
    matchId,
    searchId: SEARCH_ID,
    personId: PERSON_A,
    buscadorContactId: CONTACT_ID,
    channelId: CHANNEL_ID,
    isMinor: false,
    ...overrides,
  };
}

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

function spyLogger() {
  const errors: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  return {
    errors,
    error(obj: Record<string, unknown>, msg: string) {
      errors.push({ obj, msg });
    },
  };
}

interface Captured {
  created: NotificationCreate[];
  marked: string[];
  confirmedCalls: string[];
  ctxCalls: string[];
}

function build(opts: {
  pending: AliveMessage[];
  confirmed?: (personId: string) => string[];
  confirmContext?: (matchId: string) => MatchConfirmContext | null;
  create?: (input: NotificationCreate, cap: Captured) => Notification;
}): { deps: SweepAliveDeps; cap: Captured } {
  const cap: Captured = { created: [], marked: [], confirmedCalls: [], ctxCalls: [] };
  const deps: SweepAliveDeps = {
    notificationRepo: {
      async create(input) {
        if (opts.create) return opts.create(input, cap);
        cap.created.push(input);
        return fakeNotif(input);
      },
    },
    aliveMessagesRepo: {
      async listUndelivered() {
        return opts.pending;
      },
      async markDelivered(id) {
        cap.marked.push(id);
      },
    },
    matchRepo: {
      async getConfirmedMatchIdsForPerson(personId) {
        cap.confirmedCalls.push(personId);
        return (opts.confirmed ?? (() => []))(personId);
      },
      async getConfirmContext(matchId) {
        cap.ctxCalls.push(matchId);
        return (opts.confirmContext ?? ((id) => makeCtx(id)))(matchId);
      },
    },
  };
  return { deps, cap };
}

describe("sweepUndeliveredAliveMessages", () => {
  it("re-entrega un mensaje pendiente al buscador de su match confirmado y lo marca", async () => {
    const { deps, cap } = build({
      pending: [makeMsg(MSG_A)],
      confirmed: () => [MATCH_1],
    });
    const log = spyLogger();

    const res = await sweepUndeliveredAliveMessages(deps, log);

    expect(res).toEqual({ scanned: 1, delivered: 1 });
    expect(cap.created).toHaveLength(1);
    expect(cap.created[0]?.tipo).toBe("mensaje_entregado");
    expect(cap.created[0]?.contact_id).toBe(CONTACT_ID);
    expect(cap.marked).toEqual([MSG_A]);
    expect(log.errors).toHaveLength(0);
  });

  it("con 2 matches confirmados entrega UNA sola vez (para tras el primer exito)", async () => {
    const { deps, cap } = build({
      pending: [makeMsg(MSG_A)],
      confirmed: () => [MATCH_1, MATCH_2],
    });

    const res = await sweepUndeliveredAliveMessages(deps, spyLogger());

    expect(res).toEqual({ scanned: 1, delivered: 1 });
    expect(cap.created).toHaveLength(1);
    expect(cap.marked).toEqual([MSG_A]);
    // Corta tras MATCH_1: nunca consulta el contexto del segundo match.
    expect(cap.ctxCalls).toEqual([MATCH_1]);
  });

  it("sin matches confirmados: no entrega, no marca, queda pendiente", async () => {
    const { deps, cap } = build({
      pending: [makeMsg(MSG_A)],
      confirmed: () => [],
    });

    const res = await sweepUndeliveredAliveMessages(deps, spyLogger());

    expect(res).toEqual({ scanned: 1, delivered: 0 });
    expect(cap.created).toHaveLength(0);
    expect(cap.marked).toHaveLength(0);
  });

  it("busqueda anonima (sin buscadorContactId): salta, no entrega ni marca", async () => {
    const { deps, cap } = build({
      pending: [makeMsg(MSG_A)],
      confirmed: () => [MATCH_1],
      confirmContext: (id) => makeCtx(id, { buscadorContactId: null }),
    });

    const res = await sweepUndeliveredAliveMessages(deps, spyLogger());

    expect(res).toEqual({ scanned: 1, delivered: 0 });
    expect(cap.created).toHaveLength(0);
    expect(cap.marked).toHaveLength(0);
  });

  it("fallo transitorio en el 1er match: reintenta con el 2do y entrega", async () => {
    let createCalls = 0;
    const { deps, cap } = build({
      pending: [makeMsg(MSG_A)],
      confirmed: () => [MATCH_1, MATCH_2],
      create: (input, cap) => {
        createCalls++;
        // El primer intento de entrega (match 1) falla; el segundo (match 2) pasa.
        if (createCalls === 1) throw new Error("transient DB error (synthetic)");
        cap.created.push(input);
        return fakeNotif(input);
      },
    });
    const log = spyLogger();

    const res = await sweepUndeliveredAliveMessages(deps, log);

    expect(res).toEqual({ scanned: 1, delivered: 1 });
    expect(cap.marked).toEqual([MSG_A]);
    expect(cap.ctxCalls).toEqual([MATCH_1, MATCH_2]);
    // Un fallo transitorio se registra (el del match 1).
    expect(log.errors.some((e) => e.msg.includes("failed to deliver"))).toBe(true);
  });

  it("best-effort: si getConfirmedMatchIdsForPerson lanza para un mensaje, sigue con el resto", async () => {
    const { deps, cap } = build({
      pending: [makeMsg(MSG_A, PERSON_A), makeMsg(MSG_B, PERSON_B)],
      confirmed: (personId) => {
        if (personId === PERSON_A) throw new Error("BD error (synthetic)");
        return [MATCH_2];
      },
    });
    const log = spyLogger();

    const res = await sweepUndeliveredAliveMessages(deps, log);

    // El mensaje A falla al resolver matches; el B se entrega igual.
    expect(res).toEqual({ scanned: 2, delivered: 1 });
    expect(cap.marked).toEqual([MSG_B]);
    expect(log.errors.some((e) => e.msg.includes("failed to load confirmed matches"))).toBe(true);
  });

  it("idempotencia: unique_violation (23505) al crear se trata como duplicado y marca", async () => {
    const { deps, cap } = build({
      pending: [makeMsg(MSG_A)],
      confirmed: () => [MATCH_1],
      create: () => {
        throw Object.assign(new Error("duplicate key value (synthetic)"), {
          code: "23505",
        });
      },
    });
    const log = spyLogger();

    const res = await sweepUndeliveredAliveMessages(deps, log);

    expect(res).toEqual({ scanned: 1, delivered: 1 });
    // Duplicado -> marca igual, sin registrar error.
    expect(cap.marked).toEqual([MSG_A]);
    expect(log.errors).toHaveLength(0);
  });

  it("salta mensajes con person_id null (no hay a quien entregar)", async () => {
    const { deps, cap } = build({
      pending: [makeMsg(MSG_A, null)],
      confirmed: () => [MATCH_1],
    });

    const res = await sweepUndeliveredAliveMessages(deps, spyLogger());

    expect(res).toEqual({ scanned: 1, delivered: 0 });
    // Ni siquiera intenta resolver matches para un mensaje sin persona.
    expect(cap.confirmedCalls).toHaveLength(0);
    expect(cap.marked).toHaveLength(0);
  });
});
