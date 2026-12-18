-- Una ejecución de la cola procesa un lote por invocación del worker.
alter table public.ai_processing_runs add column match_review_progress jsonb;

-- Publica cabecera y detalle en la misma transacción. Un fallo preserva el
-- informe vigente. El bloqueo serializa dos recálculos del mismo candidato.
create function public.publish_candidate_match(p_match jsonb, p_requirements jsonb)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  candidate_id uuid := (p_match->>'job_candidate_id')::uuid;
  match_id uuid;
begin
  perform 1 from public.job_candidates jc join public.jobs j on j.id = jc.job_id
    where jc.id = candidate_id
      and jc.profile_version_id = (p_match->>'candidate_profile_version_id')::uuid
      and j.current_profile_version_id = (p_match->>'job_profile_version_id')::uuid
    for update of jc, j;
  if not found then raise exception 'Profile version changed'; end if;

  if exists (select 1 from public.match_results where job_candidate_id = candidate_id
             and is_current and input_hash in (p_match->>'input_hash', p_match->>'complete_input_hash')) then return; end if;
  update public.match_results set is_current = false
    where job_candidate_id = candidate_id and is_current;

  insert into public.match_results (
    job_candidate_id, job_id, job_profile_version_id, candidate_profile_version_id,
    overall_score, band, score_confidence, category_scores, applied_weights, critical_gaps,
    explanation, scoring_version, model_name, prompt_version, semantic_status,
    semantic_adjudications, semantic_model_name, semantic_prompt_version, input_hash
  )
  select r.job_candidate_id, r.job_id, r.job_profile_version_id, r.candidate_profile_version_id,
    r.overall_score, r.band, r.score_confidence, r.category_scores, r.applied_weights, r.critical_gaps,
    r.explanation, r.scoring_version, r.model_name, r.prompt_version, r.semantic_status,
    r.semantic_adjudications, r.semantic_model_name, r.semantic_prompt_version, r.input_hash
  from jsonb_populate_record(null::public.match_results, p_match) r
  returning id into match_id;

  insert into public.match_requirement_results (
    match_result_id, requirement_type, requirement_text, importance, status, match_type,
    match_score, candidate_value, candidate_evidence, confidence
  )
  select match_id, r.requirement_type, r.requirement_text, r.importance, r.status, r.match_type,
         r.match_score, r.candidate_value, r.candidate_evidence, r.confidence
  from jsonb_populate_recordset(null::public.match_requirement_results, p_requirements) r;
end;
$$;
revoke all on function public.publish_candidate_match(jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.publish_candidate_match(jsonb,jsonb) to service_role;
