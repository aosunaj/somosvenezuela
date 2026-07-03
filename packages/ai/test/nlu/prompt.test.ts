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
