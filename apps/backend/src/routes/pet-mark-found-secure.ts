import { z } from "zod";
import { plataformaCanalSchema, type PlataformaCanal } from "core";
import type { ChannelLinkRepo, PetRepo, SecureDeleteRepo } from "db";
import { apiError } from "../errors.js";
import { idParamsSchema } from "../schemas.js";
import { sensitiveRouteRateLimit } from "../rate-limit.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

// Ruta de RESCATADO SEGURO de MASCOTA por canal (el propio dueno reporta "aparecio con
// vida"). Espeja routes/mark-found-secure.ts para mascotas.
//
// Misma autorizacion que el BORRADO/RESCATADO SEGURO de personas: el solicitante prueba
// la PROPIEDAD demostrando que controla el canal (plataforma + chatId) ligado al contacto
// de esa mascota. Si coincide -> marca estado=encontrada_viva, verificacion=sin_verificar
// y responde 200. Si NO -> 403. No se filtra si la mascota existe.
//
// CRITICO (guardrail #4): NUNCA fija 'verificada'. Un reporte del dueno SUGIERE, no
// confirma. SLICE 1: sin auditoria de cambio de estado (la tabla person_state_changes es
// solo de personas; el equivalente para mascotas queda para el Slice 2).
//
// Para no tocar deps.ts, recibe sus repos (todos de `db`) por parametro explicito.

export interface PetMarkFoundSecureDeps {
  /** Helper de vinculo: resuelve el contacto dueno de un canal. */
  channelLinkRepo: ChannelLinkRepo;
  /** Lectura del contacto ligado a la mascota (autorizacion por propiedad). */
  secureDeleteRepo: SecureDeleteRepo;
  /** Repo de mascotas: aplica el cambio de estado (markFound). */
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

/**
 * Registra POST /pets/:id/found-by-channel.
 *
 * Autoriza por PROPIEDAD del canal: findContactByChannel(plataforma, chatId) debe
 * coincidir con el contact_id de la mascota. 200 si autorizado, 403 si no.
 */
export function registerPetMarkFoundSecureRoutes(
  app: FastifyInstance,
  deps: PetMarkFoundSecureDeps,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.route({
    method: "POST",
    url: "/pets/:id/found-by-channel",
    // Rate limit ESTRICTO (guardrail #6): operacion sensible por canal. Solo se aplica
    // si el plugin global esta registrado (ver app.ts); en tests sin plugin es un no-op.
    config: sensitiveRouteRateLimit,
    schema: {
      params: idParamsSchema,
    },
    handler: async (request, reply) => {
      const ownership = readOwnership(request.body, request.headers as Record<string, unknown>);
      if (ownership === null) {
        // Sin prueba de propiedad valida: no autorizado (no revelamos detalles).
        return reply
          .code(403)
          .send(apiError("forbidden", "No autorizado para actualizar este registro."));
      }

      const petId = request.params.id;

      // Contacto dueno del canal probado y contacto ligado a la mascota.
      const [ownerContactId, petContactId] = await Promise.all([
        deps.channelLinkRepo.findContactByChannel(ownership.plataforma, ownership.chatId),
        deps.secureDeleteRepo.getPetContactId(petId),
      ]);

      // Autorizado SOLO si ambos resuelven al MISMO contacto. Si la mascota no tiene
      // contacto, o el canal no existe, o no coinciden -> 403.
      const autorizado =
        ownerContactId !== null &&
        petContactId !== null &&
        ownerContactId === petContactId;

      if (!autorizado) {
        return reply
          .code(403)
          .send(apiError("forbidden", "No autorizado para actualizar este registro."));
      }

      // Reporte del dueno: encontrada con vida, SIN verificar (nunca 'verificada').
      await deps.petRepo.markFound(petId);

      return reply.code(200).send({ ok: true });
    },
  });
}
