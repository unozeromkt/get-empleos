import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { handleCalculateMatch } from "./calculate-match";
import type { ReviewBatch } from "@/lib/matching/semantic-adjudication";
import type { AIRun } from "@/lib/queue/enqueue";

const { adjudicate } = vi.hoisted(() => ({ adjudicate: vi.fn() }));
vi.mock("@/lib/ai/providers", () => ({
  getSemanticMatchProvider: () => ({ adjudicateMatch: adjudicate }),
}));
vi.mock("@/lib/ai/config", () => ({
  aiConfig: {
    enabled: true,
    provider: "test",
    extractionModel: "test",
    maxDocumentChars: 60000,
    features: { matching: true, semanticAdjudication: true },
  },
}));

const quote = "Conciliaba las diferencias entre los conteos físicos y las existencias del sistema.";
const run: AIRun = {
  id: "run",
  run_type: "calculate_match",
  entity_type: "job_candidate",
  entity_id: "jc",
  status: "running",
  attempts: 1,
  max_attempts: 3,
  input_hash: null,
};
const job = {
  title: "Auxiliar",
  summary: null,
  department: null,
  employment_type: "unspecified",
  seniority: "unspecified",
  location: { work_mode: "unspecified", city: null, region: null, country: null },
  responsibilities: [],
  required_skills: ["Inventarios", "SAP", "ERP", "Excel", "SQL", "Inglés", "Picking"].map((name) => ({
    raw_name: name,
    canonical_name: name,
    category: "technical",
    importance: "required",
    minimum_years: null,
    proficiency: null,
    evidence: name,
  })),
  experience_requirements: {
    minimum_years: null,
    preferred_years: null,
    relevant_roles: [],
    industries: [],
  },
  education_requirements: [],
  certifications: [],
  languages: [],
  knockout_requirements: [],
  benefits: [],
  application_questions: [],
  salary: { min: null, max: null, currency: null, period: "unspecified" },
  extraction_metadata: { source: "manual", confidence: 1, warnings: [] },
};
const profile = {
  contact: { full_name: null, email: null, phone: null, city: null, linkedin_url: null },
  headline: null,
  professional_summary: null,
  experience: [],
  education: [],
  skills: [],
  certifications: [],
  languages: [],
  projects: [],
  transferable_skills: [],
  total_years_experience: null,
  profile_metadata: { overall_confidence: 0.8, warnings: [] },
};

describe("procesamiento de la revisión por vacante", () => {
  it("reanuda después de un fallo, publica los siete resultados juntos y reutiliza el informe vigente", async () => {
    let checkpoint: AIRun["match_review_progress"];
    let currentHash: string | undefined;
    const publish = vi.fn();
    const db = createClient("https://test.invalid", "test-key", {
      global: {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const table = url.pathname.split("/").pop();
          let rows: unknown[];
          switch (table) {
            case "job_candidates":
              rows = [{ id: "jc", job_id: "j", profile_version_id: "p" }];
              break;
            case "jobs":
              rows = [{ id: "j", current_profile_version_id: "v", company_id: null }];
              break;
            case "job_profile_versions":
              rows = [{ id: "v", profile: job }];
              break;
            case "candidate_profile_versions":
              rows = [{ id: "p", ai_profile: profile, source_document_id: "original" }];
              break;
            case "candidate_documents":
              expect(url.searchParams.get("id")).toBe("eq.original");
              rows = [{ extracted_text: quote }];
              break;
            case "match_results":
              rows = currentHash ? [{ input_hash: currentHash }] : [];
              break;
            case "scoring_configurations":
              rows = [];
              break;
            case "ai_processing_runs":
              checkpoint = JSON.parse(String(init?.body)).match_review_progress;
              return new Response(null, { status: 204 });
            case "publish_candidate_match": {
              const args = JSON.parse(String(init?.body));
              publish(args);
              currentHash = args.p_match.input_hash;
              return new Response(null, { status: 204 });
            }
            default:
              throw new Error("Unexpected request");
          }
          return Response.json(rows);
        },
      },
    });
    adjudicate.mockImplementation(async (batch: ReviewBatch) => ({
      data: {
        adjudications: batch.requirements.map((req) => ({
          requirement_id: req.id,
          decision: req.requirement_text === "Inventarios" ? "demonstrated" : "unknown",
          evidence_quote: req.requirement_text === "Inventarios" ? quote : "",
          confidence: 0.95,
          reason: "",
        })),
      },
      metadata: { tokensIn: 10, tokensOut: 20, costUsd: 0.001 },
    }));
    expect(await handleCalculateMatch(db, run)).toMatchObject({ ok: true, continued: true });
    expect(checkpoint?.nextBatch).toBe(1);
    expect(publish).not.toHaveBeenCalled();
    const resumed = { ...run, match_review_progress: checkpoint };
    adjudicate.mockRejectedValueOnce(new Error("Timeout"));
    expect(await handleCalculateMatch(db, resumed)).toMatchObject({ ok: false, retryable: true });
    expect(publish).not.toHaveBeenCalled();
    expect(await handleCalculateMatch(db, { ...resumed, attempts: 2 })).toMatchObject({ ok: true });
    const { p_match, p_requirements } = publish.mock.calls[0][0];
    expect(p_match.semantic_status).toBe("applied");
    expect(p_requirements).toHaveLength(7);
    expect(p_requirements[0]).toMatchObject({ status: "matched", candidate_evidence: quote });
    expect(p_requirements.slice(1).map((r: { status: string }) => r.status)).toEqual(
      Array(6).fill("unknown")
    );
    expect(await handleCalculateMatch(db, run)).toEqual({ ok: true });
    expect(adjudicate).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledTimes(1);
  });
});
