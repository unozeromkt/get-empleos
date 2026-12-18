import { computeScoreConfidence } from "@/lib/matching/confidence";
import { DEFAULT_SCORING_CONFIG, IMPORTANCE_WEIGHT, resolveBand } from "@/lib/matching/config";
import { scoreCredentials, scoreLanguages, scoreTransferable } from "@/lib/matching/scoring/credentials";
import { scoreExperience } from "@/lib/matching/scoring/experience";
import { scoreLocation } from "@/lib/matching/scoring/location";
import { scoreSkills } from "@/lib/matching/scoring/skills";
import type {
  CandidateEvidence,
  CategoryOutcome,
  CriticalGap,
  Importance,
  JobRequirements,
  MatchExplanation,
  MatchResult,
  RequirementResult,
  ScoreCategory,
  SemanticAdjudication,
  ScoringConfiguration,
  ScoringWeights,
} from "@/lib/matching/types";
import { SCORING_VERSION } from "@/lib/matching/types";

/**
 * CandidateJobMatchingService — spec §10.
 *
 * Función pura y determinística: mismas entradas y misma versión de
 * configuración producen siempre el mismo resultado. No toca red, base de
 * datos, reloj ni aleatoriedad.
 *
 * El LLM nunca decide el porcentaje. Puede aportar adjudicaciones semánticas
 * previamente validadas y acotadas; esta función sigue aplicando valores fijos,
 * pesos, brechas y bandas de forma determinística y auditable.
 */
export function calculateMatch(
  job: JobRequirements,
  candidate: CandidateEvidence,
  config: ScoringConfiguration = DEFAULT_SCORING_CONFIG,
  semanticAdjudications: SemanticAdjudication[] = []
): MatchResult {
  // Los requisitos preferidos van a su propia categoría (spec §12.1)
  const coreSkills = job.skills.filter(
    (s) => s.importance !== "preferred" && s.category !== "transferable"
  );
  const preferredSkills = job.skills.filter(
    (s) => s.importance === "preferred" && s.category !== "transferable"
  );

  const outcomes: Record<ScoreCategory, CategoryOutcome> = {
    technical_skills: scoreSkills(coreSkills, candidate, semanticAdjudications),
    experience: scoreExperience(job, candidate, config.experience_weights, semanticAdjudications),
    education_certifications: scoreCredentials(job, candidate),
    transferable_skills: scoreTransferable(job, candidate, semanticAdjudications),
    languages: scoreLanguages(job, candidate),
    preferred_skills: scoreSkills(preferredSkills, candidate, semanticAdjudications),
    location: scoreLocation(job, candidate),
  };

  const categoryScores = Object.fromEntries(
    Object.entries(outcomes).map(([key, outcome]) => [key, outcome.score])
  ) as Record<ScoreCategory, number | null>;

  const { overallScore, appliedWeights } = combineScores(
    categoryScores,
    resolveWeights(job, config)
  );

  const requirements = Object.values(outcomes).flatMap((o) => o.requirements);
  const scoreConfidence = computeScoreConfidence(requirements, candidate);
  const band = resolveBand(overallScore, scoreConfidence, config, candidate.isSparse);
  const criticalGaps = findCriticalGaps(requirements, job);

  return {
    overallScore,
    band,
    scoreConfidence,
    categoryScores,
    requirements,
    criticalGaps,
    explanation: buildExplanation(requirements, criticalGaps, categoryScores, candidate),
    // La versión del motor no puede quedar ocultada por la versión de pesos.
    // Si cambia la lógica pero la tabla conserva los mismos pesos, el hash de
    // idempotencia debe cambiar y generar un nuevo resultado histórico.
    scoringVersion: `${SCORING_VERSION}:${config.version || "default"}`,
    appliedWeights,
  };
}

/**
 * Combina las categorías renormalizando los pesos — spec §12.2.
 *
 * Si la vacante no exige nada en una categoría, su peso sale del denominador
 * en lugar de contar como cero. Sin esto, una oferta que no pide educación
 * castigaría a todos los candidatos con un 10% perdido de forma automática.
 *
 *   overall = Σ(score_aplicable × peso_aplicable) / Σ(pesos_aplicables)
 */
export function combineScores(
  categoryScores: Record<ScoreCategory, number | null>,
  weights: ScoringWeights
): { overallScore: number; appliedWeights: Partial<ScoringWeights> } {
  const applied: Partial<ScoringWeights> = {};
  let weighted = 0;
  let totalWeight = 0;

  for (const [category, score] of Object.entries(categoryScores) as Array<
    [ScoreCategory, number | null]
  >) {
    if (score === null) continue; // la oferta no exige nada aquí

    const weight = weights[category] ?? 0;
    if (weight <= 0) continue;

    applied[category] = weight;
    weighted += score * weight;
    totalWeight += weight;
  }

  // Ninguna categoría aplicable: no hay nada que puntuar
  if (totalWeight === 0) return { overallScore: 0, appliedWeights: applied };

  return { overallScore: Math.round(weighted / totalWeight), appliedWeights: applied };
}

/**
 * Tope de responsabilidades que suman masa. Sin él, una oferta redactada con
 * veinte viñetas de funciones le arrebataría el peso a todo lo demás por ser
 * verbosa, no por ser más exigente.
 */
const RESPONSIBILITY_MASS_CAP = 6;

/**
 * Peso configurado vs. peso merecido — corrección de §12.1.
 *
 * Los pesos fijos asumen una vacante de perfil técnico: 35% en habilidades
 * técnicas, 10% en competencias blandas. Ese reparto no describe el grueso de
 * lo que publica Get Company. En una oferta de call center con UNA exigencia
 * ofimática y TRECE competencias comportamentales, el peso fijo hace que ese
 * único requisito valga un tercio de la nota y que las trece juntas valgan un
 * décimo: el score deja de medir a la persona y pasa a medir cuántos
 * requisitos de cada tipo cayeron en cada casilla.
 *
 * En modo `adaptive` los pesos se mezclan con la masa real de requisitos de la
 * oferta. `adaptive_blend` gradúa la mezcla: 0 deja los pesos configurados
 * intactos, 1 los sustituye por completo por la forma de la oferta.
 *
 * SIN CALIBRAR, como el resto de la configuración: es un criterio explícito y
 * ajustable, no un modelo validado.
 */
export function resolveWeights(
  job: JobRequirements,
  config: ScoringConfiguration
): ScoringWeights {
  if ((config.weight_mode ?? "fixed") !== "adaptive") return config.weights;

  const blend = clamp01(config.adaptive_blend ?? 0.5);
  if (blend === 0) return config.weights;

  const mass = requirementMass(job);
  const totalMass = Object.values(mass).reduce((sum, value) => sum + value, 0);
  if (totalMass === 0) return config.weights;

  // El reparto se hace solo entre las categorías que la oferta ejercita: las
  // demás quedan fuera del cálculo igualmente (§12.2)
  const active = (Object.keys(mass) as ScoreCategory[]).filter((c) => mass[c] > 0);
  const priorTotal = active.reduce((sum, c) => sum + (config.weights[c] ?? 0), 0);
  if (priorTotal === 0) return config.weights;

  const resolved = { ...config.weights };
  for (const category of active) {
    const priorShare = (config.weights[category] ?? 0) / priorTotal;
    const massShare = mass[category] / totalMass;
    resolved[category] = 100 * ((1 - blend) * priorShare + blend * massShare);
  }

  return resolved;
}

/**
 * Cuánta exigencia real deposita la oferta en cada categoría, medida en
 * unidades de importancia (`must_have` pesa el triple que `preferred`).
 */
export function requirementMass(job: JobRequirements): Record<ScoreCategory, number> {
  const sum = (items: Array<{ importance: Importance }>) =>
    items.reduce((total, item) => total + IMPORTANCE_WEIGHT[item.importance], 0);

  const core = job.skills.filter((s) => s.importance !== "preferred" && s.category !== "transferable");
  const preferred = job.skills.filter((s) => s.importance === "preferred" && s.category !== "transferable");
  const transferable = job.skills.filter((s) => s.category === "transferable");

  // La experiencia no llega como lista de requisitos, sino como señales: años,
  // cargos afines, responsabilidades y sector. Se cuentan con la importancia
  // media (`required`) para que sean comparables con el resto.
  const experienceSignals =
    (job.experience.minimumYears !== null ? 1 : 0) +
    (job.experience.relevantRoles.length > 0 ? 1 : 0) +
    Math.min(job.responsibilities.length, RESPONSIBILITY_MASS_CAP) +
    (job.experience.industries.length > 0 ? 1 : 0);

  return {
    technical_skills: sum(core),
    preferred_skills: sum(preferred),
    transferable_skills: sum(transferable),
    experience: experienceSignals * IMPORTANCE_WEIGHT.required,
    education_certifications: sum(job.education) + sum(job.certifications),
    languages: sum(job.languages),
    location: job.location?.city && job.location.workMode !== "remote" ? IMPORTANCE_WEIGHT.required : 0,
  };
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Brechas críticas — spec §13.
 *
 * Un `must_have` no cumplido genera una brecha crítica, pero NUNCA descarta
 * automáticamente al candidato en el MVP: se muestra junto a su score para que
 * decida una persona.
 *
 * Importante: solo cuenta como brecha si hay evidencia suficiente de que NO se
 * cumple (`not_found`). Un `unknown` no genera brecha — que el CV no lo
 * mencione no demuestra que la persona no lo tenga (§8).
 */
export function findCriticalGaps(
  requirements: RequirementResult[],
  job: JobRequirements
): CriticalGap[] {
  const gaps: CriticalGap[] = requirements
    .filter((r) => r.importance === "must_have" && r.status === "not_found")
    .map((r) => ({
      requirementText: r.requirementText,
      reason: "Requisito indispensable sin evidencia en la hoja de vida.",
    }));

  // Requisitos excluyentes declarados de forma explícita en la oferta
  for (const knockout of job.knockouts) {
    const related = requirements.find(
      (r) => r.requirementText.toLowerCase() === knockout.toLowerCase()
    );
    if (related && related.status === "not_found") {
      gaps.push({
        requirementText: knockout,
        reason: "Requisito excluyente declarado en la oferta, sin evidencia en la hoja de vida.",
      });
    }
  }

  return gaps;
}

/**
 * Explicación del score — spec §19.
 *
 * Debe responder: ¿POR QUÉ este candidato obtuvo esta puntuación? Se genera de
 * forma determinística desde los resultados, no con un LLM: así la explicación
 * nunca puede contradecir al número que acompaña.
 */
function buildExplanation(
  requirements: RequirementResult[],
  criticalGaps: CriticalGap[],
  categoryScores: Record<ScoreCategory, number | null>,
  candidate: CandidateEvidence
): MatchExplanation {
  const matched = requirements.filter((r) => r.status === "matched");
  const notFound = requirements.filter((r) => r.status === "not_found");
  const unknown = requirements.filter((r) => r.status === "unknown");

  const strengths = matched
    .slice(0, 6)
    .map((r) =>
      r.candidateValue
        ? `${r.requirementText} — evidencia: ${r.candidateValue}`
        : r.requirementText
    );

  // "Sin evidencia" es el nombre del OTRO estado (unknown), el que va a las
  // preguntas para el reclutador. Usar la misma etiqueta aquí borraba la
  // distinción que sostiene todo el motor (§8) justo donde más se nota: el
  // reclutador leía "sin evidencia" sobre un CV que sí traía información, y
  // concluía —con razón— que el sistema no había leído el documento.
  const gaps = notFound
    .slice(0, 6)
    .map((r) => `No se encontró en su trayectoria: ${r.requirementText}`);

  // Los `unknown` se presentan como preguntas, no como carencias (§8)
  const questionsForRecruiter = unknown
    .slice(0, 6)
    .map((r) => `¿El candidato cumple con "${r.requirementText}"? La evidencia disponible es insuficiente.`);

  if (candidate.isSparse) {
    questionsForRecruiter.unshift(
      "La hoja de vida aporta poca información. Conviene revisarla manualmente antes de descartar."
    );
  }

  const skillsScore = categoryScores.technical_skills;
  const summary =
    criticalGaps.length > 0
      ? `Cumple ${matched.length} de ${requirements.length} requisitos evaluados, con ${criticalGaps.length} brecha(s) crítica(s).`
      : `Cumple ${matched.length} de ${requirements.length} requisitos evaluados${
          skillsScore !== null ? `, con ${skillsScore}% de cobertura en habilidades técnicas` : ""
        }.`;

  return { summary, strengths, gaps, questionsForRecruiter };
}
