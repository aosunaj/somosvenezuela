import { describe, expect, it } from "vitest";
import { buildExtractionPrompt, redactPhones } from "../../src/nlu/prompt.js";

// guardrails-allow: synthetic-phone-fixtures (numero venezolano sintetico para probar la redaccion)
//
// Datos SINTETICOS — sin PII real (guardrails #1). El unico proposito de este
// numero es verificar que JAMAS llega al modelo: se redacta antes de construir
// el prompt (guardrail #1 — el telefono no viaja a Claude).
const SYNTHETIC_PHONE = "+58 412 555 1234";

describe("prompt NLU — redaccion de telefonos (guardrail #1)", () => {
  it("el prompt construido no contiene el telefono del usuario", () => {
    const { system, user } = buildExtractionPrompt(
      `busco a Rocío, 47, La Guaira. mi teléfono es ${SYNTHETIC_PHONE} llamame`,
    );
    const whole = `${system}\n${user}`;
    expect(whole).not.toContain(SYNTHETIC_PHONE);
    // Ni siquiera fragmentos del numero deben sobrevivir.
    expect(whole).not.toContain("412");
    expect(whole).not.toContain("555");
    expect(whole).not.toContain("1234");
  });

  it("conserva el resto del mensaje (solo redacta el telefono)", () => {
    const { user } = buildExtractionPrompt(
      `se perdió mi perro cerca de Catia, tel ${SYNTHETIC_PHONE}`,
    );
    expect(user).toContain("perro");
    expect(user).toContain("Catia");
  });

  it("redactPhones reemplaza el numero por un marcador, sin dígitos del telefono", () => {
    const redacted = redactPhones(`contacto ${SYNTHETIC_PHONE} gracias`);
    expect(redacted).not.toContain("412");
    expect(redacted).toContain("contacto");
    expect(redacted).toContain("gracias");
  });

  it("un texto sin telefono queda intacto", () => {
    const clean = "busco a mi hija en Chacao, tiene 8 años";
    expect(redactPhones(clean)).toBe(clean);
  });
});

// FIX 2 (judgment-day, CRITICAL): `redactPhones` reutilizaba el `PHONE_REGEX` de
// core, que NO cubre estos formatos venezolanos comunes — verificados en produccion
// como una fuga real de telefono hacia Claude (un tercero). Datos SINTETICOS.
describe("redactPhones — formatos venezolanos que el PHONE_REGEX de core NO cubria (FIX 2)", () => {
  it.each([
    ["con parentesis y guion", "(0412) 123-4567"],
    ["cuatro grupos con guiones", "0412-123-45-67"],
    ["cuatro grupos con espacios", "0412 123 45 67"],
    ["embebido en una frase", "mi wsp es 0412 123 45 67"],
    ["con prefijo internacional", "+58 412 555 1234"],
    ["contiguo sin separadores", "04121234567"],
  ])("redacta: %s (%s)", (_label, phoneText) => {
    const redacted = redactPhones(phoneText);
    expect(redacted).not.toContain("412");
    expect(redacted).toContain("[teléfono omitido]");
  });

  it("NO redacta una edad suelta ('47')", () => {
    const text = "47";
    expect(redactPhones(text)).toBe(text);
  });

  it("NO redacta una edad mencionada en una frase ('tengo 47 años')", () => {
    const text = "tengo 47 años";
    expect(redactPhones(text)).toBe(text);
  });

  it("redacta el telefono embebido en una frase y conserva el resto del texto", () => {
    const redacted = redactPhones("mi wsp es 0412 123 45 67, gracias");
    expect(redacted).not.toContain("412");
    expect(redacted).toContain("mi wsp es");
    expect(redacted).toContain("gracias");
  });
});

// FIX 3 (judgment-day pre-prod gate, CRITICAL): la clase de separadores del
// candidato solo aceptaba [\s.\-]. Un telefono unido por CUALQUIER otro
// separador (coma, barra, punto medio, guion corto/largo, etc.) se partia en
// trozos < PHONE_MIN_DIGITS y se fugaba ENTERO a Claude (un tercero) — misma
// clase de bug que FIX 2, invariante #1. Datos SINTETICOS. Regla real: un
// telefono son digitos unidos por cualquier cosa que NO sea una letra.
describe("redactPhones — separadores fuera de [\\s.\\-] que se fugaban (FIX 3)", () => {
  it.each([
    ["coma", "0412,123,4567"],
    ["barra", "0412/123/4567"],
    ["punto medio", "0412·123·4567"],
    ["guion corto (en dash)", "0412–123–4567"],
    ["guion largo (em dash)", "0412—123—4567"],
    ["coma con espacios (realista)", "wsp 0412, 123, 4567"],
    ["barras con espacios (realista)", "mi numero 0412 / 123 / 4567"],
  ])("redacta: %s (%s)", (_label, phoneText) => {
    const redacted = redactPhones(phoneText);
    expect(redacted).not.toContain("412");
    expect(redacted).toContain("[teléfono omitido]");
  });

  it("redacta con guion largo y conserva el resto de la frase", () => {
    const redacted = redactPhones("llamame al 0412—123—4567, gracias");
    expect(redacted).not.toContain("412");
    expect(redacted).toContain("llamame al");
    expect(redacted).toContain("gracias");
  });

  // Anti-regresion: ensanchar los separadores NO debe redactar numeros cortos.
  it.each([
    ["edad suelta", "47"],
    ["edad en frase", "tengo 47 años"],
    ["numeros cortos separados por palabras", "8 gatos y 3 perros"],
  ])("NO redacta: %s (%s)", (_label, text) => {
    expect(redactPhones(text)).toBe(text);
  });
});
