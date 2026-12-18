import type { MatchAdjudicationResponse } from "@/lib/ai/schemas/match-adjudication";
import { sanitizeDocumentText } from "@/lib/ai/sanitize";
import type {
  CandidateEvidence,
  JobSkillRequirement,
  MatchResult,
  RequirementResult,
  SemanticAdjudication,
} from "@/lib/matching/types";

const BATCH_SIZE = 6;
const MIN_CONFIDENCE = 0.7;
const REDACTED = "[dato omitido]";

export function skillReviewKey(skill: JobSkillRequirement) {
  return JSON.stringify([
    skill.rawName,
    skill.importance,
    skill.category,
    skill.minimumYears,
    skill.proficiency ?? null,
  ]);
}

interface ReviewRequirement {
  id: string;
  requirement_type: SemanticAdjudication["type"];
  requirement_text: string;
  minimum_years?: number | null;
  proficiency?: string | null;
  category?: JobSkillRequirement["category"];
}

export interface ReviewBatch {
  requirements: ReviewRequirement[];
  cv_excerpt?: string;
  role_evidence?: string[];
  responsibility_evidence?: string[];
}

/** Se excluyen los identificadores conocidos antes de fragmentar el texto profesional. */
export function prepareResumeText(original: string, privateValues: Array<string | null>) {
  let text = sanitizeDocumentText(original, original.normalize("NFKC").length).text;
  for (const value of privateValues) {
    const literal = value?.trim();
    if (!literal) continue;
    const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "giu"), REDACTED);
  }
  return text
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, REDACTED)
    .replace(/(?:https?:\/\/|www\.)\S+/gi, REDACTED)
    .replace(/(?:\+\d{1,3}[ .-]?)?\b\d{3}[ .-]?\d{3}[ .-]?\d{4}\b/g, REDACTED)
    // Los PDF pueden aplanar un encabezado y toda la trayectoria en una
    // sola línea. Solo se elimina el valor del campo, nunca el resto del CV.
    .replace(/\bedad\s*:\s*\d{1,3}(?:\s+años)?/gi, REDACTED)
    .replace(/\b(?:sexo|género|estado civil|nacionalidad|religión)\s*:\s*[a-záéíóúüñ-]+/gi, REDACTED)
    .replace(/\b(?:fecha de nacimiento|cédula)\s*:\s*[\d./-]+/gi, REDACTED)
    .replace(/(?:^|\n)[ \t]*dirección\s*:[^\n]{1,100}(?=\n|$)/gi, "\n" + REDACTED)
    .trim();
}

export function pendingSkillRequirements(result: MatchResult): ReviewRequirement[] {
  const pending = new Map<string, ReviewRequirement>();
  for (const row of result.requirements) {
    if (!row.skill || row.status === "matched") continue;
    const id = skillReviewKey(row.skill);
    pending.set(id, {
      id,
      requirement_type: "skill",
      requirement_text: row.requirementText,
      category: row.skill.category,
      minimum_years: row.skill.minimumYears,
      proficiency: row.skill.proficiency,
    });
  }
  return Array.from(pending.values());
}

/** Cada lote de habilidades ve cada fragmento, con solapamiento en los cortes. */
export function buildReviewBatches(
  pending: ReviewRequirement[],
  text: string,
  maxChars: number,
  candidate: CandidateEvidence,
  result: MatchResult
): ReviewBatch[] {
  const batches: ReviewBatch[] = [];
  const size = Math.max(1, Math.floor(maxChars));
  const overlap = Math.min(1000, Math.floor(size / 2));
  for (let offset = 0; pending.length && offset < text.length; offset += size - overlap) {
    const excerpt = text.slice(offset, offset + size);
    for (let index = 0; index < pending.length; index += BATCH_SIZE) {
      batches.push({ requirements: pending.slice(index, index + BATCH_SIZE), cv_excerpt: excerpt });
    }
    if (offset + size >= text.length) break;
  }

  // Cargos y funciones conservan su revisión separada con evidencia laboral del perfil.
  const ranks = { must_have: 3, required: 2, preferred: 1 };
  const other = result.requirements
    .filter(
      (r) =>
        (r.type === "responsibility" ||
          (r.type === "experience" &&
            r.requirementText.startsWith("Experiencia en cargos similares a:"))) &&
        !["exact", "canonical_alias", "taxonomy_related", "semantic"].includes(r.matchType)
    )
    .sort((a, b) => ranks[b.importance] - ranks[a.importance])
    .slice(0, BATCH_SIZE);
  const work = candidate.experience.flatMap((e) => [
    ...e.responsibilities,
    ...e.achievements,
    ...e.skills,
  ]);
  const roles = Array.from(new Set([...candidate.experience.map((e) => e.title), ...work])).slice(0, 60);
  if (other.length && roles.length) {
    batches.push({
      requirements: other.map((r, i) => ({
        id: String(i),
        requirement_type: r.type as "experience" | "responsibility",
        requirement_text: r.requirementText,
      })),
      role_evidence: roles,
      responsibility_evidence: Array.from(new Set(work)).slice(0, 60),
    });
  }
  return batches;
}

export function unknownSkill(req: ReviewRequirement): SemanticAdjudication {
  return {
    type: "skill",
    skillKey: req.id,
    requirementText: req.requirement_text,
    status: "unknown",
    matchScore: 0,
    candidateEvidence: "",
    candidateValue: "",
    confidence: 0,
    reason: "",
  };
}

function compactSpaces(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

export function validateReviewBatch(
  batch: ReviewBatch,
  response: MatchAdjudicationResponse,
  original: string
): SemanticAdjudication[] {
  const originalText = compactSpaces(original);
  // Un lote incompleto se reintenta. Una omisión del proveedor no es una decisión.
  if (response.adjudications.length !== batch.requirements.length) throw new Error("Incomplete review");
  const byId = new Map(response.adjudications.map((item) => [item.requirement_id, item]));
  const accepted: SemanticAdjudication[] = [];
  for (const req of batch.requirements) {
    const item = byId.get(req.id);
    if (!item) throw new Error("Missing requirement");
    if (item.decision === "unknown" || item.confidence < MIN_CONFIDENCE || item.confidence > 1) continue;
    const quote = compactSpaces(item.evidence_quote);
    if (!quote || quote.length > 1000 || quote.includes(REDACTED)) continue;
    if (quote.length < 8 && quote.toLowerCase() !== req.requirement_text.toLowerCase()) continue;
    const sources =
      req.requirement_type === "skill"
        ? [batch.cv_excerpt ?? ""]
        : req.requirement_type === "experience"
          ? batch.role_evidence
          : batch.responsibility_evidence;
    const escaped = quote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const literal = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u");
    if (!sources?.some((source) => literal.test(compactSpaces(source)))) continue;
    if (req.requirement_type === "skill" && !literal.test(originalText)) continue;
    const matched = item.decision === "demonstrated";
    accepted.push({
      type: req.requirement_type,
      skillKey: req.requirement_type === "skill" ? req.id : undefined,
      requirementText: req.requirement_text,
      status: matched ? "matched" : "partial",
      matchScore: matched ? 0.95 : 0.65,
      candidateEvidence: quote,
      candidateValue: quote,
      confidence: item.confidence,
      reason: item.reason,
    });
  }
  return accepted;
}

/** Un fragmento sin evidencia nunca borra la cita encontrada en otra página. */
export function mergeReviews(previous: SemanticAdjudication[], current: SemanticAdjudication[]) {
  const key = (item: SemanticAdjudication) =>
    item.skillKey ?? JSON.stringify([item.type, item.requirementText]);
  const best = new Map(previous.map((item) => [key(item), item]));
  for (const item of current) {
    const old = best.get(key(item));
    if (
      !old ||
      item.matchScore > old.matchScore ||
      (item.matchScore === old.matchScore && item.confidence > old.confidence)
    )
      best.set(key(item), item);
  }
  return Array.from(best.values());
}

/**
 * La revisión del CV solo puede mejorar el resultado determinístico.
 *
 * - Una cita validada con mejor cobertura reemplaza al resultado de reglas.
 * - Si la IA revisó el CV y no encontró respaldo, el resultado de reglas se
 *   conserva: un `not_found` sigue contando como 0 (y como brecha si es
 *   indispensable). Solo se marca con matchType "unknown" para que el informe
 *   muestre «Sin evidencia suficiente».
 * - Una evidencia parcial encontrada por reglas nunca se descarta.
 */
export function applySkillReview(
  deterministic: RequirementResult,
  skill: JobSkillRequirement,
  reviews: SemanticAdjudication[]
): RequirementResult {
  const base = { ...deterministic, skill };
  if (!reviews.length) return base;
  const key = skillReviewKey(skill);
  const review = reviews.find((item) => item.skillKey === key);
  if (!review) return base;

  if (review.status !== "unknown" && review.matchScore > deterministic.matchScore) {
    return {
      skill,
      type: "skill",
      requirementText: skill.rawName,
      importance: skill.importance,
      status: review.status,
      matchType: "semantic",
      matchScore: review.matchScore,
      candidateEvidence: review.candidateEvidence,
      candidateValue: review.candidateValue || null,
      confidence: review.confidence,
    };
  }

  if (review.status === "unknown" && deterministic.status === "not_found") {
    return { ...base, matchType: "unknown" };
  }
  return base;
}
