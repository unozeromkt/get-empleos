import { describe, expect, it } from "vitest";
import { safeRedirectPath } from "./redirect";

describe("authentication redirects", () => {
  it.each([null, "https://example.com", "//example.com", "/\\example.com", "javascript:alert(1)", "/\n/example.com"])("rejects unsafe target %s", (value) => {
    expect(safeRedirectPath(value)).toBe("/dashboard");
  });
  it("preserves internal destinations and recovery", () => {
    expect(safeRedirectPath("/jobs/oferta/apply?source=email")).toBe("/jobs/oferta/apply?source=email");
    expect(safeRedirectPath("/auth/reset-password")).toBe("/auth/reset-password");
  });
});
