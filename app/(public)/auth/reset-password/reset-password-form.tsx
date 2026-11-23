"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { resetPasswordAction } from "@/lib/actions/auth";

export default function ResetPasswordForm() {
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const confirmRef = useRef<HTMLInputElement>(null);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (form.get("password") !== form.get("confirm")) {
      setError("Las contraseñas no coinciden.");
      confirmRef.current?.focus();
      return;
    }
    setError("");
    setLoading(true);
    try {
      const result = await resetPasswordAction(form);
      if (result.error) setError(result.error);
      else setSuccess(true);
    } catch {
      setError("No se pudo guardar la contraseña. Intenta de nuevo.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="min-h-screen bg-brand-light flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <Link href="/" className="inline-block font-display text-xl font-bold text-brand-navy mb-6">
            Get<span className="text-brand-blue">Empleos</span>
          </Link>
          <h1 className="font-display text-2xl font-bold text-brand-navy">Restablecer contraseña</h1>
        </div>
        <div className="bg-white rounded-2xl p-8 border border-gray-100 shadow-sm">
          {success ? (
            <div>
              <p role="status" className="text-brand-navy mb-6">Tu contraseña se actualizó. Ya puedes iniciar sesión con ella.</p>
              <Button asChild className="w-full min-h-12 bg-brand-blue text-white"><Link href="/auth/login">Iniciar sesión</Link></Button>
            </div>
          ) : (
            <form method="post" onSubmit={handleSubmit} className="space-y-5" aria-busy={loading}>
              {error && <p id="password-error" role="alert" className="text-red-700 bg-red-50 rounded-xl p-3 text-sm">{error}</p>}
              <div>
                <label htmlFor="password" className="block text-sm font-medium mb-1.5">Nueva contraseña</label>
                <p id="password-hint" className="text-sm text-gray-600 mb-2">Usa al menos 8 caracteres.</p>
                <div className="relative">
                  <Input id="password" name="password" type={visible ? "text" : "password"} autoComplete="new-password" required minLength={8} aria-describedby="password-hint" className="min-h-12 text-base pr-14 border-gray-500" onChange={() => setError("")} />
                  <button type="button" onClick={() => setVisible(!visible)} aria-label={visible ? "Ocultar contraseña" : "Mostrar contraseña"} aria-pressed={visible} className="absolute right-0 top-0 min-h-12 min-w-12 flex items-center justify-center rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-blue">
                    {visible ? <EyeOff aria-hidden="true" className="w-5 h-5" /> : <Eye aria-hidden="true" className="w-5 h-5" />}
                  </button>
                </div>
              </div>
              <div>
                <label htmlFor="confirm" className="block text-sm font-medium mb-1.5">Confirmar contraseña</label>
                <Input ref={confirmRef} id="confirm" name="confirm" type={visible ? "text" : "password"} autoComplete="new-password" required minLength={8} aria-invalid={error === "Las contraseñas no coinciden." || undefined} aria-describedby={error ? "password-error" : undefined} onChange={() => setError("")} className="min-h-12 text-base border-gray-500" />
              </div>
              <Button type="submit" disabled={loading} className="w-full min-h-12 bg-brand-blue text-white">{loading ? "Guardando…" : "Guardar contraseña"}</Button>
            </form>
          )}
        </div>
      </div>
    </main>
  );
}
