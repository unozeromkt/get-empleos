import type { SupabaseClient } from "@supabase/supabase-js";

import { aiConfig } from "@/lib/ai/config";
import { MATCH_ADJUDICATION_PROMPT_VERSION } from "@/lib/ai/prompts/match-adjudication";
import { getSemanticMatchProvider } from "@/lib/ai/providers";
import { parseCandidateProfile } from "@/lib/ai/schemas/candidate-profile";
import { jobProfileSchema } from "@/lib/ai/schemas/job-profile";
import { sha256 } from "@/lib/documents/hash";
import { toCandidateEvidence, toJobRequirements } from "@/lib/matching/adapters";
import { DEFAULT_SCORING_CONFIG } from "@/lib/matching/config";
import { calculateMatch } from "@/lib/matching/engine";
import {
  buildReviewBatches,
  mergeReviews,
  pendingSkillRequirements,
  prepareResumeText,
  unknownSkill,
  validateReviewBatch,
} from "@/lib/matching/semantic-adjudication";
import { SCORING_VERSION, type ScoringConfiguration } from "@/lib/matching/types";
import type { AIRun, MatchReviewProgress } from "@/lib/queue/enqueue";
import type { HandlerResult } from "@/lib/queue/dispatch";

/**
 * Calcula el match de un candidato contra una oferta.
 *
 * Revisa todas las habilidades pendientes contra el documento de la versión
 * evaluada. El motor aplica los pesos después de validar las citas.
 */
export async function handleCalculateMatch(supabase: SupabaseClient, run: AIRun): Promise<HandlerResult> {
  const { data: jc } = await supabase
    .from("job_candidates")
    .select("id, job_id, profile_version_id")
    .eq("id", run.entity_id)
    .maybeSingle();

  if (!jc) {
    return {
      ok: false,
      code: "JOB_CANDIDATE_NOT_FOUND",
      message: "El candidato ya no existe.",
      retryable: false,
    };
  }

  // ── Perfil canónico de la oferta ──
  const { data: job } = await supabase
    .from("jobs")
    .select("id, current_profile_version_id, company_id")
    .eq("id", jc.job_id)
    .maybeSingle();

  if (!job?.current_profile_version_id) {
    // Una oferta creada a mano no tiene perfil estructurado. No es un error:
    // simplemente no hay criterios contra los que evaluar.
    return {
      ok: false,
      code: "JOB_HAS_NO_PROFILE",
      message: "La oferta no tiene perfil estructurado. Créala con IA para poder evaluar candidatos.",
      retryable: false,
    };
  }

  const { data: jobVersion } = await supabase
    .from("job_profile_versions")
    .select("id, profile, prompt_version, model_name")
    .eq("id", job.current_profile_version_id)
    .maybeSingle();

  // ── Perfil canónico del candidato ──
  if (!jc.profile_version_id) {
    return {
      ok: false,
      code: "CANDIDATE_HAS_NO_PROFILE",
      message: "El candidato no tiene hoja de vida procesada.",
      retryable: false,
    };
  }

  const { data: candidateVersion } = await supabase
    .from("candidate_profile_versions")
    .select("id, source_document_id, ai_profile, confirmed_profile")
    .eq("id", jc.profile_version_id)
    .maybeSingle();

  if (!jobVersion || !candidateVersion) {
    return { ok: false, code: "PROFILE_VERSION_MISSING", message: "Falta un perfil.", retryable: false };
  }

  // El perfil confirmado por la persona manda sobre la inferencia (spec §33)
  const rawCandidateProfile = candidateVersion.confirmed_profile ?? candidateVersion.ai_profile;

  const parsedJob = jobProfileSchema.safeParse(jobVersion.profile);
  const parsedCandidate = parseCandidateProfile(rawCandidateProfile);

  if (!parsedJob.success || !parsedCandidate.success) {
    return {
      ok: false,
      code: "PROFILE_VALIDATION_FAILED",
      message: "Alguno de los perfiles no valida contra su schema.",
      retryable: false,
    };
  }

  // ── Configuración de scoring: por oferta > por empresa > global ──
  const config = await resolveScoringConfig(supabase, jc.job_id as string, job.company_id as string | null);

  // ── Primera pasada determinística ──
  const requirements = toJobRequirements(parsedJob.data);
  const evidence = toCandidateEvidence(parsedCandidate.data);
  let result = calculateMatch(requirements, evidence, config);

  const semanticEnabled =
    aiConfig.enabled && aiConfig.features.matching && aiConfig.features.semanticAdjudication;

  const pending = pendingSkillRequirements(result);
  let original = "";
  if (semanticEnabled && pending.length && candidateVersion.source_document_id) {
    const { data: document, error } = await supabase
      .from("candidate_documents")
      .select("extracted_text")
      .eq("id", candidateVersion.source_document_id)
      .maybeSingle();
    if (error)
      return {
        ok: false,
        code: "CV_READ_FAILED",
        message: "No se pudo leer el CV original.",
        retryable: true,
      };
    original = document?.extracted_text ?? "";
  }
  const profile = parsedCandidate.data;
  const text = prepareResumeText(original, [
    profile.contact.full_name,
    profile.contact.email,
    profile.contact.phone,
    profile.contact.linkedin_url,
    ...profile.education.map((item) => item.institution),
  ]);
  const baseInputHash = sha256(
    JSON.stringify({
      job: jobVersion.id,
      candidate: candidateVersion.id,
      profile: sha256(JSON.stringify(profile)),
      config,
      engine: SCORING_VERSION,
      review: MATCH_ADJUDICATION_PROMPT_VERSION,
      semantic: semanticEnabled,
      model: aiConfig.extractionModel,
      cv: sha256(text),
      chunkSize: aiConfig.maxDocumentChars,
    })
  );
  const { data: existing } = await supabase
    .from("match_results")
    .select("input_hash")
    .eq("job_candidate_id", jc.id)
    .eq("is_current", true)
    .maybeSingle();
  if (existing?.input_hash === baseInputHash) return { ok: true };

  const batches = semanticEnabled
    ? buildReviewBatches(pending, text, aiConfig.maxDocumentChars, evidence, result)
    : [];
  const prior = run.match_review_progress;
  const progress: MatchReviewProgress =
    prior?.inputHash === baseInputHash
      ? prior
      : {
          inputHash: baseInputHash,
          nextBatch: 0,
          decisions: [],
          incomplete: false,
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0,
        };
  const batch = batches[progress.nextBatch];
  if (batch) {
    try {
      const adjudicated = await getSemanticMatchProvider().adjudicateMatch(batch);
      progress.tokensIn += adjudicated.metadata.tokensIn ?? 0;
      progress.tokensOut += adjudicated.metadata.tokensOut ?? 0;
      progress.costUsd += adjudicated.metadata.costUsd ?? 0;
      const valid = validateReviewBatch(batch, adjudicated.data, original);
      progress.decisions = mergeReviews(progress.decisions, valid);
    } catch {
      if (run.attempts < run.max_attempts) {
        return {
          ok: false,
          code: "REVIEW_BATCH_FAILED",
          message: "No se completó el lote de revisión del CV.",
          retryable: true,
        };
      }
      progress.incomplete = true;
    }
    progress.nextBatch++;
    if (progress.nextBatch < batches.length) {
      // Un lote nuevo recibe su propio presupuesto de reintentos.
      const { error } = await supabase
        .from("ai_processing_runs")
        .update({
          status: "queued",
          scheduled_at: new Date().toISOString(),
          next_retry_at: null,
          attempts: 0,
          started_at: null,
          match_review_progress: progress,
          tokens_in: progress.tokensIn,
          tokens_out: progress.tokensOut,
          cost_usd: progress.costUsd,
        })
        .eq("id", run.id)
        .eq("status", "running");
      if (error)
        return {
          ok: false,
          code: "CHECKPOINT_FAILED",
          message: "No se pudo guardar el avance.",
          retryable: true,
        };
      return { ok: true, continued: true };
    }
  }

  const semanticStatus = !semanticEnabled
    ? "disabled"
    : progress.incomplete || (pending.length && !text)
      ? "fallback"
      : batches.length
        ? "applied"
        : "not_needed";
  // Solo una revisión completa permite afirmar «Sin evidencia suficiente».
  // Si la IA está desactivada o falló, se conservan las citas validadas que sí
  // llegaron y el resto queda exactamente como lo dejó el motor de reglas.
  const semanticAdjudications =
    semanticStatus === "applied"
      ? mergeReviews(pending.map(unknownSkill), progress.decisions)
      : progress.decisions;
  result = calculateMatch(requirements, evidence, config, semanticAdjudications);
  const inputHash =
    semanticStatus === "fallback"
      ? sha256(baseInputHash + ":fallback:" + JSON.stringify(semanticAdjudications))
      : baseInputHash;
  const { error } = await supabase.rpc("publish_candidate_match", {
    p_match: {
      job_candidate_id: jc.id,
      job_id: jc.job_id,
      job_profile_version_id: jobVersion.id,
      candidate_profile_version_id: candidateVersion.id,
      overall_score: result.overallScore,
      band: result.band,
      score_confidence: result.scoreConfidence,
      category_scores: result.categoryScores,
      applied_weights: result.appliedWeights,
      critical_gaps: result.criticalGaps,
      explanation: result.explanation,
      scoring_version: result.scoringVersion,
      model_name: jobVersion.model_name,
      prompt_version: jobVersion.prompt_version,
      semantic_status: semanticStatus,
      semantic_adjudications: semanticAdjudications,
      semantic_model_name: batches.length ? aiConfig.extractionModel : null,
      semantic_prompt_version: MATCH_ADJUDICATION_PROMPT_VERSION,
      input_hash: inputHash,
      complete_input_hash: baseInputHash,
    },
    p_requirements: result.requirements.map((r) => ({
      requirement_type: r.type,
      requirement_text: r.requirementText.slice(0, 500),
      importance: r.importance,
      status: r.status,
      match_type: r.matchType,
      match_score: r.matchScore,
      candidate_value: r.candidateValue?.slice(0, 500) ?? null,
      candidate_evidence: r.candidateEvidence.slice(0, 1000),
      confidence: r.confidence,
    })),
  });
  if (error)
    return {
      ok: false,
      code: "MATCH_INSERT_FAILED",
      message: "No se pudo guardar el informe.",
      retryable: true,
    };
  return {
    ok: true,
    metadata: {
      modelProvider: batches.length ? aiConfig.provider : null,
      modelName: batches.length ? aiConfig.extractionModel : null,
      promptVersion: MATCH_ADJUDICATION_PROMPT_VERSION,
      tokensIn: progress.tokensIn,
      tokensOut: progress.tokensOut,
      costUsd: progress.costUsd,
    },
  };
}

/** Ámbito más específico primero: oferta → empresa → global (spec §12.1). */
async function resolveScoringConfig(
  supabase: SupabaseClient,
  jobId: string,
  companyId: string | null
): Promise<ScoringConfiguration> {
  const { data: rows } = await supabase
    .from("scoring_configurations")
    .select(
      "version, scope, weights, bands, experience_weights, minimum_profile_confidence, weight_mode, adaptive_blend, job_id, company_id"
    )
    .eq("is_active", true);

  if (!rows || rows.length === 0) return DEFAULT_SCORING_CONFIG;

  const byJob = rows.find((r) => r.scope === "job" && r.job_id === jobId);
  const byCompany = companyId
    ? rows.find((r) => r.scope === "company" && r.company_id === companyId)
    : undefined;
  const global = rows.find((r) => r.scope === "global");

  const chosen = byJob ?? byCompany ?? global;
  if (!chosen) return DEFAULT_SCORING_CONFIG;

  return {
    version: chosen.version as string,
    weights: chosen.weights as ScoringConfiguration["weights"],
    bands: chosen.bands as ScoringConfiguration["bands"],
    experience_weights: chosen.experience_weights as ScoringConfiguration["experience_weights"],
    minimum_profile_confidence: Number(chosen.minimum_profile_confidence),
    weight_mode: (chosen.weight_mode as ScoringConfiguration["weight_mode"]) ?? "fixed",
    adaptive_blend:
      chosen.adaptive_blend === null || chosen.adaptive_blend === undefined
        ? 0.5
        : Number(chosen.adaptive_blend),
  };
}
