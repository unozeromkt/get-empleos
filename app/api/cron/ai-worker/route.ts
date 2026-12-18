import { NextResponse, type NextRequest } from "next/server";

import { aiConfig } from "@/lib/ai/config";
import { createAdminClient } from "@/lib/supabase/admin";
import { dispatchPendingRuns, isOverDailyBudget } from "@/lib/queue/dispatch";
import { extractPendingDirectoryAttributes } from "@/lib/directory/attributes";
import { embedPendingProfiles } from "@/lib/search/semantic";

/**
 * Worker de la cola de IA.
 *
 * Lo dispara pg_cron desde Supabase cada minuto vía pg_net (migración 011),
 * porque Vercel Hobby solo permite cron diario. Ver plan §6.1.
 *
 * Runtime Node obligatorio: unpdf y mammoth no funcionan en Edge.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Los embeddings solo se calculan si queda margen en la invocación: una
 * extracción de CV puede consumir hasta 50 s y el lote tarda 1-2 s (con un
 * timeout de 15 s). Sin margen, quedan para el minuto siguiente.
 */
const EMBEDDING_SWEEP_DEADLINE_MS = 35_000;

/** Atributos del listado: llamadas cortas (timeout 20 s), en paralelo. */
const ATTRIBUTES_SWEEP_DEADLINE_MS = 25_000;

function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const header = request.headers.get("authorization");
  return header === `Bearer ${secret}`;
}

async function runWorker(request: NextRequest) {
  if (!isAuthorized(request)) {
    // 404 en lugar de 401: no confirmamos la existencia del endpoint a quien
    // no tiene el secreto
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (!aiConfig.enabled) {
    return NextResponse.json({ skipped: true, reason: "AI_DISABLED" });
  }

  const startedAt = Date.now();
  const supabase = createAdminClient();
  const summary = await dispatchPendingRuns(supabase);

  // Vectoriza hojas de vida nuevas o actualizadas para la búsqueda por
  // significado. Va después de la cola para no competir con la extracción.
  const overBudget = await isOverDailyBudget(supabase);

  // Edad, género y nivel declarados en CV sin cuenta, para los filtros del listado
  let attributes = null;
  if (!overBudget && Date.now() - startedAt < ATTRIBUTES_SWEEP_DEADLINE_MS) {
    attributes = await extractPendingDirectoryAttributes(supabase);
  }

  let embeddings = null;
  if (!overBudget && Date.now() - startedAt < EMBEDDING_SWEEP_DEADLINE_MS) {
    embeddings = await embedPendingProfiles(supabase);
  }

  return NextResponse.json({ ...summary, attributes, embeddings });
}

export async function POST(request: NextRequest) {
  return runWorker(request);
}

// GET permitido para poder disparar el worker a mano durante el desarrollo
export async function GET(request: NextRequest) {
  return runWorker(request);
}
