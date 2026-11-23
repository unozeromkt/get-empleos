import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ getUser: vi.fn(), updateUser: vi.fn(), signOut: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth }) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
import { resetPasswordAction } from "./auth";

function passwordForm(password = "test-password-123", confirm = password) {
  const data = new FormData();
  data.set("password", password);
  data.set("confirm", confirm);
  return data;
}

describe("password recovery authorization", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    auth.getUser.mockResolvedValue({ data: { user: { id: "test-user" } } });
    auth.updateUser.mockResolvedValue({ error: null });
    auth.signOut.mockResolvedValue({ error: null });
  });

  it("does not update passwords without a verified session", async () => {
    auth.getUser.mockResolvedValue({ data: { user: null } });
    expect(await resetPasswordAction(passwordForm())).toHaveProperty("error");
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it.each([["short", "short"], ["long-password", "different-password"]])("rejects invalid input before updating", async (password, confirm) => {
    expect(await resetPasswordAction(passwordForm(password, confirm))).toHaveProperty("error");
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it("keeps the recovery session when the provider rejects a password", async () => {
    auth.updateUser.mockResolvedValue({ error: { message: "Rejected" } });
    expect(await resetPasswordAction(passwordForm())).toHaveProperty("error");
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it("ends the recovery session after a successful update", async () => {
    expect(await resetPasswordAction(passwordForm())).toEqual({ success: true });
    expect(auth.updateUser).toHaveBeenCalledWith({ password: "test-password-123" });
    expect(auth.signOut).toHaveBeenCalledOnce();
  });
});
