import { describe, expect, it } from "vitest";
import type { AliveMessage } from "core";
import type { MatchConfirmContext, Notification, NotificationCreate } from "db";
import {
  sweepUndeliveredAliveMessages,
  type SweepAliveDeps,
} from "../src/services/alive-delivery.js";

// Tests del sweep de re-entrega de mensajes "estoy vivo" (issue #16 WU2). Fakes de
// repos PROPIOS (no toca BD). Datos SINTETICOS (guardrail #5).
//
// El sweep va DRIVEN POR MATCHES CONFIRMADOS: escanea solo personas con match confirmado
// (getPersonIdsWithConfirmedMatches) y, de ellas, sus mensajes pendientes
// (getPendingByPersonId). Asi los pendientes sin match confirmado no saturan el barrido.

const SEARCH_ID = "d0000000-0000-4000-8000-000000000001";
const PERSON_A = "a0000000-0000-4000-8000-000000000001";
const PERSON_B = "a0000000-0000-4000-8000-000000000002";
const CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const CHANNEL_ID = "e0000000-0000-4000-8000-000000000001";
const MATCH_1 = "b0000000-0000-4000-8000-000000000001";
const MATCH_2 = "b0000000-0000-4000-8000-000000000002";
const MSG_A = "f1000000-0000-4000-8000-000000000001";
const MSG_B = "f1000000-0000-4000-8000-000000000002";

function makeMsg(id: string, personId: string): AliveMessage {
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
  pendingCalls: string[];
  confirmedCalls: string[];
  ctxCalls: string[];
}

function build(opts: {
  personIds: string[];
  pendingByPerson?: (personId: string) => AliveMessage[];
  confirmedByPerson?: (personId: string) => string[];
  confirmContext?: (matchId: string) => MatchConfirmContext | null;
  create?: (input: NotificationCreate, cap: Captured) => Notification;
}): { deps: SweepAliveDeps; cap: Captured } {
  const cap: Captured = {
    created: [],
    marked: [],
    pendingCalls: [],
    confirmedCalls: [],
    ctxCalls: [],
  };
  const deps: SweepAliveDeps = {
    notificationRepo: {
      async create(input) {
        if (opts.create) return opts.create(input, cap);
        cap.created.push(input);
        return fakeNotif(input);
      },
    },
    aliveMessagesRepo: {
      async getPendingByPersonId(personId) {
        cap.pendingCalls.push(personId);
        return (opts.pendingByPerson ?? (() => []))(personId);
      },
      async markDelivered(id) {
        cap.marked.push(id);
      },
    },
    matchRepo: {
      async getPersonIdsWithConfirmedMatches() {
        return opts.personIds;
      },
      async getConfirmedMatchIdsForPerson(personId) {
        cap.confirmedCalls.push(personId);
        return (opts.confirmedByPerson ?? (() => []))(personId);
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
  it("re-entrega el pendiente de una persona con match confirmado y lo marca", async () => {
    const { deps, cap } = build({
      personIds: [PERSON_A],
      pendingByPerson: () => [makeMsg(MSG_A, PERSON_A)],
      confirmedByPerson: () => [MATCH_1],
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
      personIds: [PERSON_A],
      pendingByPerson: () => [makeMsg(MSG_A, PERSON_A)],
      confirmedByPerson: () => [MATCH_1, MATCH_2],
    });

    const res = await sweepUndeliveredAliveMessages(deps, spyLogger());

    expect(res).toEqual({ scanned: 1, delivered: 1 });
    expect(cap.created).toHaveLength(1);
    expect(cap.marked).toEqual([MSG_A]);
    // Corta tras MATCH_1: nunca consulta el contexto del segundo match.
    expect(cap.ctxCalls).toEqual([MATCH_1]);
  });

  it("persona con match confirmado pero SIN mensajes pendientes: no entrega, no consulta matches", async () => {
    const { deps, cap } = build({
      personIds: [PERSON_A],
      pendingByPerson: () => [],
      confirmedByPerson: () => [MATCH_1],
    });

    const res = await sweepUndeliveredAliveMessages(deps, spyLogger());

    expect(res).toEqual({ scanned: 0, delivered: 0 });
    expect(cap.created).toHaveLength(0);
    expect(cap.marked).toHaveLength(0);
    // Corta antes de resolver matches si no hay pendientes.
    expect(cap.confirmedCalls).toHaveLength(0);
  });

  it("busqueda anonima (sin buscadorContactId): salta, no entrega ni marca", async () => {
    const { deps, cap } = build({
      personIds: [PERSON_A],
      pendingByPerson: () => [makeMsg(MSG_A, PERSON_A)],
      confirmedByPerson: () => [MATCH_1],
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
      personIds: [PERSON_A],
      pendingByPerson: () => [makeMsg(MSG_A, PERSON_A)],
      confirmedByPerson: () => [MATCH_1, MATCH_2],
      create: (input, cap) => {
        createCalls++;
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
    expect(log.errors.some((e) => e.msg.includes("failed to deliver"))).toBe(true);
  });

  it("best-effort: si getPendingByPersonId lanza para una persona, sigue con la siguiente", async () => {
    const { deps, cap } = build({
      personIds: [PERSON_A, PERSON_B],
      pendingByPerson: (personId) => {
        if (personId === PERSON_A) throw new Error("BD error (synthetic)");
        return [makeMsg(MSG_B, PERSON_B)];
      },
      confirmedByPerson: () => [MATCH_2],
    });
    const log = spyLogger();

    const res = await sweepUndeliveredAliveMessages(deps, log);

    // La persona A falla al cargar pendientes; la B se entrega igual.
    expect(res).toEqual({ scanned: 1, delivered: 1 });
    expect(cap.marked).toEqual([MSG_B]);
    expect(log.errors.some((e) => e.msg.includes("failed to load pending messages"))).toBe(true);
  });

  it("idempotencia: unique_violation (23505) al crear se trata como duplicado y marca", async () => {
    const { deps, cap } = build({
      personIds: [PERSON_A],
      pendingByPerson: () => [makeMsg(MSG_A, PERSON_A)],
      confirmedByPerson: () => [MATCH_1],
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

  it("sin personas con match confirmado: no escanea nada", async () => {
    const { deps, cap } = build({
      personIds: [],
      pendingByPerson: () => [makeMsg(MSG_A, PERSON_A)],
    });

    const res = await sweepUndeliveredAliveMessages(deps, spyLogger());

    expect(res).toEqual({ scanned: 0, delivered: 0 });
    // Ni siquiera pregunta por pendientes si no hay personas con match confirmado.
    expect(cap.pendingCalls).toHaveLength(0);
    expect(cap.marked).toHaveLength(0);
  });
});
