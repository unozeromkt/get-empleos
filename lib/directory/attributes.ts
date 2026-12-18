import type { SupabaseClient } from "@supabase/supabase-js";

import { aiConfig } from "@/lib/ai/config";
import { AIExtractionError } from "@/lib/ai/provider";
import { getDirectoryAttributesProvider } from "@/lib/ai/providers";
import { normalizeDirectoryAttributes } from "@/lib/ai/schemas/directory-attributes";
import { hasUsableText, sanitizeDocumentText, wrapDocument } from "@/lib/ai/sanitize";

/**
 * Extrae los datos declarados (edad, género, nivel educativo) de las hojas de
 * vida SIN cuenta, para los filtros de /admin/candidates. Quien tiene cuenta
 * los declara en su perfil.
 *
 * Lo llama el worker en cada invocación, unos pocos CV a la vez; el backfill de
 * la base existente sale solo. Requiere un cliente con service_role.
 */

/** Los datos personales suelen ir al principio; la formación, en cualquier parte. */
const MAX_CHARS = 20_000;

interface PendingRow {
  document_id: string;
  extracted_text: string;
  attempts: number;
}

export interface AttributesSweepSummary {
  processed: number;
  failed: number;
}

export async function extractPendingDirectoryAttributes(
  supabase: SupabaseClient,
  limit = 4
): Promise<AttributesSweepSummary> {
  const summary: AttributesSweepSummary = { processed: 0, failed: 0 };
  if (!aiConfig.enabled || !aiConfig.features.resumeParsing) return summary;

  const { data, error } = await supabase.rpc("pending_document_attributes", { p_limit: limit });
  if (error) {
    console.error("[ai-worker] No se pudieron leer los atributos pendientes:", error.message);
    return summary;
  }

  const pending = (data ?? []) as PendingRow[];

  // En paralelo: cada llamada es corta y el worker tiene tiempo limitado
  const results = await Promise.all(pending.map((row) => extractOne(supabase, row)));
  for (const ok of results) {
    if (ok) summary.processed++;
    else summary.failed++;
  }

  return summary;
}

async function extractOne(supabase: SupabaseClient, row: PendingRow): Promise<boolean> {
  const attempts = row.attempts + 1;

  if (!hasUsableText(row.extracted_text)) {
    // Sin texto no hay nada que leer: se marca como fallo no reintentable
    await save(supabase, row.document_id, { attempts: 3, error_code: "INSUFFICIENT_TEXT" });
    return false;
  }

  try {
    const sanitized = sanitizeDocumentText(row.extracted_text, MAX_CHARS);
    const { data, metadata } = await getDirectoryAttributesProvider().extractDirectoryAttributes(
      wrapDocument(sanitized.text)
    );
    const attrs = normalizeDirectoryAttributes(data);

    await save(supabase, row.document_id, {
      declared_birth_date: attrs.birthDate,
      declared_age: attrs.age,
      declared_gender: attrs.gender,
      education_level: attrs.educationLevel,
      attempts,
      error_code: null,
      model_name: metadata.model,
      prompt_version: metadata.promptVersion,
      cost_usd: metadata.costUsd,
    });
    return true;
  } catch (err) {
    const code = err instanceof AIExtractionError ? err.code : "PROVIDER_ERROR";
    const retryable = err instanceof AIExtractionError ? err.retryable : true;
    // No se registra el error original: puede contener texto del CV
    await save(supabase, row.document_id, {
      attempts: retryable ? attempts : 3,
      error_code: code,
    });
    return false;
  }
}

async function save(
  supabase: SupabaseClient,
  documentId: string,
  values: Record<string, unknown>
): Promise<void> {
  const { error } = await supabase
    .from("candidate_document_attributes")
    .upsert(
      { document_id: documentId, ...values, extracted_at: new Date().toISOString() },
      { onConflict: "document_id" }
    );

  if (error) console.error("[ai-worker] No se pudieron guardar los atributos:", error.message);
}
