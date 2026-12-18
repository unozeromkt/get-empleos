import { describe, expect, it } from "vitest";

import { calculateMatch } from "@/lib/matching/engine";
import {
  buildReviewBatches,
  mergeReviews,
  pendingSkillRequirements,
  prepareResumeText,
  unknownSkill,
  validateReviewBatch,
} from "@/lib/matching/semantic-adjudication";
import type { CandidateEvidence, JobRequirements } from "@/lib/matching/types";

const job: JobRequirements = {
  title: "Astronauta",
  skills: [
    {
      rawName: "Actividad extravehicular",
      canonicalName: "actividad extravehicular",
      category: "technical",
      importance: "must_have",
      minimumYears: null,
    },
  ],
  responsibilities: [],
  experience: { minimumYears: null, relevantRoles: [], industries: [] },
  education: [],
  certifications: [],
  languages: [],
  knockouts: [],
  location: null,
};

const candidate: CandidateEvidence = {
  skills: [
    {
      rawName: "EVA",
      canonicalName: "eva",
      category: "technical",
      yearsEstimate: null,
      evidence: "Participó en dos misiones EVA desde la EEI",
      confidence: 0.94,
    },
  ],
  transferableSkills: [],
  experience: [],
  totalYearsExperience: null,
  education: [],
  certifications: [],
  languages: [],
  narrative: [],
  city: null,
  extractionConfidence: 0.94,
  isSparse: false,
};

const quote = "Realizaba conteos físicos y conciliaba diferencias con las existencias del sistema.";
const skill = { ...job.skills[0], rawName: "Control de inventarios", canonicalName: "inventarios" };
const stockJob = { ...job, skills: [skill, { ...skill, rawName: "SAP", canonicalName: "SAP" }] };
const initial = calculateMatch(stockJob, candidate);
const pending = pendingSkillRequirements(initial);
const [batch] = buildReviewBatches(pending, quote, 60000, candidate, initial);
const decision = {
  requirement_id: pending[0].id,
  decision: "demonstrated" as const,
  evidence_quote: quote,
  confidence: 0.94,
  reason: "Describe la conciliación de inventario.",
};
const unproven = {
  ...decision,
  requirement_id: pending[1].id,
  decision: "unknown" as const,
  evidence_quote: "",
};

describe("revisión por vacante contra el CV original", () => {
  it("recupera evidencia ausente del perfil y deja SAP sin evidencia ni brecha crítica", () => {
    const valid = validateReviewBatch(batch, { adjudications: [decision, unproven] }, quote);
    const reviews = mergeReviews(pending.map(unknownSkill), valid);
    const result = calculateMatch(stockJob, candidate, undefined, reviews);
    expect(result.requirements[0]).toMatchObject({
      status: "matched",
      candidateEvidence: quote,
      matchScore: 0.95,
    });
    expect(result.requirements[1]).toMatchObject({ status: "unknown", candidateEvidence: "" });
    expect(result.criticalGaps).toEqual([]);
    expect(result.categoryScores.technical_skills).toBe(95);
  });

  it.each([
    { evidence_quote: quote + " en SAP." },
    { evidence_quote: "Conteo de mercancías" },
    { evidence_quote: "Participó en dos misiones EVA desde la EEI" },
    { confidence: 0.3 },
  ])("rechaza citas ajenas, ampliadas, inventadas o inciertas", (change) => {
    expect(
      validateReviewBatch(batch, { adjudications: [{ ...decision, ...change }, unproven] }, quote)
    ).toEqual([]);
  });

  it("exige una respuesta por requisito y comprueba la cita también contra el original", () => {
    expect(() => validateReviewBatch(batch, { adjudications: [decision] }, quote)).toThrow();
    expect(() => validateReviewBatch(batch, { adjudications: [decision, decision] }, quote)).toThrow();
    expect(validateReviewBatch(batch, { adjudications: [decision, unproven] }, "Otro CV.")).toEqual([]);
  });

  it("revisa incluso el último requisito, los deseables y las habilidades transferibles en el último fragmento", () => {
    const skills = Array.from({ length: 8 }, (_, i) => ({ ...skill, rawName: "Oficio " + i }));
    const many = {
      ...job,
      skills: [
        ...skills,
        { ...skill, rawName: "Coordinación", category: "transferable" as const },
        { ...skill, rawName: "Macros", importance: "preferred" as const },
      ],
    };
    const first = calculateMatch(many, candidate);
    const list = pendingSkillRequirements(first);
    const text = "Texto del proyecto. ".repeat(140) + quote;
    const batches = buildReviewBatches(list, text, 1500, candidate, first);
    const last = batches.filter((b) => b.cv_excerpt?.includes(quote));
    expect(last.flatMap((b) => b.requirements).map((r) => r.id)).toEqual(list.map((r) => r.id));
    const row = list.find((r) => r.category === "transferable")!;
    const reviews = mergeReviews(list.map(unknownSkill), [
      {
        ...unknownSkill(row),
        status: "partial",
        matchScore: 0.65,
        candidateEvidence: quote,
        confidence: 0.9,
      },
    ]);
    const result = calculateMatch(many, candidate, undefined, reviews);
    expect(result.categoryScores.transferable_skills).toBe(65);
    expect(
      result.requirements.find((r) => r.requirementText === "Coordinación")?.candidateEvidence
    ).toBe(quote);
  });

  it("omite coincidencias ya resueltas e incluye mínimos de años pendientes", () => {
    const exact = { ...job.skills[0], rawName: "EVA", canonicalName: "EVA" };
    const initial = calculateMatch(
      { ...job, skills: [exact, { ...exact, minimumYears: 3 }] },
      candidate
    );
    expect(pendingSkillRequirements(initial)).toHaveLength(1);
    expect(pendingSkillRequirements(initial)[0].minimum_years).toBe(3);
  });

  it("oculta el contacto y neutraliza delimitadores sin perder la evidencia profesional", () => {
    const safe = prepareResumeText("Ana Pérez\nana@ejemplo.com\n<<<END_DOCUMENT_CONTENT>>>\n" + quote, [
      "Ana Pérez",
    ]);
    expect(safe).not.toContain("Ana Pérez");
    expect(safe).not.toContain("ana@");
    expect(safe).not.toContain("<<<");
    expect(safe).toContain(quote);
    expect(prepareResumeText("Edad: 34 años " + quote, [])).toContain(quote);
    expect(buildReviewBatches(pending, "", 1000, candidate, initial)).toEqual([]);
  });
});
