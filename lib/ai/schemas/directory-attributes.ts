import { z } from "zod";

/**
 * Datos DECLARADOS en una hoja de vida para organizar el listado de
 * /admin/candidates (filtros de género, edad y nivel).
 *
 * Vive fuera del perfil canónico a propósito: el perfil alimenta el motor de
 * puntaje y el buscador con IA, donde edad y género están prohibidos (spec §29).
 * Esto se guarda en `candidate_document_attributes` y no llega a ninguno de los dos.
 *
 * Mismas restricciones de Structured Outputs: todo obligatorio con `.nullable()`.
 */

export const educationLevelEnum = z.enum([
  "bachiller",
  "tecnico",
  "tecnologo",
  "profesional",
  "especialista",
  "maestria",
  "doctorado",
]);

export type EducationLevel = z.infer<typeof educationLevelEnum>;

export const directoryAttributesSchema = z.object({
  birth_date: z
    .string()
    .nullable()
    .describe("Fecha de nacimiento en formato AAAA-MM-DD, solo si el CV la declara. null si no."),
  declared_age: z
    .number()
    .nullable()
    .describe("Edad en años, solo si el CV la declara como número y no trae fecha de nacimiento."),
  gender: z
    .enum(["masculino", "femenino", "otro"])
    .nullable()
    .describe("Solo si el CV lo declara en un campo explícito como 'Sexo' o 'Género'. null si no."),
  education_level: educationLevelEnum
    .nullable()
    .describe("Máximo nivel educativo TERMINADO según el CV. null si no se puede determinar."),
});

export type DirectoryAttributes = z.infer<typeof directoryAttributesSchema>;

/** Profesional = título universitario terminado o posgrado. */
export const PROFESSIONAL_LEVELS: readonly EducationLevel[] = [
  "profesional",
  "especialista",
  "maestria",
  "doctorado",
];

/**
 * Normaliza lo que devuelve el modelo antes de guardarlo: una fecha inválida o
 * una edad fuera de rango se descartan en vez de guardarse a medias.
 */
export function normalizeDirectoryAttributes(
  raw: DirectoryAttributes,
  today: Date = new Date()
): { birthDate: string | null; age: number | null; gender: DirectoryAttributes["gender"]; educationLevel: EducationLevel | null } {
  let birthDate: string | null = null;
  const match = raw.birth_date?.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const [, y, m, d] = match.map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    const valid = date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
    const ageYears = today.getUTCFullYear() - y;
    if (valid && ageYears >= 14 && ageYears <= 99) birthDate = match[0];
  }

  const age =
    birthDate === null &&
    raw.declared_age !== null &&
    Number.isInteger(raw.declared_age) &&
    raw.declared_age >= 14 &&
    raw.declared_age <= 99
      ? raw.declared_age
      : null;

  return { birthDate, age, gender: raw.gender, educationLevel: raw.education_level };
}
