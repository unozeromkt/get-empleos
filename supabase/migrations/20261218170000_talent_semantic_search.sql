-- ============================================================
-- Búsqueda de talento híbrida: palabras + significado (pgvector)
--
--   1. Extensión vector
--   2. candidate_embedding_text()      — texto a vectorizar, derivado del perfil
--   3. Columnas de embedding en candidate_search_index + trigger que las marca
--      como desactualizadas cuando el perfil cambia
--   4. pending_candidate_embeddings()  — lo que el worker debe vectorizar
--   5. search_query_embeddings         — caché del vector de cada consulta
--   6. talent_search_recall()          — recall híbrido (RRF léxico + semántico)
--   7. Backfill: recalcula el texto de todas las filas ya indexadas
--
-- El resumen indexable NO lo escribe un LLM: se deriva del perfil canónico, que
-- ya es un resumen verificado (lo confirmado por la persona manda sobre lo
-- inferido). Así no hay una segunda llamada por CV ni riesgo de que el resumen
-- invente datos.
--
-- Nombre, contacto, empresa e institución educativa quedan FUERA del texto
-- (spec §29): el significado se calcula sobre lo que la persona sabe hacer.
--
-- Sin embeddings (IA apagada, worker atrasado) todo sigue funcionando: el
-- recall degrada a la señal léxica de siempre.
-- ============================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;

-- ============================================================
-- 2. candidate_embedding_text
-- ============================================================
CREATE OR REPLACE FUNCTION public.candidate_embedding_text(prof jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT left(concat_ws(E'\n',
    'Perfil: ' || NULLIF(btrim(prof->>'headline'), ''),
    'Resumen: ' || NULLIF(btrim(prof->>'professional_summary'), ''),

    'Cargos: ' || (
      SELECT string_agg(DISTINCT btrim(e->>'title'), ', ')
      FROM jsonb_array_elements(COALESCE(prof->'experience', '[]'::jsonb)) e
      WHERE btrim(COALESCE(e->>'title', '')) <> ''
    ),

    -- Funciones por cargo: aquí está la mayoría del significado de un CV
    -- operativo ("recibo y despacho de mercancía" ≈ "auxiliar de bodega")
    'Experiencia: ' || (
      SELECT string_agg(item, ' | ')
      FROM (
        SELECT concat_ws(': ',
                 NULLIF(btrim(e->>'title'), ''),
                 (SELECT string_agg(r, '; ')
                    FROM (SELECT r
                            FROM jsonb_array_elements_text(COALESCE(e->'responsibilities', '[]'::jsonb)) r
                           LIMIT 6) rr)
               ) AS item
        FROM jsonb_array_elements(COALESCE(prof->'experience', '[]'::jsonb)) e
        LIMIT 8
      ) x
      WHERE btrim(item) <> ''
    ),

    'Habilidades: ' || (
      SELECT string_agg(DISTINCT COALESCE(NULLIF(btrim(s->>'canonical_name'), ''), btrim(s->>'raw_name')), ', ')
      FROM jsonb_array_elements(COALESCE(prof->'skills', '[]'::jsonb)) s
      WHERE COALESCE(s->>'canonical_name', s->>'raw_name') IS NOT NULL
    ),

    -- Título y área, nunca la institución (spec §29)
    'Estudios: ' || (
      SELECT string_agg(DISTINCT x, ', ')
      FROM jsonb_array_elements(COALESCE(prof->'education', '[]'::jsonb)) ed,
           LATERAL unnest(ARRAY[ed->>'degree', ed->>'field']) AS u(x)
      WHERE btrim(COALESCE(x, '')) <> ''
    ),

    'Certificaciones: ' || (
      SELECT string_agg(DISTINCT btrim(c->>'name'), ', ')
      FROM jsonb_array_elements(COALESCE(prof->'certifications', '[]'::jsonb)) c
      WHERE btrim(COALESCE(c->>'name', '')) <> ''
    ),

    'Idiomas: ' || (
      SELECT string_agg(DISTINCT btrim(l->>'language'), ', ')
      FROM jsonb_array_elements(COALESCE(prof->'languages', '[]'::jsonb)) l
      WHERE btrim(COALESCE(l->>'language', '')) <> ''
    )
  ), 8000);
$$;

-- ============================================================
-- 3. Columnas y trigger
--
-- `embedding_text_hash` cambia cuando cambia el perfil; `embedded_hash` es el
-- hash del texto que se vectorizó. Si difieren, el vector está desactualizado
-- y el worker lo rehace. El vector viejo se conserva mientras tanto: un vector
-- de la versión anterior del perfil es mejor señal que ninguna.
--
-- Vector sin dimensión fija: el modelo es configurable (AI_EMBEDDING_MODEL) y
-- la búsqueda solo compara vectores del mismo `embedding_model`.
-- ============================================================
ALTER TABLE public.candidate_search_index
  ADD COLUMN IF NOT EXISTS embedding_text      text,
  ADD COLUMN IF NOT EXISTS embedding_text_hash text,
  ADD COLUMN IF NOT EXISTS embedding           extensions.vector,
  ADD COLUMN IF NOT EXISTS embedding_model     text,
  ADD COLUMN IF NOT EXISTS embedded_hash       text,
  ADD COLUMN IF NOT EXISTS embedded_at         timestamptz;

CREATE OR REPLACE FUNCTION public.trg_candidate_search_embedding_text()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  prof jsonb;
BEGIN
  SELECT COALESCE(v.confirmed_profile, v.ai_profile)
    INTO prof
    FROM public.candidate_profile_versions v
   WHERE v.id = NEW.profile_version_id;

  NEW.embedding_text := NULLIF(public.candidate_embedding_text(prof), '');
  NEW.embedding_text_hash := md5(COALESCE(NEW.embedding_text, ''));
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Igual que el índice léxico: el embedding nunca rompe la escritura
  RAISE WARNING 'candidate_search_index: no se pudo derivar el texto semántico de %', NEW.profile_version_id;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_candidate_search_embedding_text ON public.candidate_search_index;

-- Solo cuando cambia el contenido del índice, no cuando el worker guarda el
-- vector (eso tocaría embedding/embedded_hash, que no están en la lista)
CREATE TRIGGER trg_candidate_search_embedding_text
  BEFORE INSERT OR UPDATE OF
    headline, skills, job_titles, languages, certifications, education_fields, searchable, updated_at
  ON public.candidate_search_index
  FOR EACH ROW EXECUTE FUNCTION public.trg_candidate_search_embedding_text();

CREATE INDEX IF NOT EXISTS candidate_search_embedding_pending_idx
  ON public.candidate_search_index (updated_at)
  WHERE embedding_text IS NOT NULL
    AND embedded_hash IS DISTINCT FROM embedding_text_hash;

-- ============================================================
-- 4. pending_candidate_embeddings — trabajo del worker
--
-- Sin ANN index a propósito: el recall compara contra todos los perfiles que
-- pasan los filtros de ciudad y años, y con decenas de miles de filas eso sigue
-- siendo milisegundos. Un HNSW con filtros devuelve resultados incompletos, que
-- es justo el fallo que un buscador de talento no se puede permitir.
-- ============================================================
CREATE OR REPLACE FUNCTION public.pending_candidate_embeddings(
  p_model text,
  p_limit int DEFAULT 32
)
RETURNS TABLE (profile_version_id uuid, embedding_text text, embedding_text_hash text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT csi.profile_version_id, csi.embedding_text, csi.embedding_text_hash
  FROM public.candidate_search_index csi
  WHERE csi.embedding_text IS NOT NULL
    AND (csi.embedded_hash IS DISTINCT FROM csi.embedding_text_hash
         OR csi.embedding_model IS DISTINCT FROM p_model)
  ORDER BY csi.updated_at DESC
  LIMIT COALESCE(p_limit, 32);
$$;

REVOKE ALL ON FUNCTION public.pending_candidate_embeddings(text, int) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pending_candidate_embeddings(text, int) TO service_role;

-- ============================================================
-- 5. search_query_embeddings — caché por texto de consulta
--
-- Editar un chip rehace la búsqueda sin LLM; con esta caché tampoco repite la
-- llamada de embeddings si el texto ya se vectorizó antes.
-- ============================================================
CREATE TABLE IF NOT EXISTS public.search_query_embeddings (
  text_hash  text        NOT NULL,
  model      text        NOT NULL,
  embedding  extensions.vector NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (text_hash, model)
);

ALTER TABLE public.search_query_embeddings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "search_query_embeddings_admin_all" ON public.search_query_embeddings;
CREATE POLICY "search_query_embeddings_admin_all" ON public.search_query_embeddings
  FOR ALL
  USING ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  WITH CHECK ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

-- ============================================================
-- 6. talent_search_recall — híbrido
--
-- Dos listas ordenadas — coincidencia de palabras y cercanía de significado —
-- combinadas con Reciprocal Rank Fusion (k = 60). RRF no necesita calibrar
-- escalas: un ts_rank y una similitud coseno no son comparables entre sí, sus
-- posiciones sí.
--
-- Quien no aparece en ninguna lista sigue entrando (score 0) mientras quepa en
-- el límite: con una base pequeña se puntúa a todo el mundo, como antes.
-- ============================================================
DROP FUNCTION IF EXISTS public.talent_search_recall(text[], text, numeric, int);

CREATE OR REPLACE FUNCTION public.talent_search_recall(
  p_terms           text[]            DEFAULT '{}',
  p_city            text              DEFAULT NULL,
  p_min_years       numeric           DEFAULT NULL,
  p_limit           int               DEFAULT 400,
  p_query_embedding extensions.vector DEFAULT NULL,
  p_embedding_model text              DEFAULT NULL
)
RETURNS TABLE (profile_version_id uuid, lexical_score numeric, semantic_similarity numeric)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  -- TODAS las referencias van cualificadas a propósito: los nombres de
  -- RETURNS TABLE son parámetros de salida visibles dentro del cuerpo.
  WITH norm AS (
    SELECT COALESCE(
             array_agg(public.search_normalize(t)) FILTER (WHERE btrim(COALESCE(t, '')) <> ''),
             '{}'
           ) AS terms
    FROM unnest(COALESCE(p_terms, '{}')) AS u(t)
  ),
  base AS (
    SELECT
      csi.profile_version_id AS version_id,
      csi.total_years        AS years,
      (
        (SELECT count(*) FROM unnest(n.terms) AS a(q)
          WHERE EXISTS (SELECT 1 FROM unnest(csi.skills) AS b(s) WHERE b.s LIKE '%' || a.q || '%'))::numeric * 2
        + (SELECT count(*) FROM unnest(n.terms) AS a(q)
            WHERE EXISTS (SELECT 1 FROM unnest(csi.job_titles) AS b(jt) WHERE b.jt LIKE '%' || a.q || '%'))::numeric
        + COALESCE(
            (SELECT max(ts_rank(csi.searchable, plainto_tsquery('spanish', a.q)))
               FROM unnest(n.terms) AS a(q)),
            0
          )::numeric * 4
      ) AS lex,
      CASE
        WHEN p_query_embedding IS NOT NULL
         AND csi.embedding IS NOT NULL
         AND csi.embedding_model IS NOT DISTINCT FROM p_embedding_model
        THEN (1 - (csi.embedding OPERATOR(extensions.<=>) p_query_embedding))::numeric
      END AS sim
    FROM public.candidate_search_index csi, norm n
    WHERE (p_city IS NULL OR btrim(p_city) = ''
      OR btrim(split_part(csi.city_norm, ',', 1)) =
         btrim(split_part(public.search_normalize(p_city), ',', 1)))
      AND (p_min_years IS NULL OR csi.total_years IS NULL OR csi.total_years >= p_min_years)
  ),
  ranked AS (
    SELECT
      b.*,
      CASE WHEN b.lex > 0
        THEN rank() OVER (ORDER BY b.lex DESC) END AS lex_rank,
      CASE WHEN b.sim IS NOT NULL
        THEN rank() OVER (ORDER BY b.sim DESC NULLS LAST) END AS sem_rank
    FROM base b
  )
  SELECT r.version_id, r.lex, round(r.sim, 4)
  FROM ranked r
  ORDER BY
    COALESCE(1.0 / (60 + r.lex_rank), 0) + COALESCE(1.0 / (60 + r.sem_rank), 0) DESC,
    r.years DESC NULLS LAST
  LIMIT COALESCE(p_limit, 400);
$$;

REVOKE ALL ON FUNCTION public.talent_search_recall(text[], text, numeric, int, extensions.vector, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.talent_search_recall(text[], text, numeric, int, extensions.vector, text) TO authenticated;

-- ============================================================
-- 7. Backfill: dispara el trigger sobre las filas existentes. El worker
--    vectoriza después, en lotes, sin intervención.
-- ============================================================
UPDATE public.candidate_search_index SET updated_at = updated_at;

COMMIT;
