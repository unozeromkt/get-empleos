import type { SupabaseClient } from "@supabase/supabase-js";

import { aiConfig, TALENT_SEARCH_LIMITS } from "@/lib/ai/config";
import { getEmbeddingProvider } from "@/lib/ai/providers";
import type { TalentQuery } from "@/lib/ai/schemas/talent-query";
import { sha256 } from "@/lib/documents/hash";

/**
 * Capa semántica de la búsqueda de talento.
 *
 * Cada hoja de vida indexada tiene un texto derivado de su perfil canónico
 * (`candidate_embedding_text` en SQL) y un vector de ese texto. La consulta del
 * reclutador se convierte en un texto con el mismo formato y se vectoriza igual,
 * así "bodeguero" queda cerca de "auxiliar de almacén" aunque no compartan
 * palabras.
 *
 * Todo aquí es best-effort: si falla, la búsqueda sigue con la señal léxica.
 */

/** El SQL compara solo vectores del mismo modelo. */
export function embeddingModel(): string {
  return aiConfig.embeddingModel;
}

/** Formato de entrada de pgvector. */
export function toPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/**
 * Texto de la consulta con las mismas etiquetas que el texto del perfil.
 * Solo lo que describe el oficio: ciudad y años son filtros, no significado.
 */
export function buildQueryEmbeddingText(query: TalentQuery): string {
  const join = (values: Array<string | null | undefined>) =>
    Array.from(new Set(values.map((v) => v?.trim()).filter((v): v is string => !!v))).join(", ");

  const roles = join([query.interpreted_role, ...query.experience.relevant_roles]);
  const skills = join(query.skills.map((s) => s.canonical_name || s.raw_name));
  const industries = join(query.experience.industries);
  const education = join(query.education.flatMap((e) => [e.level, e.field]));
  const certifications = join(query.certifications.map((c) => c.name));
  const languages = join(query.languages.map((l) => l.language));

  return [
    roles && `Cargos: ${roles}`,
    skills && `Habilidades: ${skills}`,
    industries && `Sectores: ${industries}`,
    education && `Estudios: ${education}`,
    certifications && `Certificaciones: ${certifications}`,
    languages && `Idiomas: ${languages}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Vector de la consulta, con caché por texto. Devuelve null si la IA está
 * apagada o el proveedor falla: el recall sigue siendo solo léxico.
 */
export async function getQueryEmbedding(
  supabase: SupabaseClient,
  query: TalentQuery
): Promise<string | null> {
  if (!aiConfig.enabled) return null;

  const text = buildQueryEmbeddingText(query);
  if (!text) return null;

  const model = embeddingModel();
  const textHash = sha256(text);

  try {
    const { data: cached } = await supabase
      .from("search_query_embeddings")
      .select("embedding")
      .eq("text_hash", textHash)
      .eq("model", model)
      .maybeSingle();

    if (cached?.embedding) return cached.embedding as string;

    const { vectors } = await getEmbeddingProvider().embedTexts([text]);
    const vector = toPgVector(vectors[0]);

    await supabase
      .from("search_query_embeddings")
      .upsert({ text_hash: textHash, model, embedding: vector }, { onConflict: "text_hash,model" });

    return vector;
  } catch {
    // No se registra el texto: puede contener lo que el reclutador escribió
    console.warn("[talent-search] No se pudo vectorizar la consulta; recall solo léxico.");
    return null;
  }
}

export interface EmbeddingSweepSummary {
  embedded: number;
  failed: boolean;
  costUsd: number | null;
}

interface PendingEmbedding {
  profile_version_id: string;
  embedding_text: string;
  embedding_text_hash: string;
}

/**
 * Vectoriza un lote de hojas de vida cuyo perfil cambió (o que nunca se
 * vectorizaron). Lo llama el worker de la cola en cada invocación; el backfill
 * de la base existente sale solo, lote a lote.
 *
 * Requiere un cliente con service_role.
 */
export async function embedPendingProfiles(
  supabase: SupabaseClient,
  limit: number = TALENT_SEARCH_LIMITS.embeddingBatchSize
): Promise<EmbeddingSweepSummary> {
  const summary: EmbeddingSweepSummary = { embedded: 0, failed: false, costUsd: null };
  if (!aiConfig.enabled || !aiConfig.features.talentSearch) return summary;

  const model = embeddingModel();
  const { data, error } = await supabase.rpc("pending_candidate_embeddings", {
    p_model: model,
    p_limit: limit,
  });

  if (error) {
    console.error("[ai-worker] No se pudieron leer los embeddings pendientes:", error.message);
    return { ...summary, failed: true };
  }

  const pending = (data ?? []) as PendingEmbedding[];
  if (pending.length === 0) return summary;

  try {
    const result = await getEmbeddingProvider().embedTexts(pending.map((p) => p.embedding_text));
    summary.costUsd = result.costUsd;

    const now = new Date().toISOString();
    for (let i = 0; i < pending.length; i++) {
      const row = pending[i];
      // El filtro por hash evita guardar un vector viejo si el perfil cambió
      // mientras se calculaba: esa fila sigue pendiente y sale en el próximo lote
      const { error: updateError } = await supabase
        .from("candidate_search_index")
        .update({
          embedding: toPgVector(result.vectors[i]),
          embedding_model: result.model,
          embedded_hash: row.embedding_text_hash,
          embedded_at: now,
        })
        .eq("profile_version_id", row.profile_version_id)
        .eq("embedding_text_hash", row.embedding_text_hash);

      if (!updateError) summary.embedded++;
    }
  } catch {
    console.warn("[ai-worker] Falló el lote de embeddings; se reintenta en la próxima invocación.");
    summary.failed = true;
  }

  return summary;
}
