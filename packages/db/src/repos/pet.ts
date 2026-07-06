import {
  DEFAULT_FUENTE,
  DEFAULT_VERIFICACION,
  petCreateSchema,
  type OwnedPet,
  type Pet,
  type PetCreate,
  type PublicPet,
} from "core";
import type { DbClient } from "../client.js";
import { DbError } from "../errors.js";
import { publicRowToPublicPet, rowToPet } from "../mappers.js";
import {
  PET_PUBLIC_COLUMNS,
  type PetPublicRow,
  type PetRow,
} from "../types.js";

// Repositorio de mascotas.
//   - ESCRITURA -> tabla base `pets`.
//   - LECTURA PUBLICA -> SOLO la vista `pets_public` (sin contact_id).

/** Columnas minimas para la vista del DUENO (sin contact_id ni datos de mas). */
type OwnedPetRow = Pick<PetRow, "id" | "nombre" | "tipo" | "raza" | "zona" | "estado">;

/** Tope de registros propios a listar (suficiente para un usuario; evita payloads enormes). */
const OWNED_LIST_LIMIT = 50;

export interface PetRepo {
  /** ESCRITURA. Crea una mascota en la tabla base. Devuelve el registro completo (interno). */
  create(input: PetCreate): Promise<Pet>;
  /** LECTURA PUBLICA. Lista mascotas desde la vista pets_public (sin contacto). */
  listPublic(limit?: number): Promise<PublicPet[]>;
  /** LECTURA PUBLICA. Obtiene una mascota publica por id (null si no existe). */
  getPublic(id: string): Promise<PublicPet | null>;
  /** BORRADO. Elimina la mascota de la tabla base por id. */
  remove(id: string): Promise<void>;
  /**
   * LECTURA DEL DUENO. Lista las mascotas ligadas a un contacto (sus propias
   * mascotas) para que elija cual marcar/borrar SIN pegar codigos. Lee la tabla base
   * filtrando por contact_id, pero devuelve SOLO la vista del dueno (`OwnedPet`): id +
   * datos para reconocerla + estado, NUNCA contact_id (guardrail #1).
   */
  listByContact(contactId: string): Promise<OwnedPet[]>;
  /**
   * RESCATADO (reporte del dueno). Marca la mascota como encontrada con vida:
   * estado='encontrada_viva', verificacion='sin_verificar'. NUNCA fija 'verificada':
   * un reporte del dueno SUGIERE, no confirma (guardrail #4). Espeja PersonRepo.markFound.
   */
  markFound(id: string): Promise<void>;
}

/** Construye el repositorio de mascotas sobre un cliente Supabase de servicio. */
export function createPetRepo(client: DbClient): PetRepo {
  return {
    async create(input: PetCreate): Promise<Pet> {
      const data = petCreateSchema.parse(input);

      const insert = {
        nombre: data.nombre ?? null,
        tipo: data.tipo ?? null,
        raza: data.raza ?? null,
        zona: data.zona ?? null,
        foto_url: data.foto_url ?? null,
        fuente: data.fuente ?? DEFAULT_FUENTE,
        contact_id: data.contact_id ?? null,
      };

      const { data: row, error } = await client
        .from("pets")
        .insert(insert)
        .select("*")
        .single<PetRow>();

      if (error) throw new DbError(`No se pudo crear la mascota: ${error.message}`, error.code);
      if (!row) throw new DbError("Insert de mascota no devolvio fila.");
      return rowToPet(row);
    },

    async listPublic(limit = 50): Promise<PublicPet[]> {
      const { data, error } = await client
        .from("pets_public")
        .select(PET_PUBLIC_COLUMNS)
        .order("created_at", { ascending: false })
        .limit(limit)
        .returns<PetPublicRow[]>();

      if (error) throw new DbError(`No se pudo listar mascotas publicas: ${error.message}`, error.code);
      return (data ?? []).map(publicRowToPublicPet);
    },

    async getPublic(id: string): Promise<PublicPet | null> {
      const { data, error } = await client
        .from("pets_public")
        .select(PET_PUBLIC_COLUMNS)
        .eq("id", id)
        .maybeSingle<PetPublicRow>();

      if (error) throw new DbError(`No se pudo obtener mascota publica: ${error.message}`, error.code);
      return data ? publicRowToPublicPet(data) : null;
    },

    async remove(id: string): Promise<void> {
      const { error } = await client.from("pets").delete().eq("id", id);
      if (error) throw new DbError(`No se pudo borrar la mascota: ${error.message}`, error.code);
    },

    async listByContact(contactId: string): Promise<OwnedPet[]> {
      // Tabla base filtrada por el contacto dueno, seleccionando SOLO las columnas de
      // la vista del dueno (jamas contact_id). Mas recientes primero.
      const { data, error } = await client
        .from("pets")
        .select("id, nombre, tipo, raza, zona, estado")
        .eq("contact_id", contactId)
        .order("created_at", { ascending: false })
        .limit(OWNED_LIST_LIMIT)
        .returns<OwnedPetRow[]>();

      if (error) {
        throw new DbError(`No se pudo listar las mascotas del dueno: ${error.message}`, error.code);
      }
      return (data ?? []).map((row) => ({
        id: row.id,
        nombre: row.nombre ?? null,
        tipo: row.tipo ?? null,
        raza: row.raza ?? null,
        zona: row.zona ?? null,
        estado: row.estado,
      }));
    },

    async markFound(id: string): Promise<void> {
      // Reporte del dueno: encontrada con vida, SIN verificar. Nunca 'verificada'
      // (guardrail #4): un reporte del dueno sugiere, no confirma. Registramos
      // 'updated_at' para dejar rastro de CUANDO se marco (guardrail #8).
      const update: Pick<PetRow, "estado" | "verificacion" | "updated_at"> = {
        estado: "encontrada_viva",
        verificacion: DEFAULT_VERIFICACION,
        updated_at: new Date().toISOString(),
      };
      // .select('id') nos devuelve las filas afectadas: si no matchea ninguna (la
      // mascota se borro entre la autorizacion y el update, TOCTOU), data viene vacio
      // y NO debemos responder un 200 falso: lanzamos un DbError controlado.
      const { data, error } = await client
        .from("pets")
        .update(update)
        .eq("id", id)
        .select("id");
      if (error) {
        throw new DbError(`No se pudo marcar la mascota como encontrada: ${error.message}`, error.code);
      }
      if (data === null || (Array.isArray(data) && data.length === 0)) {
        throw new DbError("Mascota no encontrada al marcar como encontrada.");
      }
    },
  };
}
