"use client";

import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, CheckCircle2, FileText, Upload } from "lucide-react";

import { Turnstile } from "@/components/shared/Turnstile";
import { Button } from "@/components/ui/button";
import { submitPublicCVAction } from "@/lib/actions/public-cv";
import { PUBLIC_CV_MAX_BYTES, publicCvEmailSchema } from "@/lib/validations/public-cv";

const ACCEPT =
  ".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const ALLOWED_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

export function PublicCVForm({ slug, jobTitle }: { slug: string; jobTitle: string }) {
  const [step, setStep] = useState<"email" | "cv" | "done">("email");
  const [email, setEmail] = useState("");
  const [consent, setConsent] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [captchaReset, setCaptchaReset] = useState(0);
  const [error, setError] = useState("");
  const [isPending, startTransition] = useTransition();
  const fileInput = useRef<HTMLInputElement>(null);

  function continueToCV(e: React.FormEvent) {
    e.preventDefault();
    const parsed = publicCvEmailSchema.safeParse(email);
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? "Email no válido.");
    if (!consent) return setError("Debes autorizar el tratamiento de tus datos para continuar.");
    setEmail(parsed.data);
    setError("");
    setStep("cv");
  }

  function pickFile(selected: File | null) {
    setError("");
    if (!selected) return setFile(null);
    if (!ALLOWED_TYPES.has(selected.type)) {
      setFile(null);
      return setError("La hoja de vida debe ser PDF o Word (.docx).");
    }
    if (selected.size > PUBLIC_CV_MAX_BYTES) {
      setFile(null);
      return setError("El archivo supera los 4 MB.");
    }
    setFile(selected);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return setError("Selecciona tu hoja de vida.");
    if (!token) return setError("Completa la verificación anti-robots.");

    const formData = new FormData();
    formData.set("slug", slug);
    formData.set("email", email);
    formData.set("consent", "on");
    formData.set("cv", file);
    formData.set("cf-turnstile-response", token);

    startTransition(async () => {
      const result = await submitPublicCVAction(formData);
      if ("error" in result) {
        setError(result.error);
        // El token de Turnstile es de un solo uso.
        setCaptchaReset((n) => n + 1);
        return;
      }
      setStep("done");
    });
  }

  if (step === "done") {
    return (
      <div className="text-center py-6" role="status">
        <CheckCircle2 className="w-12 h-12 text-brand-green mx-auto mb-3" />
        <h2 className="font-display text-xl font-bold text-brand-navy">¡Recibimos tu hoja de vida!</h2>
        <p className="text-sm text-gray-600 mt-2 max-w-md mx-auto">
          Tu CV quedó registrado para <span className="font-medium">{jobTitle}</span>. Si tu perfil
          avanza en el proceso, te contactaremos a <span className="font-medium">{email}</span>.
        </p>
        <Link href="/jobs" className="inline-block mt-6">
          <Button variant="outline">Ver más ofertas</Button>
        </Link>
      </div>
    );
  }

  return (
    <div>
      <ol className="flex items-center gap-2 text-xs font-medium mb-6" aria-label="Pasos">
        <li className={step === "email" ? "text-brand-blue" : "text-gray-500"}>1. Tu email</li>
        <li aria-hidden className="text-gray-300">›</li>
        <li className={step === "cv" ? "text-brand-blue" : "text-gray-500"}>2. Tu hoja de vida</li>
      </ol>

      {step === "email" ? (
        <form onSubmit={continueToCV} className="space-y-4" noValidate>
          <div>
            <label htmlFor="public-cv-email" className="block text-sm font-medium text-brand-navy mb-1.5">
              Email
            </label>
            <input
              id="public-cv-email"
              type="email"
              autoComplete="email"
              inputMode="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-xl border border-gray-200 px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/30 focus:border-brand-blue"
              placeholder="tu@email.com"
            />
          </div>

          <label className="flex items-start gap-2.5 text-xs text-gray-600 leading-relaxed">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-brand-blue"
            />
            <span>
              Autorizo a Get Company a tratar mis datos personales y mi hoja de vida para procesos de
              selección, de acuerdo con la{" "}
              <Link href="/privacidad" className="text-brand-blue hover:underline" target="_blank">
                Política de privacidad
              </Link>{" "}
              y la Ley 1581 de 2012.
            </span>
          </label>

          {error && <ErrorMessage text={error} />}

          <Button type="submit" className="w-full bg-brand-blue hover:bg-brand-blue/90 text-white font-semibold">
            Continuar
            <ArrowRight className="w-4 h-4 ml-2" />
          </Button>
        </form>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-gray-600">
            Enviando como <span className="font-medium text-brand-navy">{email}</span>{" "}
            <button
              type="button"
              onClick={() => {
                setStep("email");
                setError("");
              }}
              className="text-brand-blue hover:underline text-xs"
            >
              Cambiar
            </button>
          </p>

          <div>
            <label htmlFor="public-cv-file" className="block text-sm font-medium text-brand-navy mb-1.5">
              Hoja de vida (PDF o Word, máx. 4 MB)
            </label>
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              className="w-full rounded-2xl border-2 border-dashed border-gray-200 hover:border-brand-blue/50 bg-gray-50 px-4 py-6 text-center transition-colors"
            >
              {file ? (
                <span className="flex items-center justify-center gap-2 text-sm text-brand-navy">
                  <FileText className="w-5 h-5 text-brand-blue shrink-0" />
                  <span className="truncate">{file.name}</span>
                </span>
              ) : (
                <span className="flex flex-col items-center gap-1.5 text-sm text-gray-500">
                  <Upload className="w-6 h-6 text-gray-400" />
                  Selecciona tu archivo
                </span>
              )}
            </button>
            <input
              id="public-cv-file"
              ref={fileInput}
              type="file"
              accept={ACCEPT}
              className="sr-only"
              onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
            />
          </div>

          <Turnstile onToken={setToken} resetKey={captchaReset} />

          {error && <ErrorMessage text={error} />}

          <Button
            type="submit"
            disabled={isPending || !file || !token}
            className="w-full bg-brand-blue hover:bg-brand-blue/90 text-white font-semibold"
          >
            {isPending ? "Enviando…" : "Enviar hoja de vida"}
          </Button>
        </form>
      )}
    </div>
  );
}

function ErrorMessage({ text }: { text: string }) {
  return (
    <p role="alert" className="flex items-start gap-2 text-sm text-red-700 bg-red-50 rounded-xl px-3 py-2">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
      {text}
    </p>
  );
}
