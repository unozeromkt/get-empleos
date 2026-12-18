"use client";

import { useState } from "react";
import { Check, Link2 } from "lucide-react";

/** Copia el enlace público de la oferta para compartirlo con candidatos. */
export function CopyJobLinkButton({ slug }: { slug: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    const url = `${window.location.origin}/jobs/${slug}`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // Fallback for browsers that block the async clipboard API.
      window.prompt("Copia el enlace público de la oferta:", url);
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  const label = copied ? "Enlace copiado" : "Copiar enlace público";
  return (
    <button
      type="button"
      onClick={copy}
      className={`p-1.5 rounded-lg transition-colors ${
        copied
          ? "text-brand-green bg-brand-green/10"
          : "text-gray-400 hover:text-brand-blue hover:bg-brand-blue/10"
      }`}
      title={label}
      aria-label={label}
    >
      {copied ? <Check className="w-4 h-4" /> : <Link2 className="w-4 h-4" />}
      <span className="sr-only" aria-live="polite">
        {copied ? "Enlace copiado" : ""}
      </span>
    </button>
  );
}
