/**
 * Tipos del motor de matching — spec §10, §11, §14.
 *
 * Este módulo es PURO: no importa Supabase, ni red, ni `lib/ai/`. Recibe dos
 * perfiles y una configuración, y devuelve un resultado. Esa restricción es lo
 * que permite testearlo de forma exhaustiva y lo que garantiza que un CV con
 * instrucciones maliciosas no pueda alterar la puntuación de nadie: el LLM
 * nunca participa en el cálculo.
 */

// v6: la revisión del CV con IA solo puede mejorar el resultado de reglas.
export const SCORING_VERSION = "v6";

/**
 * Las categorías ponderadas de la spec §12.1, más `location`.
 *
 * La ubicación se añade en v2 porque el motor no la miraba en absoluto, y para
 * un cargo presencial en Neiva es un requisito real del puesto —no un rasgo
 * personal—. Se puntúa la CIUDAD, nunca la dirección de residencia, que sigue
 * excluida en `excluded-attributes.ts`.
 */
export type ScoreCategory =
  | "technical_skills"
  | "experience"
  | "education_certifications"
  | "transferable_skills"
  | "languages"
  | "preferred_skills"
  | "location";

export type ScoringWeights = Record<ScoreCategory, number>;

export interface ExperienceWeights {
  relevant_years_fit: number;
  role_similarity: number;
  responsibility_coverage: number;
  required_domain_experience: number;
}

export type WeightMode = "fixed" | "adaptive";

export interface ScoringConfiguration {
  version: string;
  weights: ScoringWeights;
  bands: { high: number; potential: number };
  experience_weights: ExperienceWeights;
  minimum_profile_confidence: number;

  /**
   * `fixed` usa los pesos tal cual. `adaptive` los reajusta según la forma real
   * de la oferta — ver `resolveWeights()` en el motor.
   */
  weight_mode?: WeightMode;

  /** 0..1 — cuánto manda la forma de la oferta sobre los pesos configurados. */
  adaptive_blend?: number;
}

/** Banda visual del resultado (spec §12.3). */
export type Band = "high" | "potential" | "low" | "insufficient_data";

/**
 * Estado de un requisito frente al candidato.
 *
 * `unknown` NO es `not_found` (spec §8): que el CV no mencione algo no
 * demuestra que la persona no lo sepa hacer. Se distinguen para no penalizar
 * la ausencia de evidencia igual que una carencia demostrada.
 */
export type RequirementStatus = "matched" | "partial" | "unknown" | "not_found";

/** Cómo se resolvió la correspondencia (spec §14). */
export type MatchType =
  | "exact"
  | "canonical_alias"
  | "taxonomy_related"
  | "semantic"
  | "partial"
  | "unknown"
  | "not_found";

export type RequirementType =
  | "skill"
  | "experience"
  | "education"
  | "language"
  | "certification"
  | "responsibility"
  | "location";

export type Importance = "must_have" | "required" | "preferred";

export interface RequirementResult {
  skill?: JobSkillRequirement;
  type: RequirementType;
  requirementText: string;
  importance: Importance;
  status: RequirementStatus;
  matchType: MatchType;
  /** 0..1 — cuánto cubre el candidato este requisito concreto. */
  matchScore: number;
  /** Fragmento del CV que lo sustenta. Vacío si no hay evidencia. */
  candidateEvidence: string;
  /** Con qué habilidad del candidato se emparejó. */
  candidateValue: string | null;
  confidence: number;
}

/** Decisión semántica limitada: siempre respaldada por una cita del CV. */
export interface SemanticAdjudication {
  skillKey?: string;
  type: "skill" | "experience" | "responsibility";
  requirementText: string;
  status: "matched" | "partial" | "unknown";
  matchScore: number;
  candidateEvidence: string;
  candidateValue: string;
  confidence: number;
  reason: string;
}

export interface CategoryOutcome {
  /** 0..100. null si la oferta no exige nada en esta categoría. */
  score: number | null;
  requirements: RequirementResult[];
}

export interface CriticalGap {
  requirementText: string;
  reason: string;
}

export interface MatchExplanation {
  summary: string;
  strengths: string[];
  gaps: string[];
  questionsForRecruiter: string[];
}

export interface MatchResult {
  overallScore: number;
  band: Band;
  /** Independiente del score (spec §20): un 88 con 40% de confianza es posible. */
  scoreConfidence: number;
  categoryScores: Record<ScoreCategory, number | null>;
  requirements: RequirementResult[];
  criticalGaps: CriticalGap[];
  explanation: MatchExplanation;
  scoringVersion: string;
  /** Pesos realmente aplicados tras la renormalización (spec §12.2). */
  appliedWeights: Partial<ScoringWeights>;
}

// ─── Entradas normalizadas del motor ─────────────────────────────────────────

/**
 * El motor no consume los perfiles canónicos directamente: consume esta forma
 * reducida. Así el scoring queda aislado de los cambios de schema de la IA, y
 * los tests pueden construir casos sin fabricar un CanonicalProfile entero.
 */

export interface JobSkillRequirement {
  proficiency?: string | null;
  rawName: string;
  canonicalName: string;
  category: "technical" | "tool" | "domain" | "transferable" | "language" | "other";
  importance: Importance;
  minimumYears: number | null;
}

export interface JobLocationRequirement {
  city: string | null;
  region: string | null;
  workMode: "onsite" | "hybrid" | "remote" | "unspecified";
}

export interface JobRequirements {
  title: string;
  skills: JobSkillRequirement[];
  responsibilities: string[];
  experience: {
    minimumYears: number | null;
    relevantRoles: string[];
    industries: string[];
  };
  education: Array<{ level: string | null; field: string | null; importance: Importance }>;
  certifications: Array<{ name: string; importance: Importance }>;
  languages: Array<{ language: string; minimumLevel: string | null; importance: Importance }>;
  knockouts: string[];
  /** null si la oferta no declara ubicación. */
  location: JobLocationRequirement | null;
}

export interface CandidateSkillEvidence {
  rawName: string;
  canonicalName: string;
  category: "technical" | "tool" | "domain" | "transferable" | "language" | "other";
  yearsEstimate: number | null;
  evidence: string;
  confidence: number;
}

export interface CandidateEvidence {
  skills: CandidateSkillEvidence[];
  transferableSkills: Array<{ name: string; evidence: string; confidence: number }>;
  experience: Array<{
    title: string;
    company: string;
    /** Duración verificable del cargo; null/undefined si el CV no la permite calcular. */
    durationMonths?: number | null;
    responsibilities: string[];
    achievements: string[];
    skills: string[];
  }>;
  totalYearsExperience: number | null;
  education: Array<{ degree: string; field: string | null; level: string | null }>;
  certifications: string[];
  languages: Array<{ language: string; level: string | null }>;
  /**
   * Texto descriptivo del perfil: titular, resumen profesional y proyectos.
   *
   * Muchos CV concentran ahí su especialidad ("8 años en marketing digital")
   * sin repetirla en la lista de habilidades. Ignorar este texto hacía que el
   * motor no viera competencias declaradas de forma explícita.
   */
  narrative: string[];
  /**
   * Ciudad de residencia declarada en el CV. Solo la ciudad: la dirección
   * exacta está prohibida como entrada del motor (§29).
   */
  city: string | null;
  /** Confianza global de la extracción del CV. Alimenta scoreConfidence. */
  extractionConfidence: number;
  /** true si el perfil tiene tan poco contenido que puntuarlo sería engañoso. */
  isSparse: boolean;
}
