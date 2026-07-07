import { describe, expect, it } from "vitest";
import type { DbClient } from "../src/client.js";
import { createMatchRepo } from "../src/repos/match.js";
import type { MatchRow, PersonPublicRow } from "../src/types.js";

// Tests de matchRepo con un fake DbClient PROPIO (no toca BD). Datos SINTETICOS.
//
// GUARDRAILS verificados:
//   - #1: listPendingWithContext lee el candidato de persons_public (sin
//     contact_id); getConfirmContext expone buscador_contact_id SOLO al backend.
//   - #2: el candidato sale de persons_public (sin menores), nunca de persons.
//   - #4: create persiste con estado_revision='propuesto' (DEFAULT del esquema).

const SEARCH_ID = "d0000000-0000-4000-8000-000000000001";
const PERSON_ID = "a0000000-0000-4000-8000-000000000001";
const MATCH_ID = "b0000000-0000-4000-8000-000000000001";
const CONTACT_ID = "c0000000-0000-4000-8000-000000000001";
const CHANNEL_ID = "e0000000-0000-4000-8000-000000000001";

interface Capture {
  fromRelations: string[];
  inserts: Array<{ relation: string; values: Record<string, unknown> }>;
  updates: Array<{ relation: string; values: Record<string, unknown>; id: string }>;
  /** Precondiciones (eq mas alla de id) de la ultima UPDATE, para verificar la guarda. */
  updateFilters: Array<Record<string, unknown>>;
}

/** Opciones del fake para probar el gate de menores en getConfirmContext. */
interface FakeOptions {
  /** Edad que devuelve la tabla base `persons` (default 30 = adulto). */
  edad?: number | null;
  /** Si la persona tiene fila en `minors` (default false). */
  minorRow?: boolean;
  /** Filas afectadas que devuelve la UPDATE de setEstadoRevision (default 1 = flipped). */
  updateAffected?: number;
}

const personPublicRow: PersonPublicRow = {
  id: PERSON_ID,
  nombre: "Persona Sintetica",
  apellidos: "Apellido Ficticio",
  edad: 30,
  zona: "Zona Norte",
  descripcion: "Datos de prueba",
  foto_url: null,
  estado: "desaparecida",
  fuente: "propia",
  verificacion: "sin_verificar",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

/**
 * Fake DbClient enrutado por relacion. Soporta:
 *   - matches: insert+single, select+eq(estado_revision)+order+limit, select+eq(id)+maybeSingle, update+eq(id)
 *   - searches: select+eq(id)+maybeSingle (contexto + buscador_contact_id)
 *   - persons_public: select+eq(id)+maybeSingle (candidato publico)
 *   - channels: select+eq(contact_id)+eq(opt_in)+order+limit+maybeSingle
 */
function makeFakeClient(
  matchRow: MatchRow | null,
  capture: Capture,
  options: FakeOptions = {},
): DbClient {
  const edad = options.edad === undefined ? 30 : options.edad;
  const minorRow = options.minorRow ?? false;
  const updateAffected = options.updateAffected ?? 1;

  const makeBuilder = (relation: string): Record<string, unknown> => {
    let mode: "select" | "insert" | "update" = "select";
    let insertValues: Record<string, unknown> | null = null;
    let updateValues: Record<string, unknown> | null = null;
    let idFilter: string | null = null;
    let selectedColumns: string[] | null = null;
    // FIX 3: true si la consulta filtra `.not('person_id', 'is', null)` (solo personas).
    let notPersonIdNull = false;
    // Gap 7: true si la consulta filtra `.not('search_id', 'is', null)` (excluye las
    // conexiones de persona encontrada, que nacen con search_id null).
    let notSearchIdNull = false;
    // Precondiciones eq (mas alla de id) acumuladas para la UPDATE con guarda.
    const updateEqFilters: Record<string, unknown> = {};

    // Fila "completa" por relacion. El fake PROYECTA segun .select() para reflejar
    // PostgREST: una consulta solo devuelve las columnas pedidas (asi una columna
    // SENSIBLE no aparece si el repo no la selecciono).
    const fullRow = (): Record<string, unknown> | null => {
      if (relation === "matches") {
        return matchRow as unknown as Record<string, unknown> | null;
      }
      if (relation === "searches") {
        return { target_nombre: "Persona Buscada", zona: "Zona Norte", buscador_contact_id: CONTACT_ID };
      }
      if (relation === "persons_public") {
        return personPublicRow as unknown as Record<string, unknown>;
      }
      // Base `persons`: solo edad + contact_id (gate de menores de getConfirmContext).
      if (relation === "persons") {
        return { edad, contact_id: CONTACT_ID };
      }
      // Refuerzo de menor: una fila si minorRow, null en caso contrario.
      if (relation === "minors") {
        return minorRow ? { id: "minor-row" } : null;
      }
      if (relation === "channels") return { id: CHANNEL_ID };
      return null;
    };

    const resolveSelectRow = (): unknown => {
      const row = fullRow();
      if (row === null) return null;
      // Si el repo selecciono columnas concretas (no "*"), proyecta solo esas.
      if (selectedColumns === null || selectedColumns.includes("*")) return row;
      const projected: Record<string, unknown> = {};
      for (const col of selectedColumns) {
        if (col in row) projected[col] = row[col];
      }
      return projected;
    };

    /** Ejecuta la UPDATE con guarda: captura filtros/valores y devuelve filas afectadas. */
    const runUpdate = (): { data: Array<{ id: string }>; error: null } => {
      if (idFilter !== null && updateValues !== null) {
        capture.updates.push({ relation, values: updateValues, id: idFilter });
        capture.updateFilters.push({ ...updateEqFilters });
      }
      const rows: Array<{ id: string }> =
        updateAffected > 0 ? Array.from({ length: updateAffected }, () => ({ id: idFilter ?? MATCH_ID })) : [];
      return { data: rows, error: null };
    };

    const builder: Record<string, unknown> = {
      select: (columns?: string) => {
        if (typeof columns === "string") {
          selectedColumns = columns.split(",").map((c) => c.trim());
        }
        // En modo update, `.select('id')` cierra la cadena y se AWAITA: thenable.
        if (mode === "update") {
          return { then: (resolve: (v: unknown) => void) => resolve(runUpdate()) };
        }
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      insert: (values: Record<string, unknown>) => {
        mode = "insert";
        insertValues = values;
        capture.inserts.push({ relation, values });
        return builder;
      },
      update: (values: Record<string, unknown>) => {
        mode = "update";
        updateValues = values;
        return builder;
      },
      eq: (column: string, value: unknown) => {
        if (column === "id") idFilter = value as string;
        else if (mode === "update") updateEqFilters[column] = value;
        return builder;
      },
      // FIX 3: PostgREST `.not(col, op, value)`. Registramos el filtro person_id IS NOT
      // NULL para que `.returns()` excluya (como haria la BD) un match sin person_id.
      not: (column: string, op: string) => {
        if (column === "person_id" && op === "is") notPersonIdNull = true;
        if (column === "search_id" && op === "is") notSearchIdNull = true;
        return builder;
      },
      returns: () => {
        const row = matchRow as MatchRow | null;
        const excludedByPerson = notPersonIdNull && row !== null && row.person_id === null;
        const excludedBySearch = notSearchIdNull && row !== null && row.search_id === null;
        const excluded = excludedByPerson || excludedBySearch;
        return Promise.resolve({ data: matchRow && !excluded ? [matchRow] : [], error: null });
      },
      single: () => {
        const row: MatchRow = {
          id: MATCH_ID,
          search_id: (insertValues?.["search_id"] as string | null) ?? null,
          person_id: (insertValues?.["person_id"] as string | null) ?? null,
          pet_id: (insertValues?.["pet_id"] as string | null) ?? null,
          score: (insertValues?.["score"] as number) ?? 0,
          metodo: (insertValues?.["metodo"] as MatchRow["metodo"]) ?? "trigram",
          // El DEFAULT del esquema fija 'propuesto'; el fake lo refleja.
          estado_revision: "propuesto",
          revisado_por: null,
          // DEFAULTS de reencuentro (migrations/0006): el match nace sin reencuentro.
          consentimiento_buscador: "sin_solicitar",
          consentimiento_registrante: "sin_solicitar",
          reunion_estado: "inactiva",
          created_at: "2026-01-01T00:00:00.000Z",
        };
        return Promise.resolve({ data: row, error: null });
      },
      maybeSingle: () => Promise.resolve({ data: resolveSelectRow(), error: null }),
    };
    return builder;
  };

  const client = {
    from(relation: string) {
      capture.fromRelations.push(relation);
      return makeBuilder(relation);
    },
  };
  return client as unknown as DbClient;
}

function emptyCapture(): Capture {
  return { fromRelations: [], inserts: [], updates: [], updateFilters: [] };
}

const baseMatchRow: MatchRow = {
  id: MATCH_ID,
  search_id: SEARCH_ID,
  person_id: PERSON_ID,
  pet_id: null,
  score: 0.87,
  metodo: "trigram",
  estado_revision: "propuesto",
  revisado_por: null,
  consentimiento_buscador: "sin_solicitar",
  consentimiento_registrante: "sin_solicitar",
  reunion_estado: "inactiva",
  created_at: "2026-01-01T00:00:00.000Z",
};

describe("matchRepo.create", () => {
  it("inserta en 'matches' y nace 'propuesto' (la IA sugiere, los humanos confirman)", async () => {
    const capture = emptyCapture();
    const repo = createMatchRepo(makeFakeClient(null, capture));

    const created = await repo.create({
      search_id: SEARCH_ID,
      person_id: PERSON_ID,
      score: 0.87,
      metodo: "trigram",
    });

    expect(capture.fromRelations).toContain("matches");
    expect(created.estado_revision).toBe("propuesto");
    expect(created.person_id).toBe(PERSON_ID);
    expect(created.score).toBe(0.87);
    // El insert NO fija estado_revision: lo deja al DEFAULT del esquema.
    expect(capture.inserts[0]?.values).not.toHaveProperty("estado_revision");
  });

  it("rechaza score fuera de [0,1] (zod)", async () => {
    const repo = createMatchRepo(makeFakeClient(null, emptyCapture()));
    await expect(
      repo.create({ search_id: SEARCH_ID, person_id: PERSON_ID, score: 1.5, metodo: "trigram" }),
    ).rejects.toThrow();
  });

  it("acepta search_id null con pet_id (conexion de mascota encontrada, sin busqueda formal)", async () => {
    const capture = emptyCapture();
    const repo = createMatchRepo(makeFakeClient(null, capture));

    const created = await repo.create({
      search_id: null,
      pet_id: PERSON_ID,
      score: 1,
      metodo: "exacto",
    });

    expect(created.search_id).toBeNull();
    expect(created.pet_id).toBe(PERSON_ID);
    // El insert persiste search_id null (no se crea una fila de busqueda ficticia).
    expect(capture.inserts[0]?.values).toMatchObject({ search_id: null, pet_id: PERSON_ID });
  });
});

describe("matchRepo.setEstadoRevision", () => {
  it("actualiza estado y revisado_por sobre 'matches' con guarda estado_revision='propuesto'", async () => {
    const capture = emptyCapture();
    const repo = createMatchRepo(makeFakeClient(baseMatchRow, capture));

    const flipped = await repo.setEstadoRevision(MATCH_ID, "confirmado", "operador-1");

    expect(flipped).toBe(true);
    expect(capture.updates).toHaveLength(1);
    expect(capture.updates[0]?.relation).toBe("matches");
    expect(capture.updates[0]?.values).toEqual({
      estado_revision: "confirmado",
      revisado_por: "operador-1",
    });
    expect(capture.updates[0]?.id).toBe(MATCH_ID);
    // GUARDA DE CARRERA: la UPDATE lleva la precondicion estado_revision='propuesto'.
    expect(capture.updateFilters[0]).toEqual({ estado_revision: "propuesto" });
  });

  it("descarta sin revisor (no incluye revisado_por)", async () => {
    const capture = emptyCapture();
    const repo = createMatchRepo(makeFakeClient(baseMatchRow, capture));

    await repo.setEstadoRevision(MATCH_ID, "descartado");

    expect(capture.updates[0]?.values).toEqual({ estado_revision: "descartado" });
  });

  it("devuelve false si la UPDATE no afecto filas (match ya revisado por otra llamada)", async () => {
    const capture = emptyCapture();
    // updateAffected=0 simula que la guarda estado_revision='propuesto' no matcheo.
    const repo = createMatchRepo(makeFakeClient(baseMatchRow, capture, { updateAffected: 0 }));

    const flipped = await repo.setEstadoRevision(MATCH_ID, "confirmado", "operador-1");

    expect(flipped).toBe(false);
  });
});

describe("matchRepo.listPendingWithContext", () => {
  it("lee el candidato de persons_public (sin contact_id) y la busqueda sin buscador", async () => {
    const capture = emptyCapture();
    const repo = createMatchRepo(makeFakeClient(baseMatchRow, capture));

    const result = await repo.listPendingWithContext();

    expect(result).toHaveLength(1);
    expect(capture.fromRelations).toContain("matches");
    // GUARDRAIL #2: candidato de la vista publica, NUNCA de la tabla base.
    expect(capture.fromRelations).toContain("persons_public");
    expect(capture.fromRelations).not.toContain("persons");
    const m = result[0];
    expect(m?.candidate?.nombre).toBe("Persona Sintetica");
    expect(m?.search.target_nombre).toBe("Persona Buscada");
    // GUARDRAIL #1: ni contact_id ni buscador en el contexto de revision.
    const json = JSON.stringify(result);
    expect(json).not.toContain("contact_id");
    expect(json).not.toContain("buscador_contact_id");
    expect(json).not.toContain(CONTACT_ID);
  });

  // FIX 3: la cola de revision humana es SOLO de personas. Un match de mascota
  // encontrada nace con person_id null (pet_id set, sin busqueda formal) y no debe
  // aparecer en la cola del operador de personas, donde se acumularia sin cerrarse.
  it("un match de mascota encontrada (person_id null) NO aparece en la cola de revision", async () => {
    const petMatchRow: MatchRow = {
      ...baseMatchRow,
      search_id: null,
      person_id: null,
      pet_id: "f0000000-0000-4000-8000-000000000001",
    };
    const repo = createMatchRepo(makeFakeClient(petMatchRow, emptyCapture()));

    const result = await repo.listPendingWithContext();

    expect(result).toHaveLength(0);
  });

  it("un match de persona (person_id no null) SI aparece en la cola de revision", async () => {
    const repo = createMatchRepo(makeFakeClient(baseMatchRow, emptyCapture()));

    const result = await repo.listPendingWithContext();

    expect(result).toHaveLength(1);
    expect(result[0]?.candidate?.nombre).toBe("Persona Sintetica");
  });

  // Gap 7: la conexion de PERSONA encontrada (rama "encontre a esta persona") crea un
  // match con person_id SET pero search_id null (sin busqueda formal), y su unica puerta
  // es el consentimiento bilateral — NO un operador. Como person_id NO es null, el filtro
  // FIX 3 no lo excluye; hace falta excluir tambien por search_id null. Sin esto, cada
  // conexion de persona encontrada se acumularia en la cola del operador sin poder cerrarse.
  it("una conexion de persona encontrada (person_id set, search_id null) NO aparece en la cola de revision", async () => {
    const finderConnectRow: MatchRow = {
      ...baseMatchRow,
      search_id: null,
      person_id: PERSON_ID,
      pet_id: null,
      metodo: "exacto",
    };
    const repo = createMatchRepo(makeFakeClient(finderConnectRow, emptyCapture()));

    const result = await repo.listPendingWithContext();

    expect(result).toHaveLength(0);
  });
});

describe("matchRepo.getConfirmContext", () => {
  it("resuelve buscador_contact_id (SENSIBLE, solo backend) y su canal preferente; adulto -> isMinor=false", async () => {
    const capture = emptyCapture();
    const repo = createMatchRepo(makeFakeClient(baseMatchRow, capture, { edad: 30 }));

    const ctx = await repo.getConfirmContext(MATCH_ID);

    expect(ctx).not.toBeNull();
    expect(ctx?.buscadorContactId).toBe(CONTACT_ID);
    expect(ctx?.channelId).toBe(CHANNEL_ID);
    expect(ctx?.searchId).toBe(SEARCH_ID);
    expect(ctx?.personId).toBe(PERSON_ID);
    expect(ctx?.isMinor).toBe(false);
  });

  it("GUARDRAIL #2: persona con edad<18 -> isMinor=true", async () => {
    const repo = createMatchRepo(makeFakeClient(baseMatchRow, emptyCapture(), { edad: 12 }));
    const ctx = await repo.getConfirmContext(MATCH_ID);
    expect(ctx?.isMinor).toBe(true);
  });

  it("GUARDRAIL #2: persona con refuerzo en `minors` (aunque edad>=18) -> isMinor=true", async () => {
    const repo = createMatchRepo(
      makeFakeClient(baseMatchRow, emptyCapture(), { edad: 40, minorRow: true }),
    );
    const ctx = await repo.getConfirmContext(MATCH_ID);
    expect(ctx?.isMinor).toBe(true);
  });

  it("GUARDRAIL #2 (FAIL-CLOSED): edad DESCONOCIDA (null) sin refuerzo -> isMinor=true", async () => {
    // Antitrata: una persona con edad null y sin fila en `minors` NO puede afirmar
    // adultez. La ENTREGA debe tratarla como MENOR (aviso redactado): nunca exponer
    // zona ni contenido ante la duda. Cierra el fail-open del helper de reencuentro
    // en la ruta de entrega (regla conservadora `esMenor` de core).
    const repo = createMatchRepo(
      makeFakeClient(baseMatchRow, emptyCapture(), { edad: null, minorRow: false }),
    );
    const ctx = await repo.getConfirmContext(MATCH_ID);
    expect(ctx?.isMinor).toBe(true);
  });

  it("devuelve null si el match no existe", async () => {
    const repo = createMatchRepo(makeFakeClient(null, emptyCapture()));
    const ctx = await repo.getConfirmContext(MATCH_ID);
    expect(ctx).toBeNull();
  });
});

describe("matchRepo.getConfirmedMatchIdsForPerson (issue #16 WU2)", () => {
  type QSpy = Array<{ method: string; arg0?: unknown; arg1?: unknown }>;

  function makeConfirmedClient(rows: { id: string }[], spy: QSpy): DbClient {
    const qb = {
      select: (cols: unknown) => {
        spy.push({ method: "select", arg0: cols });
        return qb;
      },
      eq: (col: unknown, val: unknown) => {
        spy.push({ method: "eq", arg0: col, arg1: val });
        return qb;
      },
      order: (col: unknown, opts: unknown) => {
        spy.push({ method: "order", arg0: col, arg1: opts });
        return qb;
      },
      returns: () => Promise.resolve({ data: rows, error: null }),
    };
    return { from: () => qb } as unknown as DbClient;
  }

  it("filtra por person_id y estado_revision='confirmado' y devuelve solo los ids", async () => {
    const spy: QSpy = [];
    const client = makeConfirmedClient([{ id: MATCH_ID }], spy);
    const repo = createMatchRepo(client);

    const ids = await repo.getConfirmedMatchIdsForPerson(PERSON_ID);

    expect(ids).toEqual([MATCH_ID]);

    const personEq = spy.find((c) => c.method === "eq" && c.arg0 === "person_id");
    expect(personEq?.arg1).toBe(PERSON_ID);

    // SOLO confirmados: nunca 'propuesto' ni 'descartado'.
    const estadoEq = spy.find((c) => c.method === "eq" && c.arg0 === "estado_revision");
    expect(estadoEq?.arg1).toBe("confirmado");
    expect(estadoEq?.arg1).not.toBe("propuesto");
  });

  it("devuelve [] cuando la persona no tiene matches confirmados", async () => {
    const spy: QSpy = [];
    const client = makeConfirmedClient([], spy);
    const repo = createMatchRepo(client);

    const ids = await repo.getConfirmedMatchIdsForPerson(PERSON_ID);

    expect(ids).toEqual([]);
  });
});

describe("matchRepo.getPersonIdsWithConfirmedMatches (issue #16 WU2)", () => {
  type QSpy = Array<{ method: string; arg0?: unknown; arg1?: unknown }>;
  const PERSON_ID_2 = "a0000000-0000-4000-8000-000000000002";

  function makePersonIdsClient(rows: { person_id: string }[], spy: QSpy): DbClient {
    const qb = {
      select: (cols: unknown) => {
        spy.push({ method: "select", arg0: cols });
        return qb;
      },
      eq: (col: unknown, val: unknown) => {
        spy.push({ method: "eq", arg0: col, arg1: val });
        return qb;
      },
      not: (col: unknown, op: unknown) => {
        spy.push({ method: "not", arg0: col, arg1: op });
        return qb;
      },
      order: (col: unknown, opts: unknown) => {
        spy.push({ method: "order", arg0: col, arg1: opts });
        return qb;
      },
      limit: (n: unknown) => {
        spy.push({ method: "limit", arg0: n });
        return qb;
      },
      returns: () => Promise.resolve({ data: rows, error: null }),
    };
    return { from: () => qb } as unknown as DbClient;
  }

  it("filtra confirmados + person_id not null y DEDUPLICA personas (varias búsquedas, misma persona)", async () => {
    const spy: QSpy = [];
    // La misma persona aparece dos veces (dos matches confirmados distintos).
    const client = makePersonIdsClient(
      [{ person_id: PERSON_ID }, { person_id: PERSON_ID }, { person_id: PERSON_ID_2 }],
      spy,
    );
    const repo = createMatchRepo(client);

    const ids = await repo.getPersonIdsWithConfirmedMatches(200);

    // Dedup preservando orden.
    expect(ids).toEqual([PERSON_ID, PERSON_ID_2]);

    const estadoEq = spy.find((c) => c.method === "eq" && c.arg0 === "estado_revision");
    expect(estadoEq?.arg1).toBe("confirmado");
    const notNull = spy.find((c) => c.method === "not" && c.arg0 === "person_id");
    expect(notNull?.arg1).toBe("is");
  });

  it("devuelve [] cuando no hay matches confirmados", async () => {
    const spy: QSpy = [];
    const client = makePersonIdsClient([], spy);
    const repo = createMatchRepo(client);

    const ids = await repo.getPersonIdsWithConfirmedMatches();

    expect(ids).toEqual([]);
  });
});
