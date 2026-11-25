-- El filtro de ciudad debe incluir ubicaciones como «Medellín, Antioquia,
-- Colombia». Mantiene la RLS de administrador y los criterios de experiencia.
-- El índice usa la misma expresión que el prefiltro de recall.
CREATE INDEX IF NOT EXISTS candidate_search_city_component_idx
  ON public.candidate_search_index (btrim(split_part(city_norm, ',', 1)));

CREATE OR REPLACE FUNCTION public.talent_search_recall(
  p_terms     text[]  DEFAULT '{}',
  p_city      text    DEFAULT NULL,
  p_min_years numeric DEFAULT NULL,
  p_limit     int     DEFAULT 400
)
RETURNS TABLE (profile_version_id uuid, lexical_score numeric)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  -- TODAS las referencias van cualificadas a propósito: los nombres de
  -- RETURNS TABLE son parámetros de salida visibles dentro del cuerpo, y una
  -- referencia suelta a `profile_version_id` o `lexical_score` sería ambigua.
  WITH norm AS (
    SELECT COALESCE(
             array_agg(public.search_normalize(t)) FILTER (WHERE btrim(COALESCE(t, '')) <> ''),
             '{}'
           ) AS terms
    FROM unnest(COALESCE(p_terms, '{}')) AS u(t)
  ),
  scored AS (
    SELECT
      csi.profile_version_id AS version_id,
      csi.total_years        AS years,
      (
        -- Coincidencia en habilidades: la señal más fuerte
        (SELECT count(*) FROM unnest(n.terms) AS a(q)
          WHERE EXISTS (SELECT 1 FROM unnest(csi.skills) AS b(s) WHERE b.s LIKE '%' || a.q || '%'))::numeric * 2

        -- Coincidencia en cargos desempeñados
        + (SELECT count(*) FROM unnest(n.terms) AS a(q)
            WHERE EXISTS (SELECT 1 FROM unnest(csi.job_titles) AS b(jt) WHERE b.jt LIKE '%' || a.q || '%'))::numeric

        -- Señal textual del resto del CV.
        -- Se rankea TÉRMINO A TÉRMINO y se toma el mejor: plainto_tsquery une
        -- con AND, así que una consulta de cinco términos casi nunca casaría
        -- entera y la señal se perdería. Aquí basta con que uno aparezca.
        + COALESCE(
            (SELECT max(ts_rank(csi.searchable, plainto_tsquery('spanish', a.q)))
               FROM unnest(n.terms) AS a(q)),
            0
          )::numeric * 4
      ) AS score
    FROM public.candidate_search_index csi, norm n
    -- Los CV pueden guardar «Ciudad, Departamento, País». Comparar la
    -- ciudad completa evita perder esos perfiles y no confunde ciudades
    -- que solo comparten un prefijo (p. ej. Medellín y Medellín del Ariari).
    WHERE (p_city IS NULL OR btrim(p_city) = ''
      OR btrim(split_part(csi.city_norm, ',', 1)) =
         btrim(split_part(public.search_normalize(p_city), ',', 1)))
      -- Los años DESCONOCIDOS no excluyen: 'unknown' no es 'no cumple' (spec §8).
      -- El motor los puntuará como tal, con su confianza más baja.
      AND (p_min_years IS NULL OR csi.total_years IS NULL OR csi.total_years >= p_min_years)
  )
  SELECT scored.version_id, scored.score
  FROM scored
  ORDER BY scored.score DESC, scored.years DESC NULLS LAST
  LIMIT COALESCE(p_limit, 400);
$$;

REVOKE ALL ON FUNCTION public.talent_search_recall(text[], text, numeric, int) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.talent_search_recall(text[], text, numeric, int) TO authenticated;
