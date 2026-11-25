-- Integration regression: exercises the actual recall RPC with an isolated
-- profile. All fixture changes are rolled back; no auth user is required.
BEGIN;
DO $$
DECLARE
  fixture_id uuid;
  test_case record;
  actual boolean;
BEGIN
  INSERT INTO public.candidate_profile_versions
    (ai_profile, profile_hash, extractor_version, prompt_version)
  VALUES ('{}', 'qa-city-recall', 'qa', 'qa')
  RETURNING id INTO fixture_id;

  FOR test_case IN
    SELECT * FROM (VALUES
      ('Medellín', 'Medellín', 6::numeric, 3::numeric, true),
      ('Medellin, Antioquia, Colombia', 'Medellín', 6, 3, true),
      (' MEDELLÍN , Antioquia, Colombia ', ' medellín ', 6, 3, true),
      ('Medellín', 'Medellín, Antioquia, Colombia', 6, 3, true),
      ('Medellín del Ariari, Meta, Colombia', 'Medellín', 6, 3, false),
      ('Bogotá, Colombia', 'Medellín', 6, 3, false),
      ('Medellín, Antioquia, Colombia', 'Antioquia', 6, 3, false),
      ('Medellín, Antioquia, Colombia', 'Medellín', 2, 3, false),
      ('Medellín, Antioquia, Colombia', 'Medellín', NULL, 3, true),
      (NULL, 'Medellín', 6, 3, false),
      (NULL, NULL, 6, 3, true),
      ('Bogotá', ' ', 6, 3, true)
    ) AS cases(city, query_city, years, min_years, expected)
  LOOP
    UPDATE public.candidate_search_index
      SET city = test_case.city,
          city_norm = public.search_normalize(test_case.city),
          total_years = test_case.years
      WHERE profile_version_id = fixture_id;

    SELECT EXISTS (
      SELECT 1 FROM public.talent_search_recall(
        '{}', test_case.query_city, test_case.min_years, 2147483647
      ) WHERE profile_version_id = fixture_id
    ) INTO actual;

    IF actual IS DISTINCT FROM test_case.expected THEN
      RAISE EXCEPTION 'City recall failed: stored=%, query=%, years=%, expected=%, actual=%',
        test_case.city, test_case.query_city, test_case.years, test_case.expected, actual;
    END IF;
  END LOOP;

  IF has_function_privilege('anon', 'public.talent_search_recall(text[],text,numeric,integer)', 'EXECUTE')
    OR NOT has_function_privilege('authenticated', 'public.talent_search_recall(text[],text,numeric,integer)', 'EXECUTE')
    OR (SELECT prosecdef FROM pg_proc WHERE oid = 'public.talent_search_recall(text[],text,numeric,integer)'::regprocedure)
    OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.candidate_search_index'::regclass)
  THEN
    RAISE EXCEPTION 'Recall access protections changed';
  END IF;
END;
$$;
ROLLBACK;
