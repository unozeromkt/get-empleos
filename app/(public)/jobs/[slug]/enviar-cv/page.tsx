import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronRight } from "lucide-react";

import { PublicCVForm } from "@/components/jobs/PublicCVForm";
import { Footer } from "@/components/layout/Footer";
import { Navbar } from "@/components/layout/Navbar";
import { createClient } from "@/lib/supabase/server";

export const metadata = { title: "Enviar hoja de vida | GetEmpleos" };

/** Envío de hoja de vida sin cuenta, solo para ofertas activas creadas con IA. */
export default async function SendCVPage({ params }: { params: { slug: string } }) {
  const supabase = await createClient();
  const { data: job } = await supabase
    .from("jobs")
    .select("id, slug, title, city, current_profile_version_id")
    .eq("slug", params.slug)
    .eq("status", "active")
    .maybeSingle();

  if (!job?.current_profile_version_id) notFound();

  return (
    <div className="min-h-screen flex flex-col">
      <Navbar />
      <main className="flex-1 bg-brand-light">
        <div className="bg-white border-b border-gray-100">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 py-3 flex items-center gap-1.5 text-xs text-gray-500">
            <Link href="/jobs" className="hover:text-brand-blue transition-colors">Ofertas</Link>
            <ChevronRight className="w-3 h-3" />
            <Link href={`/jobs/${job.slug}`} className="hover:text-brand-blue transition-colors line-clamp-1">
              {job.title as string}
            </Link>
            <ChevronRight className="w-3 h-3" />
            <span className="text-brand-navy font-medium">Enviar hoja de vida</span>
          </div>
        </div>

        <div className="max-w-lg mx-auto px-4 sm:px-6 py-10">
          <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6 sm:p-8">
            <h1 className="font-display text-2xl font-bold text-brand-navy">Envía tu hoja de vida</h1>
            <p className="text-sm text-gray-600 mt-1.5 mb-6">
              Postúlate a <span className="font-medium text-brand-navy">{job.title as string}</span>
              {job.city ? ` en ${job.city as string}` : ""} sin crear una cuenta.
            </p>
            <PublicCVForm slug={job.slug as string} jobTitle={job.title as string} />
          </div>
          <p className="text-xs text-gray-500 text-center mt-4">
            ¿Prefieres hacer seguimiento a tus postulaciones?{" "}
            <Link href="/auth/register" className="text-brand-blue hover:underline">
              Crea una cuenta
            </Link>
          </p>
        </div>
      </main>
      <Footer />
    </div>
  );
}
