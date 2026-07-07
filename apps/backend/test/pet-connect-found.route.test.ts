import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { errorHandler } from "../src/errors.js";
import {
  registerPetConnectFoundRoutes,
  type PetConnectFoundRouteDeps,
} from "../src/routes/pet-connect-found.js";

// Tests de POST /pets/:id/found-connect: conexion AUTOMATICA de mascota encontrada.
// AUTH Modelo B: x-bot-secret fail-closed. La ruta delega en connectFoundPet y
// responde el status. Fakes PROPIOS, Fastify a mano. Datos SINTETICOS (guardrail #1).

const PET_ID = "b0000000-0000-4000-8000-000000000001";
const OWNER_CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const OWNER_CHANNEL_ID = "e0000000-0000-4000-8000-000000000001";
const BOT_SECRET = "test-bot-secret";
const BOT_HEADERS = { "x-bot-secret": BOT_SECRET };

/** Deps de la ruta con spies; `ownerContactId: null` fuerza 'unavailable'. */
function makeDeps(opts: { ownerContactId?: string | null } = {}): PetConnectFoundRouteDeps {
  const ownerContactId =
    opts.ownerContactId === undefined ? OWNER_CONTACT_ID : opts.ownerContactId;
  return {
    botSecret: BOT_SECRET,
    channelLinkRepo: {
      ensureChannel: vi
        .fn()
        .mockResolvedValue({ contactId: "c0000000-0000-4000-8000-00000000000f", channelId: "e0000000-0000-4000-8000-00000000000f" }),
      findChannelIdByContact: vi.fn().mockResolvedValue(OWNER_CHANNEL_ID),
    },
    secureDeleteRepo: {
      getPetContactId: vi.fn().mockResolvedValue(ownerContactId),
    },
    matchRepo: {
      create: vi.fn().mockResolvedValue({ id: "a0000000-0000-4000-8000-000000000001" }),
    },
    consentRepo: {
      // Anti-spam (FIX 4): sin sesion pendiente previa entre finder y dueno.
      findPendingBetween: vi.fn().mockResolvedValue(null),
      // Protección del "no": sin sesion declinada previa por defecto.
      findDeclinedBetween: vi.fn().mockResolvedValue(null),
      openConsentSession: vi.fn().mockResolvedValue("d0000000-0000-4000-8000-000000000001"),
      acceptConsent: vi.fn().mockResolvedValue("accepted_one"),
    },
    notificationRepo: {
      create: vi.fn().mockResolvedValue({ id: "n-1" }),
    },
  } as unknown as PetConnectFoundRouteDeps;
}

let app: FastifyInstance;

async function buildWith(deps: PetConnectFoundRouteDeps): Promise<void> {
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  registerPetConnectFoundRoutes(app, deps);
  await app.ready();
}

afterEach(async () => {
  await app.close();
});

describe("POST /pets/:id/found-connect — auth Modelo B (fail-closed)", () => {
  it("401 si falta el header x-bot-secret", async () => {
    const deps = makeDeps();
    await buildWith(deps);
    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-connect`,
      payload: { channel: { plataforma: "telegram", chatId: "tg-finder" } },
    });
    expect(res.statusCode).toBe(401);
    // No debe ejecutar ningun efecto de conexion.
    expect((deps.matchRepo.create as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((deps.notificationRepo.create as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("401 si el header x-bot-secret es incorrecto", async () => {
    const deps = makeDeps();
    await buildWith(deps);
    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-connect`,
      headers: { "x-bot-secret": "secreto-equivocado" },
      payload: { channel: { plataforma: "telegram", chatId: "tg-finder" } },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("POST /pets/:id/found-connect — validacion", () => {
  it("400 si falta channel", async () => {
    await buildWith(makeDeps());
    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-connect`,
      headers: BOT_HEADERS,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it("400 si el id de la mascota no es un uuid", async () => {
    await buildWith(makeDeps());
    const res = await app.inject({
      method: "POST",
      url: `/pets/no-es-uuid/found-connect`,
      headers: BOT_HEADERS,
      payload: { channel: { plataforma: "telegram", chatId: "tg-finder" } },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /pets/:id/found-connect — resultado del servicio", () => {
  it("200 { status: 'requested' } en el camino feliz", async () => {
    const deps = makeDeps();
    await buildWith(deps);
    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-connect`,
      headers: BOT_HEADERS,
      payload: { channel: { plataforma: "telegram", chatId: "tg-finder" } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "requested" });
    expect((deps.notificationRepo.create as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it("200 { status: 'unavailable' } si la mascota no tiene contacto dueno", async () => {
    const deps = makeDeps({ ownerContactId: null });
    await buildWith(deps);
    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-connect`,
      headers: BOT_HEADERS,
      payload: { channel: { plataforma: "telegram", chatId: "tg-finder" } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "unavailable" });
  });
});
