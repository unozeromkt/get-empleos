import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import ResetPasswordForm from "./reset-password-form";

export const metadata: Metadata = { title: "Restablecer contraseña | GetEmpleos" };

export default async function ResetPasswordPage({ searchParams }: {
  searchParams: { code?: string };
}) {
  // Compatibilidad con enlaces anteriores que llegaban directamente aquí.
  if (searchParams.code) {
    const params = new URLSearchParams({ code: searchParams.code, next: "/auth/reset-password" });
    redirect(`/auth/callback?${params}`);
  }
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/auth/forgot-password?error=expired");
  return <ResetPasswordForm />;
}
