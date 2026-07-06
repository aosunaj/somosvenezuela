import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import type { ChannelLinkRepo, PetRepo, SecureDeleteRepo } from "db";
import { errorHandler } from "../src/errors.js";
import { registerPetMarkFoundSecureRoutes } from "../src/routes/pet-mark-found-secure.js";

// Tests de POST /pets/:id/found-by-channel (rescatado seguro de MASCOTA por propiedad
// del canal). Espeja mark-found-secure.test.ts. Misma autorizacion que el borrado
// seguro; en vez de borrar, marca el estado. SIN auditoria (Slice 1). Fakes PROPIOS,
// Fastify a mano. Datos SINTETICOS.

const OWNER_CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const OTHER_CONTACT_ID = "c0000000-0000-4000-8000-000000000002";
const PET_ID = "b0000000-0000-4000-8000-000000000001";

interface Calls {
  markedFound: string[];
}

/** Fake channelLinkRepo: el canal (telegram, "tg-owner") pertenece a OWNER_CONTACT_ID. */
function makeFakeChannelLinkRepo(): ChannelLinkRepo {
  return {
    async ensureChannel() {
      return { contactId: OWNER_CONTACT_ID, channelId: "e0000000-0000-4000-8000-000000000001" };
    },
    async findContactByChannel(plataforma, chatId) {
      if (plataforma === "telegram" && chatId === "tg-owner") return OWNER_CONTACT_ID;
      return null;
    },
  };
}

/** Fake secureDeleteRepo: la mascota PET_ID pertenece a `petContactId`. */
function makeFakeSecureDeleteRepo(petContactId: string | null): SecureDeleteRepo {
  return {
    async getPersonContactId() {
      return null;
    },
    async getPetContactId(petId) {
      return petId === PET_ID ? petContactId : null;
    },
    async deletePersonAndOwner() {
      throw new Error("no usado en estos tests");
    },
  };
}

/** Fake petRepo: solo implementa markFound (captura los ids); el resto sin uso. */
function makeFakePetRepo(calls: Calls): PetRepo {
  return {
    async create() {
      throw new Error("no usado en estos tests");
    },
    async listPublic() {
      return [];
    },
    async getPublic() {
      return null;
    },
    async remove() {
      throw new Error("no usado en estos tests");
    },
    async listByContact() {
      return [];
    },
    async markFound(id) {
      calls.markedFound.push(id);
    },
  };
}

let app: FastifyInstance;
let calls: Calls;

async function buildWith(petContactId: string | null): Promise<void> {
  calls = { markedFound: [] };
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  registerPetMarkFoundSecureRoutes(app, {
    channelLinkRepo: makeFakeChannelLinkRepo(),
    secureDeleteRepo: makeFakeSecureDeleteRepo(petContactId),
    petRepo: makeFakePetRepo(calls),
  });
  await app.ready();
}

afterEach(async () => {
  await app.close();
});

describe("POST /pets/:id/found-by-channel — dueno correcto", () => {
  beforeEach(async () => {
    await buildWith(OWNER_CONTACT_ID);
  });

  it("marca (200) cuando el canal pertenece al contacto de la mascota", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-by-channel`,
      payload: { plataforma: "telegram", chatId: "tg-owner" },
    });

    expect(res.statusCode).toBe(200);
    expect(calls.markedFound).toEqual([PET_ID]);
  });

  it("acepta la prueba de propiedad por cabeceras (sin body)", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-by-channel`,
      headers: { "x-plataforma": "telegram", "x-chat-id": "tg-owner" },
    });

    expect(res.statusCode).toBe(200);
    expect(calls.markedFound).toHaveLength(1);
  });
});

describe("POST /pets/:id/found-by-channel — no autorizado", () => {
  it("403 si el canal pertenece a OTRO contacto", async () => {
    await buildWith(OTHER_CONTACT_ID);

    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-by-channel`,
      payload: { plataforma: "telegram", chatId: "tg-owner" },
    });

    expect(res.statusCode).toBe(403);
    expect(calls.markedFound).toHaveLength(0);
  });

  it("403 si el canal no existe (findContactByChannel null)", async () => {
    await buildWith(OWNER_CONTACT_ID);

    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-by-channel`,
      payload: { plataforma: "telegram", chatId: "tg-desconocido" },
    });

    expect(res.statusCode).toBe(403);
    expect(calls.markedFound).toHaveLength(0);
  });

  it("403 si la mascota no tiene contacto", async () => {
    await buildWith(null);

    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-by-channel`,
      payload: { plataforma: "telegram", chatId: "tg-owner" },
    });

    expect(res.statusCode).toBe(403);
    expect(calls.markedFound).toHaveLength(0);
  });

  it("403 si falta la prueba de propiedad (sin body ni headers)", async () => {
    await buildWith(OWNER_CONTACT_ID);

    const res = await app.inject({
      method: "POST",
      url: `/pets/${PET_ID}/found-by-channel`,
    });

    expect(res.statusCode).toBe(403);
    expect(calls.markedFound).toHaveLength(0);
  });
});
