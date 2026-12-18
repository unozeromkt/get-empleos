import { z } from "zod";

/** Versión del texto de autorización que acepta la persona. */
export const PUBLIC_CV_CONSENT_VERSION = "habeas-data-v1";

export const publicCvEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "Escribe tu email.")
  .max(200, "El email es demasiado largo.")
  .email("Escribe un email válido.");

/** Vercel rechaza peticiones de más de 4.5 MB; se deja margen para el formulario. */
export const PUBLIC_CV_MAX_BYTES = 4 * 1024 * 1024;
