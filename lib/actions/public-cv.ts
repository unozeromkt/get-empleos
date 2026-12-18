"use server";

import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";

import { extensionForMime, isAllowedMimeType } from "@/lib/ai/config";
import { sha256 } from "@/lib/documents/hash";
import { enqueueRun } from "@/lib/queue/enqueue";
import { verifyTurnstileToken } from "@/lib/security/turnstile";
import { createAdminClient } from "@/lib/supabase/admin";
import { PUBLIC_CV_CONSENT_VERSION, PUBLIC_CV_MAX_BYTES, publicCvEmailSchema } from "@/lib/validations/public-cv";

/** Envíos permitidos por IP en la ventana de tiempo. */
const MAX_SUBMISSIONS_PER_IP = 5;
const WINDOW_MS = 60 * 60 * 1000;

export type PublicCvResult = { success: true } | { error: string };

function clientIp(): string | null {
  const h = headers();
  const forwarded = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || h.get("x-real-ip") || null;
}

/**
 * Recibe la hoja de vida de una persona sin cuenta desde el enlace público de
 * una oferta creada con IA.
 *
 * Todo se hace con service_role desde el servidor: el público no tiene permisos
 * de escritura en la base. Antes de tocar el almacenamiento se valida el
 * captcha, el límite por IP, la oferta y el archivo.
 */
export async function submitPublicCVAction(formData: FormData): Promise<PublicCvResult> {
  const slug = String(formData.get("slug") ?? "");
  const parsedEmail = publicCvEmailSchema.safeParse(String(formData.get("email") ?? ""));
  const consent = formData.get("consent") === "on";
  const token = String(formData.get("cf-turnstile-response") ?? "");
  const file = formData.get("cv");

  if (!slug) return { error: "Oferta no válida." };
  if (!parsedEmail.success) return { error: parsedEmail.error.issues[0]?.message ?? "Email no válido." };
  if (!consent) return { error: "Debes autorizar el tratamiento de tus datos para continuar." };
  if (!(file instanceof File) || file.size === 0) return { error: "Selecciona tu hoja de vida." };
  if (!isAllowedMimeType(file.type)) return { error: "La hoja de vida debe ser PDF o Word (.docx)." };
  if (file.size > PUBLIC_CV_MAX_BYTES) return { error: "El archivo supera los 4 MB." };

  const email = parsedEmail.data;
  const ip = clientIp();

  if (!(await verifyTurnstileToken(token, ip))) {
    return { error: "No pudimos verificar que no eres un robot. Recarga la página e inténtalo de nuevo." };
  }

  const admin = createAdminClient();

  // Solo ofertas activas creadas con IA (con perfil estructurado) aceptan CVs sin cuenta.
  const { data: job } = await admin
    .from("jobs")
    .select("id, current_profile_version_id")
    .eq("slug", slug)
    .eq("status", "active")
    .maybeSingle();
  if (!job?.current_profile_version_id) {
    return { error: "Esta oferta no recibe hojas de vida por este medio." };
  }

  // Límite por IP. Solo se guarda el hash de la IP.
  const ipHash = sha256(Buffer.from(`public-cv:${ip ?? "unknown"}`));
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const { count } = await admin
    .from("public_cv_submission_attempts")
    .select("id", { count: "exact", head: true })
    .eq("ip_hash", ipHash)
    .gte("created_at", since);
  if ((count ?? 0) >= MAX_SUBMISSIONS_PER_IP) {
    return { error: "Recibimos demasiados envíos desde tu conexión. Inténtalo de nuevo en una hora." };
  }
  await admin.from("public_cv_submission_attempts").insert({ ip_hash: ipHash, job_id: job.id });

  const duplicateMessage =
    "Ya recibimos una hoja de vida con este email para esta oferta. No es necesario enviarla de nuevo.";
  const { data: existing } = await admin
    .from("job_candidates")
    .select("id")
    .eq("job_id", job.id)
    .eq("source", "public_link")
    .ilike("email", email.replace(/[\\%_]/g, "\\$&"))
    .maybeSingle();
  if (existing) return { error: duplicateMessage };

  const buffer = Buffer.from(await file.arrayBuffer());
  const hash = sha256(buffer);
  const storagePath = `public-uploads/${randomUUID()}.${extensionForMime(file.type)}`;

  const { error: uploadError } = await admin.storage
    .from("cvs")
    .upload(storagePath, buffer, { contentType: file.type, upsert: false });
  if (uploadError) {
    // Storage explains the cause (MIME type, size, bucket); keep it in the runtime logs.
    console.error("public CV upload failed", { message: uploadError.message, type: file.type, size: file.size });
    return { error: "No se pudo subir el archivo. Inténtalo de nuevo." };
  }

  const { data: doc, error: docError } = await admin
    .from("candidate_documents")
    .insert({
      candidate_id: null,
      uploaded_by: null,
      storage_path: storagePath,
      original_filename: file.name.slice(0, 255),
      mime_type: file.type,
      size_bytes: file.size,
      sha256: hash,
      version: 1,
      is_current: true,
      status: "uploaded",
    })
    .select("id")
    .single();

  if (docError || !doc) {
    await admin.storage.from("cvs").remove([storagePath]);
    return { error: "No se pudo registrar tu hoja de vida. Inténtalo de nuevo." };
  }

  const { error: jcError } = await admin.from("job_candidates").insert({
    job_id: job.id,
    source: "public_link",
    application_id: null,
    candidate_id: null,
    display_name: email,
    email,
    document_id: doc.id,
    status: "pending",
    created_by: null,
    data_consent_at: new Date().toISOString(),
    data_consent_version: PUBLIC_CV_CONSENT_VERSION,
  });

  if (jcError) {
    await admin.from("candidate_documents").delete().eq("id", doc.id);
    await admin.storage.from("cvs").remove([storagePath]);
    // 23505: la restricción de un CV por email y oferta ganó una carrera.
    return { error: jcError.code === "23505" ? duplicateMessage : "No se pudo completar el envío." };
  }

  await enqueueRun(admin, {
    runType: "extract_document_text",
    entityType: "candidate_document",
    entityId: doc.id as string,
    inputHash: hash,
  });

  revalidatePath(`/admin/jobs/${job.id}/candidatos`);
  return { success: true };
}
