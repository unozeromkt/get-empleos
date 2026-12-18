import { beforeEach, describe, expect, it, vi } from "vitest";

const state = {
  captchaOk: true,
  job: { id: "job-1", current_profile_version_id: "v1" } as Record<string, unknown> | null,
  attempts: 0,
  existing: null as Record<string, unknown> | null,
  jcError: null as { code: string } | null,
  calls: [] as string[],
};

vi.mock("next/headers", () => ({
  headers: () => new Map([["x-forwarded-for", "203.0.113.7"]]),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/security/turnstile", () => ({
  verifyTurnstileToken: vi.fn(async () => state.captchaOk),
}));
vi.mock("@/lib/queue/enqueue", () => ({
  enqueueRun: vi.fn(async () => {
    state.calls.push("enqueue");
    return { id: "run" };
  }),
}));

function query(table: string) {
  let op = "select";
  const builder: Record<string, unknown> = {};
  const chain = () => builder;
  Object.assign(builder, {
    select: chain,
    eq: chain,
    gte: chain,
    ilike: chain,
    insert: (row: unknown) => {
      op = "insert";
      state.calls.push(`insert:${table}`);
      void row;
      return builder;
    },
    delete: () => {
      op = "delete";
      state.calls.push(`delete:${table}`);
      return builder;
    },
    single: async () => ({ data: { id: "doc-1" }, error: null }),
    maybeSingle: async () => {
      if (table === "jobs") return { data: state.job };
      if (table === "job_candidates") return { data: state.existing };
      return { data: null };
    },
    then: (resolve: (value: unknown) => void) => {
      if (table === "public_cv_submission_attempts" && op === "select")
        return resolve({ count: state.attempts });
      if (table === "job_candidates" && op === "insert") return resolve({ error: state.jcError });
      return resolve({ error: null });
    },
  });
  return builder;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: query,
    storage: {
      from: () => ({
        upload: async () => {
          state.calls.push("upload");
          return { error: null };
        },
        remove: async () => {
          state.calls.push("remove");
          return { error: null };
        },
      }),
    },
  }),
}));

import { submitPublicCVAction } from "@/lib/actions/public-cv";

function form(overrides: Record<string, string | File | null> = {}) {
  const data = new FormData();
  const values: Record<string, string | File | null> = {
    slug: "auxiliar-bodega",
    email: " Ana@Correo.co ",
    consent: "on",
    "cf-turnstile-response": "token",
    cv: new File(["%PDF-1.4"], "cv.pdf", { type: "application/pdf" }),
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) if (value !== null) data.set(key, value);
  return data;
}

beforeEach(() => {
  Object.assign(state, {
    captchaOk: true,
    job: { id: "job-1", current_profile_version_id: "v1" },
    attempts: 0,
    existing: null,
    jcError: null,
    calls: [],
  });
});

describe("envío de hoja de vida sin cuenta", () => {
  it("registra el CV, lo asocia a la oferta y lo encola", async () => {
    expect(await submitPublicCVAction(form())).toEqual({ success: true });
    expect(state.calls).toEqual([
      "insert:public_cv_submission_attempts",
      "upload",
      "insert:candidate_documents",
      "insert:job_candidates",
      "enqueue",
    ]);
  });

  it("exige la autorización de datos y un archivo permitido sin tocar el almacenamiento", async () => {
    expect(await submitPublicCVAction(form({ consent: null }))).toHaveProperty("error");
    const exe = new File(["x"], "cv.exe", { type: "application/x-msdownload" });
    expect(await submitPublicCVAction(form({ cv: exe }))).toHaveProperty("error");
    expect(state.calls).toEqual([]);
  });

  it("rechaza un captcha inválido antes de consultar la base", async () => {
    state.captchaOk = false;
    expect(await submitPublicCVAction(form())).toHaveProperty("error");
    expect(state.calls).toEqual([]);
  });

  it("solo acepta ofertas activas creadas con IA", async () => {
    state.job = { id: "job-1", current_profile_version_id: null };
    expect(await submitPublicCVAction(form())).toEqual({
      error: "Esta oferta no recibe hojas de vida por este medio.",
    });
    expect(state.calls).not.toContain("upload");
  });

  it("limita los envíos por IP", async () => {
    state.attempts = 5;
    const result = await submitPublicCVAction(form());
    expect(result).toHaveProperty("error");
    expect(state.calls).not.toContain("upload");
  });

  it("no acepta dos CVs con el mismo email para la misma oferta", async () => {
    state.existing = { id: "jc-1" };
    expect(await submitPublicCVAction(form())).toHaveProperty("error");
    expect(state.calls).not.toContain("upload");
  });

  it("si pierde la carrera contra otro envío, limpia el documento y el archivo", async () => {
    state.jcError = { code: "23505" };
    const result = await submitPublicCVAction(form());
    expect(result).toHaveProperty("error");
    expect(state.calls).toContain("delete:candidate_documents");
    expect(state.calls).toContain("remove");
    expect(state.calls).not.toContain("enqueue");
  });
});
