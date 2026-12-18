import { PROFESSIONAL_LEVELS } from "@/lib/ai/schemas/directory-attributes";

/**
 * Filtros rápidos de /admin/candidates.
 *
 * Organizan el listado; no puntúan ni ordenan por idoneidad. Edad y género son
 * siempre datos DECLARADOS (por la persona en su perfil o en su CV) y nunca
 * llegan al motor de puntaje ni al buscador con IA (spec §29).
 */

export const NOT_DECLARED = "sin_dato";

export const GENDER_OPTIONS = [
  { value: "femenino", label: "Femenino" },
  { value: "masculino", label: "Masculino" },
  { value: "otro", label: "Otro" },
  { value: NOT_DECLARED, label: "No declarado" },
] as const;

export const AGE_OPTIONS = [
  { value: "18-24", label: "18 a 24", min: 18, max: 24 },
  { value: "25-34", label: "25 a 34", min: 25, max: 34 },
  { value: "35-44", label: "35 a 44", min: 35, max: 44 },
  { value: "45-54", label: "45 a 54", min: 45, max: 54 },
  { value: "55+", label: "55 o más", min: 55, max: null },
  { value: NOT_DECLARED, label: "No declarada", min: null, max: null },
] as const;

export const LEVEL_OPTIONS = [
  { value: "profesional", label: "Profesional" },
  { value: "no_profesional", label: "No profesional" },
  { value: NOT_DECLARED, label: "Sin dato" },
] as const;

export interface DirectoryFilters {
  city: string;
  gender: string;
  age: string;
  level: string;
}

/** Solo valores conocidos: lo demás en la URL se ignora. */
export function parseDirectoryFilters(params: Record<string, string | undefined>): DirectoryFilters {
  const pick = (value: string | undefined, allowed: readonly { value: string }[]) =>
    value && allowed.some((o) => o.value === value) ? value : "";

  return {
    city: (params.city ?? "").trim().slice(0, 80),
    gender: pick(params.gender, GENDER_OPTIONS),
    age: pick(params.age, AGE_OPTIONS),
    level: pick(params.level, LEVEL_OPTIONS),
  };
}

/** Subconjunto del query builder de PostgREST que usan los filtros. */
interface Filterable<T> {
  eq(column: string, value: string): T;
  is(column: string, value: null): T;
  gte(column: string, value: number): T;
  lte(column: string, value: number): T;
  in(column: string, values: readonly string[]): T;
  not(column: string, operator: string, value: string): T;
}

export function applyDirectoryFilters<T extends Filterable<T>>(query: T, filters: DirectoryFilters): T {
  let q = query;

  if (filters.city) q = q.eq("city_key", filters.city);

  if (filters.gender === NOT_DECLARED) q = q.is("gender", null);
  else if (filters.gender) q = q.eq("gender", filters.gender);

  const age = AGE_OPTIONS.find((o) => o.value === filters.age);
  if (age?.value === NOT_DECLARED) q = q.is("age", null);
  else if (age) {
    if (age.min !== null) q = q.gte("age", age.min);
    if (age.max !== null) q = q.lte("age", age.max);
  }

  if (filters.level === "profesional") q = q.in("education_level", PROFESSIONAL_LEVELS);
  else if (filters.level === "no_profesional") {
    q = q.not("education_level", "is", "null").not(
      "education_level",
      "in",
      `(${PROFESSIONAL_LEVELS.join(",")})`
    );
  } else if (filters.level === NOT_DECLARED) q = q.is("education_level", null);

  return q;
}

export function hasActiveFilters(filters: DirectoryFilters): boolean {
  return Boolean(filters.city || filters.gender || filters.age || filters.level);
}

export function isProfessional(level: string | null): boolean | null {
  if (!level) return null;
  return (PROFESSIONAL_LEVELS as readonly string[]).includes(level);
}
