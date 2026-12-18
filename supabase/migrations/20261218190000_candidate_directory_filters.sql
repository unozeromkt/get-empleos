-- ============================================================
-- Filtros rápidos de la base de hojas de vida: ciudad, género, edad y nivel
--
--   1. candidate_document_attributes      — datos DECLARADOS en el CV de quien
--                                           no tiene cuenta
--   2. pending_document_attributes()      — trabajo del worker
--   3. candidate_directory (vista)        — expone ciudad, género, edad y nivel
--                                           para ambas capas
--   4. candidate_directory_cities()       — opciones del filtro de ciudad
--
-- POR QUÉ UNA TABLA APARTE y no el perfil canónico: el perfil canónico alimenta
-- el motor de puntaje y el buscador con IA, y la spec §29 prohíbe que edad y
-- género influyan en ellos. Aquí viven fuera de ese camino: sirven para
-- organizar el listado de /admin/candidates y nada más. La extracción del
-- perfil canónico sigue sin leerlos.
--
-- Solo se guarda lo que el CV DECLARA ("Sexo: F", "Fecha de nacimiento: …").
-- Nada se deduce del nombre, la foto ni la redacción; sin dato → NULL.
-- ============================================================

BEGIN;

-- ============================================================
-- 1. candidate_document_attributes
-- ============================================================
CREATE TABLE IF NOT EXISTS public.candidate_document_attributes (
  document_id          uuid PRIMARY KEY
                       REFERENCES public.candidate_documents(id) ON DELETE CASCADE,

  declared_birth_date  date,
  -- "Edad: 34 años" sin fecha de nacimiento. Se proyecta al presente con la
  -- fecha en que se cargó el CV.
  declared_age         int  CHECK (declared_age IS NULL OR declared_age BETWEEN 14 AND 99),
  declared_gender      text CHECK (declared_gender IN ('masculino', 'femenino', 'otro')),
  -- Máximo nivel educativo alcanzado (mismo catálogo que candidates)
  education_level      text CHECK (education_level IN (
                         'bachiller', 'tecnico', 'tecnologo', 'profesional',
                         'especialista', 'maestria', 'doctorado')),

  -- Auditoría y reintentos
  attempts             int  NOT NULL DEFAULT 1,
  error_code           text,
  model_name           text,
  prompt_version       text,
  cost_usd             numeric,
  extracted_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS candidate_document_attributes_extracted_idx
  ON public.candidate_document_attributes (extracted_at);

ALTER TABLE public.candidate_document_attributes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "candidate_document_attributes_admin_read" ON public.candidate_document_attributes;
CREATE POLICY "candidate_document_attributes_admin_read" ON public.candidate_document_attributes
  FOR SELECT
  USING ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
-- Escribe solo el worker (service_role, que no pasa por RLS)

-- ============================================================
-- 2. pending_document_attributes
--
-- CV vigentes sin cuenta, con texto, sin atributos todavía o con un fallo
-- reintentable (máximo 3 intentos).
-- ============================================================
CREATE OR REPLACE FUNCTION public.pending_document_attributes(p_limit int DEFAULT 4)
RETURNS TABLE (document_id uuid, extracted_text text, attempts int)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT d.id, d.extracted_text, COALESCE(a.attempts, 0)
  FROM public.candidate_documents d
  LEFT JOIN public.candidate_document_attributes a ON a.document_id = d.id
  WHERE d.candidate_id IS NULL
    AND d.is_current
    AND d.extracted_text IS NOT NULL
    AND (a.document_id IS NULL OR (a.error_code IS NOT NULL AND a.attempts < 3))
  ORDER BY d.created_at DESC
  LIMIT COALESCE(p_limit, 4);
$$;

REVOKE ALL ON FUNCTION public.pending_document_attributes(int) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pending_document_attributes(int) TO service_role;

-- ============================================================
-- 3. candidate_directory — se recrea añadiendo columnas AL FINAL
--    (CREATE OR REPLACE VIEW no permite reordenarlas)
--
-- `city` de la capa con cuenta pasa de NULL a profiles.city.
-- `city_key`: primer componente normalizado ("Medellín, Antioquia" → "medellin")
-- para que el filtro agrupe las variantes de una misma ciudad.
-- ============================================================
CREATE OR REPLACE VIEW public.candidate_directory
WITH (security_invoker = true) AS

-- ── Capa 1: candidatos con cuenta — datos que la persona declaró ──
SELECT
  'registered'::text                      AS tier,
  c.id::text                              AS key_id,
  c.id                                    AS candidate_id,
  cd.id                                   AS document_id,
  COALESCE(NULLIF(btrim(p.full_name), ''), 'Sin nombre') AS name,
  p.email                                 AS email,
  NULL::text                              AS filename,
  c.career                                AS headline,
  c.years_experience::numeric             AS years,
  NULLIF(btrim(p.city), '')               AS city,
  (c.cv_url IS NOT NULL)                  AS has_cv,
  NULL::text                              AS doc_status,
  p.created_at                            AS created_at,
  p.avatar_url                            AS avatar_url,
  NULL::uuid                              AS job_id,
  NULL::uuid                              AS job_candidate_id,
  (SELECT count(*) FROM public.applications a WHERE a.candidate_id = c.id) AS applications,
  NULLIF(btrim(split_part(public.search_normalize(p.city), ',', 1)), '') AS city_key,
  -- 'prefiero_no_decir' cuenta como no declarado
  CASE WHEN c.gender IN ('masculino', 'femenino', 'otro') THEN c.gender END AS gender,
  CASE WHEN c.birth_date IS NOT NULL
       THEN date_part('year', age(c.birth_date))::int END AS age,
  c.education_level                       AS education_level

FROM public.candidates c
JOIN public.profiles p ON p.id = c.id
LEFT JOIN LATERAL (
  SELECT d.id
  FROM public.candidate_documents d
  WHERE d.candidate_id = c.id AND d.is_current
  ORDER BY d.created_at DESC
  LIMIT 1
) cd ON true

UNION ALL

-- ── Capa 2: hojas de vida sin cuenta — datos declarados en el CV ──
SELECT
  'cv'::text,
  d.id::text,
  NULL::uuid,
  d.id,
  COALESCE(
    NULLIF(btrim(pv.prof -> 'contact' ->> 'full_name'), ''),
    NULLIF(btrim(jc.display_name), ''),
    d.original_filename,
    'Hoja de vida'
  ),
  pv.prof -> 'contact' ->> 'email',
  d.original_filename,
  pv.prof ->> 'headline',
  CASE
    WHEN pv.prof ->> 'total_years_experience' ~ '^[0-9]+(\.[0-9]+)?$'
    THEN (pv.prof ->> 'total_years_experience')::numeric
    ELSE NULL
  END,
  NULLIF(btrim(pv.prof -> 'contact' ->> 'city'), ''),
  true,
  d.status,
  d.created_at,
  NULL::text,
  jc.job_id,
  jc.id,
  0::bigint,
  NULLIF(btrim(split_part(public.search_normalize(pv.prof -> 'contact' ->> 'city'), ',', 1)), ''),
  attr.declared_gender,
  -- Fecha de nacimiento si la declara; si solo declara la edad, se proyecta
  -- desde el día en que se cargó el CV
  COALESCE(
    date_part('year', age(attr.declared_birth_date))::int,
    attr.declared_age + date_part('year', age(d.created_at))::int
  ),
  attr.education_level
FROM public.candidate_documents d
LEFT JOIN LATERAL (
  SELECT COALESCE(v.confirmed_profile, v.ai_profile) AS prof
  FROM public.candidate_profile_versions v
  WHERE v.source_document_id = d.id AND v.is_current
  ORDER BY v.created_at DESC
  LIMIT 1
) pv ON true
LEFT JOIN LATERAL (
  SELECT j.id, j.job_id, j.display_name
  FROM public.job_candidates j
  WHERE j.document_id = d.id
  ORDER BY j.created_at DESC
  LIMIT 1
) jc ON true
LEFT JOIN public.candidate_document_attributes attr
  ON attr.document_id = d.id AND attr.error_code IS NULL
WHERE d.candidate_id IS NULL AND d.is_current;

GRANT SELECT ON public.candidate_directory TO authenticated;

-- ============================================================
-- 4. candidate_directory_cities — opciones del filtro
--
-- Una etiqueta por ciudad (la escritura más frecuente de su primer
-- componente) con su total. SECURITY INVOKER: la RLS de admin aplica.
-- ============================================================
CREATE OR REPLACE FUNCTION public.candidate_directory_cities()
RETURNS TABLE (city_key text, label text, total bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT
    cd.city_key,
    mode() WITHIN GROUP (ORDER BY btrim(split_part(cd.city, ',', 1))),
    count(*)
  FROM public.candidate_directory cd
  WHERE cd.city_key IS NOT NULL
  GROUP BY cd.city_key
  ORDER BY count(*) DESC, cd.city_key;
$$;

REVOKE ALL ON FUNCTION public.candidate_directory_cities() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.candidate_directory_cities() TO authenticated;

COMMIT;
