import { describe, expect, it } from "vitest";
import { extractionSchema } from "../../src/nlu/schema.js";

// Datos SINTETICOS — sin PII real (guardrails #1, CLAUDE.md).
// Contrato del esquema de extraccion NLU: forma estricta, cotas de edad del core.

/** Extraccion valida minima (todas las entidades presentes). */
const VALID = {
  intencion: "buscar",
  dominio: "persona",
  entidades: {
    nombre: "Rocío",
    edad: 47,
    zona: "La Guaira",
    descripcion: null,
    tipo: null,
    raza: null,
  },
  confianza: 0.9,
} as const;

describe("extractionSchema — forma valida", () => {
  it("acepta una extraccion completa y bien formada", () => {
    const result = extractionSchema.safeParse(VALID);
    expect(result.success).toBe(true);
  });

  it("acepta entidades vacias (todos los campos son nullish)", () => {
    const result = extractionSchema.safeParse({
      intencion: "desconocida",
      dominio: "desconocido",
      entidades: {},
      confianza: 0,
    });
    expect(result.success).toBe(true);
  });

  it("acepta el caso mascota con tipo/raza", () => {
    const result = extractionSchema.safeParse({
      intencion: "registrar",
      dominio: "mascota",
      entidades: { descripcion: "perro cerca de Catia", tipo: "perro", raza: "mestizo" },
      confianza: 0.72,
    });
    expect(result.success).toBe(true);
  });
});

describe("extractionSchema — rechazos (strict + cotas)", () => {
  it("rechaza un campo extra en la raiz (.strict)", () => {
    const result = extractionSchema.safeParse({ ...VALID, foo: "x" });
    expect(result.success).toBe(false);
  });

  it("rechaza un campo extra en entidades (.strict)", () => {
    const result = extractionSchema.safeParse({
      ...VALID,
      entidades: { ...VALID.entidades, apellido2: "y" },
    });
    expect(result.success).toBe(false);
  });

  it("rechaza edad fuera de rango (500 > 129, cota del core)", () => {
    const result = extractionSchema.safeParse({
      ...VALID,
      entidades: { ...VALID.entidades, edad: 500 },
    });
    expect(result.success).toBe(false);
  });

  it("rechaza edad no entera", () => {
    const result = extractionSchema.safeParse({
      ...VALID,
      entidades: { ...VALID.entidades, edad: 12.5 },
    });
    expect(result.success).toBe(false);
  });

  it("rechaza confianza fuera de [0,1]", () => {
    expect(extractionSchema.safeParse({ ...VALID, confianza: 1.5 }).success).toBe(false);
    expect(extractionSchema.safeParse({ ...VALID, confianza: -0.1 }).success).toBe(false);
  });

  it("rechaza una intencion desconocida (enum cerrado)", () => {
    const result = extractionSchema.safeParse({ ...VALID, intencion: "borrar" });
    expect(result.success).toBe(false);
  });

  it("rechaza si falta un campo requerido", () => {
    const { intencion: _omit, ...withoutIntencion } = VALID;
    const result = extractionSchema.safeParse(withoutIntencion);
    expect(result.success).toBe(false);
  });
});
