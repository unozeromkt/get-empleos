import { describe, expect, it } from "vitest";

import { normalizeDirectoryAttributes } from "@/lib/ai/schemas/directory-attributes";
import { applyDirectoryFilters, parseDirectoryFilters } from "@/lib/directory/filters";

/** Registra las llamadas del query builder en lugar de consultar. */
function recorder() {
  const calls: string[] = [];
  const q = {
    calls,
    eq: (c: string, v: string) => (calls.push(`eq ${c} ${v}`), q),
    is: (c: string, v: null) => (calls.push(`is ${c} ${v}`), q),
    gte: (c: string, v: number) => (calls.push(`gte ${c} ${v}`), q),
    lte: (c: string, v: number) => (calls.push(`lte ${c} ${v}`), q),
    in: (c: string, v: readonly string[]) => (calls.push(`in ${c} ${v.join("|")}`), q),
    not: (c: string, o: string, v: string) => (calls.push(`not ${c} ${o} ${v}`), q),
  };
  return q;
}

describe("parseDirectoryFilters", () => {
  it("ignora valores desconocidos en la URL", () => {
    expect(parseDirectoryFilters({ gender: "x", age: "99-100", level: "foo", city: " medellin " })).toEqual({
      city: "medellin",
      gender: "",
      age: "",
      level: "",
    });
  });
});

describe("applyDirectoryFilters", () => {
  it("traduce rango de edad a límites inclusivos", () => {
    const q = applyDirectoryFilters(recorder(), parseDirectoryFilters({ age: "25-34" }));
    expect(q.calls).toEqual(["gte age 25", "lte age 34"]);
  });

  it("55 o más no tiene límite superior", () => {
    const q = applyDirectoryFilters(recorder(), parseDirectoryFilters({ age: "55+" }));
    expect(q.calls).toEqual(["gte age 55"]);
  });

  it("'no declarado' filtra por ausencia de dato, nunca lo adivina", () => {
    const q = applyDirectoryFilters(recorder(), parseDirectoryFilters({ gender: "sin_dato", age: "sin_dato" }));
    expect(q.calls).toEqual(["is gender null", "is age null"]);
  });

  it("profesional = pregrado o posgrado terminado", () => {
    const q = applyDirectoryFilters(recorder(), parseDirectoryFilters({ level: "profesional" }));
    expect(q.calls).toEqual(["in education_level profesional|especialista|maestria|doctorado"]);
  });

  it("no profesional excluye a quien no tiene dato", () => {
    const q = applyDirectoryFilters(recorder(), parseDirectoryFilters({ level: "no_profesional" }));
    expect(q.calls).toEqual([
      "not education_level is null",
      "not education_level in (profesional,especialista,maestria,doctorado)",
    ]);
  });

  it("ciudad filtra por la clave normalizada", () => {
    const q = applyDirectoryFilters(recorder(), parseDirectoryFilters({ city: "medellin" }));
    expect(q.calls).toEqual(["eq city_key medellin"]);
  });
});

describe("normalizeDirectoryAttributes", () => {
  const today = new Date(Date.UTC(2026, 11, 18));
  const base = { birth_date: null, declared_age: null, gender: null, education_level: null } as const;

  it("acepta una fecha de nacimiento válida y descarta la edad declarada", () => {
    const r = normalizeDirectoryAttributes({ ...base, birth_date: "1990-04-12", declared_age: 30 }, today);
    expect(r.birthDate).toBe("1990-04-12");
    expect(r.age).toBeNull();
  });

  it("descarta fechas imposibles o fuera de rango", () => {
    expect(normalizeDirectoryAttributes({ ...base, birth_date: "1990-02-30" }, today).birthDate).toBeNull();
    expect(normalizeDirectoryAttributes({ ...base, birth_date: "2020-01-01" }, today).birthDate).toBeNull();
    expect(normalizeDirectoryAttributes({ ...base, birth_date: "1990" }, today).birthDate).toBeNull();
  });

  it("usa la edad declarada solo si es un entero razonable", () => {
    expect(normalizeDirectoryAttributes({ ...base, declared_age: 34 }, today).age).toBe(34);
    expect(normalizeDirectoryAttributes({ ...base, declared_age: 34.5 }, today).age).toBeNull();
    expect(normalizeDirectoryAttributes({ ...base, declared_age: 8 }, today).age).toBeNull();
  });
});
