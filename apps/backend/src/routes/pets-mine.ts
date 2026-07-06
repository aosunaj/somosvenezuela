import { ownedPetSchema, plataformaCanalSchema, type PlataformaCanal } from "core";
import { z } from "zod";
import type { ChannelLinkRepo, PetRepo } from "db";
import { sensitiveRouteRateLimit } from "../rate-limit.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

// Ruta de "MIS MASCOTAS" por canal: lista las mascotas que el DUENO creo desde su canal
// (plataforma + chatId), para que elija cual marcar SIN pegar codigos. Espeja
// routes/persons-mine.ts.
//
// SEGURIDAD/PRIVACIDAD (guardrail #1): la respuesta es la vista del dueno (`OwnedPet`):
// id + datos para reconocerla + estado. NUNCA contact_id ni dato de contacto. La
// identidad es el propio canal (mismo modelo de confianza que el borrado y el rescatado
// seguros): quien controla el chat ve SOLO sus propias mascotas.
//
// No devuelve 403 si el canal es desconocido o no tiene mascotas: responde una lista
// VACIA. Asi el bot puede decir "no tienes mascotas aqui" sin revelar nada de nadie.
//
// Para no tocar deps.ts, recibe sus repos (todos de `db`) por parametro explicito.

export interface PetsMineDeps {
  /** Helper de vinculo: resuelve el contacto dueno de un canal. */
  channelLinkRepo: ChannelLinkRepo;
  /** Repo de mascotas: lista las mascotas ligadas al contacto (vista del dueno). */
  petRepo: PetRepo;
}

// Credenciales de propiedad del canal. Aceptadas en el body; con respaldo por
// headers (x-plataforma / x-chat-id) para clientes que no envian cuerpo.
const ownershipBodySchema = z
  .object({
    plataforma: plataformaCanalSchema,
    chatId: z.string().trim().min(1),
  })
  .strict();

/** Lee la prueba de propiedad del body o, en su defecto, de las cabeceras. */
function readOwnership(
  body: unknown,
  headers: Record<string, unknown>,
): { plataforma: PlataformaCanal; chatId: string } | null {
  // 1) Preferimos el body si trae algo.
  if (body !== undefined && body !== null && Object.keys(body as object).length > 0) {
    const parsed = ownershipBodySchema.safeParse(body);
    return parsed.success ? parsed.data : null;
  }

  // 2) Respaldo por headers.
  const rawPlataforma = headers["x-plataforma"];
  const rawChatId = headers["x-chat-id"];
  const plataforma = Array.isArray(rawPlataforma) ? rawPlataforma[0] : rawPlataforma;
  const chatId = Array.isArray(rawChatId) ? rawChatId[0] : rawChatId;

  const parsed = ownershipBodySchema.safeParse({ plataforma, chatId });
  return parsed.success ? parsed.data : null;
}

// La respuesta es SIEMPRE la vista del dueno (sin contacto). Lista vacia = sin mascotas.
const mineResponseSchema = z.object({
  pets: z.array(ownedPetSchema),
});

/**
 * Registra POST /pets/mine-by-channel.
 *
 * Body: { plataforma, chatId } (o cabeceras x-plataforma / x-chat-id). Resuelve el
 * contacto dueno del canal y devuelve sus mascotas (vista del dueno). Sin prueba de
 * propiedad valida, o canal desconocido, responde { pets: [] } (nunca 403).
 */
export function registerPetsMineRoutes(app: FastifyInstance, deps: PetsMineDeps): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.route({
    method: "POST",
    url: "/pets/mine-by-channel",
    // Rate limit ESTRICTO (guardrail #6): lectura sensible por canal (anti-enumeracion).
    config: sensitiveRouteRateLimit,
    schema: {
      response: { 200: mineResponseSchema },
    },
    handler: async (request, reply) => {
      const ownership = readOwnership(request.body, request.headers as Record<string, unknown>);
      if (ownership === null) {
        // Sin prueba de propiedad valida: lista vacia (no revelamos nada).
        return reply.code(200).send({ pets: [] });
      }

      const contactId = await deps.channelLinkRepo.findContactByChannel(
        ownership.plataforma,
        ownership.chatId,
      );
      if (contactId === null) {
        // Canal desconocido: el usuario no tiene mascotas ligadas aqui.
        return reply.code(200).send({ pets: [] });
      }

      const pets = await deps.petRepo.listByContact(contactId);
      return reply.code(200).send({ pets });
    },
  });
}
