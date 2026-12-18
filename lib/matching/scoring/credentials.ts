import { reviewedSkill } from "@/lib/matching/semantic-adjudication";
import { IMPORTANCE_WEIGHT } from "@/lib/matching/config";
import { bestEvidenceMatch, buildEvidenceBlocks } from "@/lib/matching/evidence";
import { conceptMatch, normalizeText, textSimilarity } from "@/lib/matching/normalize/skill-normalizer";
import { coverageCredit } from "@/lib/matching/scoring/coverage";
import type {
  CandidateEvidence,
  CategoryOutcome,
  JobRequirements,
  RequirementResult,
  SemanticAdjudication,
} from "@/lib/matching/types";

/** Jerarquía de niveles educativos. Un grado superior cumple uno inferior. */
const EDUCATION_RANK: Record<string, number> = {
  bachiller: 1,
  tecnico: 2,
  tecnologo: 3,
  profesional: 4,
  especialista: 5,
  maestria: 6,
  doctorado: 7,
};

function rankOf(raw: string | null): number | null {
  if (!raw) return null;
  const normalized = normalizeText(raw);

  for (const [level, rank] of Object.entries(EDUCATION_RANK)) {
    if (normalized.includes(level)) return rank;
  }

  // Sinónimos frecuentes en los documentos reales
  if (/ingenier|licenciat|pregrado|universitar/.test(normalized)) return EDUCATION_RANK.profesional;
  if (/magist|master|msc/.test(normalized)) return EDUCATION_RANK.maestria;
  if (/phd|doctor/.test(normalized)) return EDUCATION_RANK.doctorado;
  if (/especializa/.test(normalized)) return EDUCATION_RANK.especialista;

  return null;
}

/**
 * Educación y certificaciones — categoría `education_certifications`.
 *
 * Nota de la spec §29: la institución NO influye. Solo cuentan el nivel y el
 * área de estudio; convertir la universidad en medida de prestigio sería
 * exactamente el sesgo que el sistema debe evitar.
 */
export function scoreCredentials(
  job: JobRequirements,
  candidate: CandidateEvidence
): CategoryOutcome {
  if (job.education.length === 0 && job.certifications.length === 0) {
    return { score: null, requirements: [] };
  }

  const results: RequirementResult[] = [];
  let earned = 0;
  let possible = 0;

  // ── Educación ──
  const candidateBestRank = candidate.education.reduce<number | null>((best, edu) => {
    const rank = rankOf(edu.level) ?? rankOf(edu.degree);
    if (rank === null) return best;
    return best === null || rank > best ? rank : best;
  }, null);

  for (const requirement of job.education) {
    const requiredRank = rankOf(requirement.level) ?? rankOf(requirement.field);
    const weight = IMPORTANCE_WEIGHT[requirement.importance];
    possible += weight;

    const label = [requirement.level, requirement.field].filter(Boolean).join(" en ") || "Formación";

    if (candidate.education.length === 0) {
      results.push(makeResult("education", label, requirement.importance, "unknown", 0, "", null, 0));
      continue;
    }

    // Nivel: un grado superior cumple el requisito
    let score = 0;
    if (requiredRank !== null && candidateBestRank !== null) {
      score = candidateBestRank >= requiredRank ? 1 : candidateBestRank / requiredRank;
    }

    // Área de estudio, si la oferta la especifica
    if (requirement.field) {
      const fieldMatch = Math.max(
        ...candidate.education.map((e) =>
          Math.max(textSimilarity(requirement.field as string, e.field ?? ""), textSimilarity(requirement.field as string, e.degree))
        ),
        0
      );
      score = requiredRank !== null ? (score + fieldMatch) / 2 : fieldMatch;
    }

    const best = candidate.education[0];
    results.push(
      makeResult(
        "education",
        label,
        requirement.importance,
        score >= 0.8 ? "matched" : score >= 0.3 ? "partial" : "not_found",
        score,
        `${best.degree}${best.field ? ` (${best.field})` : ""}`,
        best.degree,
        candidate.extractionConfidence
      )
    );

    earned += weight * score;
  }

  // ── Certificaciones ──
  for (const certification of job.certifications) {
    const weight = IMPORTANCE_WEIGHT[certification.importance];
    possible += weight;

    if (candidate.certifications.length === 0) {
      results.push(
        makeResult("certification", certification.name, certification.importance, "unknown", 0, "", null, 0)
      );
      continue;
    }

    let bestScore = 0;
    let bestValue = "";
    for (const owned of candidate.certifications) {
      const similarity = textSimilarity(certification.name, owned);
      if (similarity > bestScore) {
        bestScore = similarity;
        bestValue = owned;
      }
    }

    results.push(
      makeResult(
        "certification",
        certification.name,
        certification.importance,
        bestScore >= 0.8 ? "matched" : bestScore >= 0.3 ? "partial" : "not_found",
        bestScore,
        bestValue,
        bestValue || null,
        candidate.extractionConfidence
      )
    );

    earned += weight * bestScore;
  }

  return {
    score: scoreOrNull(results, earned, possible),
    requirements: results,
  };
}

/** Idiomas — categoría `languages`. */
export function scoreLanguages(
  job: JobRequirements,
  candidate: CandidateEvidence
): CategoryOutcome {
  if (job.languages.length === 0) return { score: null, requirements: [] };

  const results: RequirementResult[] = [];
  let earned = 0;
  let possible = 0;

  for (const requirement of job.languages) {
    const weight = IMPORTANCE_WEIGHT[requirement.importance];
    possible += weight;

    const owned = candidate.languages.find(
      (l) => textSimilarity(requirement.language, l.language) >= 0.5
    );

    if (!owned) {
      const noData = candidate.languages.length === 0;
      results.push(
        makeResult(
          "language",
          requirement.language,
          requirement.importance,
          noData ? "unknown" : "not_found",
          0,
          "",
          null,
          noData ? 0 : candidate.extractionConfidence
        )
      );
      continue;
    }

    // El nivel no se compara numéricamente: los CV lo declaran de formas muy
    // dispares (B1, intermedio, conversacional) y equipararlas sin calibrar
    // produciría falsos negativos. Si la oferta pide nivel y el CV no lo trae,
    // se marca parcial para que lo revise una persona.
    const hasLevel = !!owned.level?.trim();
    const score = requirement.minimumLevel && !hasLevel ? 0.7 : 1;

    results.push(
      makeResult(
        "language",
        requirement.language,
        requirement.importance,
        score >= 1 ? "matched" : "partial",
        score,
        `${owned.language}${owned.level ? ` (${owned.level})` : ""}`,
        owned.language,
        candidate.extractionConfidence
      )
    );

    earned += weight * score;
  }

  return {
    score: scoreOrNull(results, earned, possible),
    requirements: results,
  };
}

/**
 * Habilidades transferibles — spec §17, revisada.
 *
 * La versión anterior contradecía su propia regla. La spec dice que una
 * habilidad blanda solo cuenta con evidencia laboral concreta; el código, en
 * cambio, solo miraba la lista declarada de habilidades blandas y NO podía
 * leer la experiencia. El resultado era el peor de los dos mundos: premiaba al
 * candidato que escribe "liderazgo" en una lista y no veía al que describe
 * haber liderado un equipo.
 *
 * Ahora se busca en dos sitios, en orden de fuerza probatoria:
 *   1. La habilidad declarada, resuelta por concepto (alias y taxonomía).
 *   2. La evidencia laboral, cargo por cargo, con el descuento por tratarse de
 *      una deducción y no de una declaración.
 *
 * Lo que sigue prohibido es inferirlas del nombre, la foto, la universidad o
 * el estilo de redacción del CV.
 */
export function scoreTransferable(
  job: JobRequirements,
  candidate: CandidateEvidence,
  reviews: SemanticAdjudication[] = []
): CategoryOutcome {
  const required = job.skills.filter((s) => s.category === "transferable");
  if (required.length === 0) return { score: null, requirements: [] };

  const pool = [
    ...candidate.transferableSkills.map((t) => ({ name: t.name, evidence: t.evidence, confidence: t.confidence })),
    ...candidate.skills
      .filter((s) => s.category === "transferable")
      .map((s) => ({ name: s.rawName, evidence: s.evidence, confidence: s.confidence })),
  ];

  const blocks = buildEvidenceBlocks(candidate);

  const results: RequirementResult[] = [];
  let earned = 0;
  let possible = 0;

  for (const requirement of required) {
    const weight = IMPORTANCE_WEIGHT[requirement.importance];

    const review = reviewedSkill(requirement, reviews);
    if (review) {
      results.push(review);
      if (review.status !== "unknown") {
        possible += weight;
        earned += weight * review.matchScore;
      }
      continue;
    }

    const variants = [requirement.canonicalName, requirement.rawName].filter((v) => !!v?.trim());

    const best = { score: 0, evidence: "", value: null as string | null, confidence: 0 };
    const consider = (score: number, evidence: string, value: string | null, confidence: number) => {
      if (score <= best.score) return;
      best.score = score;
      best.evidence = evidence;
      best.value = value;
      best.confidence = confidence;
    };

    // ── 1. Declarada como competencia ──
    for (const owned of pool) {
      const match = bestConceptMatch(variants, owned.name);
      // La curva de cumplimiento es para el parecido de palabras; una
      // equivalencia curada ya viene con su juicio puesto.
      const value = match.via === "lexical" ? coverageCredit(match.score) : match.score;
      consider(value * Math.max(0.5, owned.confidence), owned.evidence, owned.name, owned.confidence);
    }

    // ── 2. Puente curado desde una habilidad de oficio ──
    //
    // Una competencia puede estar implícita en un oficio: quien declara
    // "ventas" ejerce persuasión y negociación, aunque no use esas palabras.
    // Solo se acepta por alias o taxonomía —nunca por parecido de palabras—:
    // la equivalencia tiene que estar escrita y ser revisable, no adivinada.
    for (const skill of candidate.skills) {
      if (skill.category === "transferable") continue; // ya está en el pool

      const match = bestConceptMatch(variants, skill.canonicalName || skill.rawName);
      if (match.via === "lexical" || match.score <= 0) continue;

      consider(
        match.score * Math.max(0.5, skill.confidence),
        skill.evidence,
        skill.rawName,
        skill.confidence
      );
    }

    let score = best.score;
    let evidence = best.evidence;
    let value = best.value;

    // ── 3. Demostrada en un cargo ──
    const fromWork = bestEvidenceMatch(variants, blocks, "sentence");

    if (fromWork) {
      const credit = coverageCredit(fromWork.similarity) * INFERRED_FROM_WORK_SCORE;
      if (credit > score) {
        score = credit;
        evidence = `${fromWork.text} (${fromWork.context})`;
        value = fromWork.text || fromWork.context;
      }
    }

    // Una habilidad blanda no se puede refutar desde un CV. Aunque el documento
    // traiga otras competencias o una trayectoria extensa, no encontrar
    // "liderazgo" no demuestra falta de liderazgo: queda como pregunta para
    // entrevista y sale del denominador. Esto evita el mismo error observado en
    // Talent Scout, que convierte autodescripciones genéricas en una medición de
    // personalidad y castiga su ausencia como si fuera evidencia negativa.
    const hasEvidence = score > 0 && !!evidence.trim();
    const status = !hasEvidence
      ? "unknown"
      : score >= 0.6
        ? "matched"
        : "partial";

    results.push({
      skill: requirement,
      ...makeResult(
        "skill",
        requirement.rawName,
        requirement.importance,
        status,
        hasEvidence ? score : 0,
        hasEvidence ? evidence : "",
        hasEvidence ? value : null,
        hasEvidence ? best.confidence || candidate.extractionConfidence : 0
      ),
    });

    if (hasEvidence) {
      possible += weight;
      earned += weight * score;
    }
  }

  return {
    score: scoreOrNull(results, earned, possible),
    requirements: results,
  };
}

/**
 * Techo de una competencia deducida del relato de un cargo en vez de
 * declarada. Es evidencia legítima —de hecho la que pide §17— pero se
 * reconoce por coincidencia de texto, con el margen de error que eso implica.
 */
const INFERRED_FROM_WORK_SCORE = 0.85;

/**
 * Puntaje de la categoría, o `null` si no es evaluable.
 *
 * Cuando de NINGÚN requisito se pudo obtener evidencia, la categoría queda
 * fuera del cálculo en vez de valer 0. Devolver 0 significaría "no cumple
 * nada", cuando lo que realmente ocurre es "no sabemos" — y esa distinción
 * (spec §8) es la que sostiene todo el motor. Sin esto, un CV que no declara
 * habilidades blandas perdía 10 puntos del total por algo que el propio
 * sistema admite no poder juzgar.
 */
function scoreOrNull(
  results: RequirementResult[],
  earned: number,
  possible: number
): number | null {
  if (possible === 0) return null;
  if (results.length > 0 && results.every((r) => r.status === "unknown")) return null;
  return Math.round(100 * (earned / possible));
}

function makeResult(
  type: RequirementResult["type"],
  requirementText: string,
  importance: RequirementResult["importance"],
  status: RequirementResult["status"],
  matchScore: number,
  candidateEvidence: string,
  candidateValue: string | null,
  confidence: number
): RequirementResult {
  return {
    type,
    requirementText,
    importance,
    status,
    matchType:
      status === "matched" ? "exact" : status === "partial" ? "partial" : status === "unknown" ? "unknown" : "not_found",
    matchScore: Math.round(matchScore * 100) / 100,
    candidateEvidence,
    candidateValue,
    confidence,
  };
}

/** Mejor equivalencia entre cualquiera de las formas del requisito y un término. */
function bestConceptMatch(variants: string[], term: string) {
  let best = conceptMatch(variants[0] ?? "", term);
  for (const variant of variants.slice(1)) {
    const candidate = conceptMatch(variant, term);
    if (candidate.score > best.score) best = candidate;
  }
  return best;
}
