import { describe, expect, it } from "vitest";

import { EMPTY_TALENT_QUERY, type TalentQuery } from "@/lib/ai/schemas/talent-query";
import { buildQueryEmbeddingText, toPgVector } from "@/lib/search/semantic";

function query(overrides: Partial<TalentQuery>): TalentQuery {
  return { ...EMPTY_TALENT_QUERY, ...overrides };
}

describe("buildQueryEmbeddingText", () => {
  it("usa las mismas etiquetas que el texto del perfil", () => {
    const text = buildQueryEmbeddingText(
      query({
        interpreted_role: "Bodeguero",
        skills: [
          { raw_name: "montacargas", canonical_name: "Operación de montacargas", category: "tool", importance: "required" },
        ],
        experience: { minimum_years: 2, relevant_roles: ["Auxiliar de bodega"], industries: ["Logística"] },
      })
    );

    expect(text).toBe(
      "Cargos: Bodeguero, Auxiliar de bodega\nHabilidades: Operación de montacargas\nSectores: Logística"
    );
  });

  it("deja fuera ciudad y años: son filtros, no significado", () => {
    const text = buildQueryEmbeddingText(
      query({
        interpreted_role: "Vendedor",
        location: { city: "Medellín", work_mode: "onsite" },
        experience: { minimum_years: 3, relevant_roles: [], industries: [] },
      })
    );

    expect(text).toBe("Cargos: Vendedor");
    expect(text).not.toContain("Medellín");
    expect(text).not.toContain("3");
  });

  it("no repite valores ni deja etiquetas vacías", () => {
    const text = buildQueryEmbeddingText(
      query({
        interpreted_role: "Cajero",
        experience: { minimum_years: null, relevant_roles: ["Cajero", "  "], industries: [] },
        education: [{ level: null, field: null, importance: "required" }],
      })
    );

    expect(text).toBe("Cargos: Cajero");
  });

  it("devuelve vacío si la consulta no describe ningún oficio", () => {
    expect(buildQueryEmbeddingText(EMPTY_TALENT_QUERY)).toBe("");
  });
});

describe("toPgVector", () => {
  it("serializa en el formato de entrada de pgvector", () => {
    expect(toPgVector([0.1, -0.25, 3])).toBe("[0.1,-0.25,3]");
  });
});
