-- Ejecutar sobre el esquema migrado para detectar colisiones de nombres PL/pgSQL.
begin;
do $$
declare
  v_job uuid;
  v_job_profile uuid;
  v_profile uuid;
  v_link uuid;
  v_match jsonb;
  v_details jsonb;
  v_count integer;
begin
  insert into public.jobs(title, slug, description, city, status)
    values ('Prueba SQL', gen_random_uuid()::text, 'Prueba transaccional', 'Medellín', 'draft')
    returning id into v_job;
  insert into public.job_profile_versions(job_id,profile,profile_hash,extractor_version,prompt_version)
    values (v_job,'{}','sql-test','sql-test','sql-test') returning id into v_job_profile;
  update public.jobs set current_profile_version_id=v_job_profile where id=v_job;
  insert into public.candidate_profile_versions(ai_profile,profile_hash,extractor_version,prompt_version)
    values ('{}','sql-test','sql-test','sql-test') returning id into v_profile;
  insert into public.job_candidates(job_id,profile_version_id,source)
    values (v_job,v_profile,'admin_upload') returning id into v_link;

  v_match := jsonb_build_object(
    'job_candidate_id',v_link,'job_id',v_job,'candidate_profile_version_id',v_profile,
    'job_profile_version_id',v_job_profile,'overall_score',95,'band','potential',
    'score_confidence',0.8,'category_scores','{}'::jsonb,'applied_weights','{}'::jsonb,
    'critical_gaps','[]'::jsonb,'explanation','{}'::jsonb,'scoring_version','test',
    'semantic_status','applied','semantic_adjudications','[]'::jsonb,'input_hash','test'
  );
  v_details := '[{"requirement_type":"skill","requirement_text":"Inventarios","importance":"required",
    "status":"matched","match_type":"semantic","match_score":0.95,"candidate_evidence":"Contaba existencias."},
    {"requirement_type":"skill","requirement_text":"SAP","importance":"required",
    "status":"unknown","match_type":"unknown","match_score":0,"candidate_evidence":""}]';
  perform public.publish_candidate_match(v_match,v_details);
  perform public.publish_candidate_match(v_match,v_details);
  select count(*) into v_count from public.match_requirement_results r
    join public.match_results m on m.id=r.match_result_id where m.job_candidate_id=v_link and m.is_current;
  if v_count <> 2 then raise exception 'Se esperaban dos detalles vigentes'; end if;
end;
$$;
rollback;
