-- Postulación pública sin cuenta: la persona deja su email y su hoja de vida
-- desde el enlace público de una oferta creada con IA. Todo el registro lo hace
-- el servidor con service_role; el público no recibe permisos nuevos.

-- Nuevo origen 'public_link'. El CHECK original de la migración 015 no tiene
-- nombre explícito: se busca por su definición para no depender del nombre
-- que le asignó Postgres.
do $$
declare
  constraint_name text;
begin
  for constraint_name in
    select c.conname from pg_constraint c
    where c.conrelid = 'public.job_candidates'::regclass
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%source%admin_upload%'
      and c.conname <> 'job_candidates_source_ref'
  loop
    execute format('alter table public.job_candidates drop constraint %I', constraint_name);
  end loop;
end $$;
alter table public.job_candidates drop constraint if exists job_candidates_source_check;
alter table public.job_candidates add constraint job_candidates_source_check
  check (source in ('application', 'admin_upload', 'public_link'));

alter table public.job_candidates drop constraint if exists job_candidates_source_ref;
alter table public.job_candidates add constraint job_candidates_source_ref check (
  (source = 'application' and application_id is not null) or
  (source in ('admin_upload', 'public_link') and application_id is null)
);

-- Autorización de tratamiento de datos (Ley 1581 de 2012)
alter table public.job_candidates
  add column if not exists data_consent_at timestamptz,
  add column if not exists data_consent_version text;

alter table public.job_candidates add constraint job_candidates_public_link_consent check (
  source <> 'public_link' or (email is not null and data_consent_at is not null)
);

-- Un solo CV por email en cada oferta
create unique index if not exists job_candidates_public_email_idx
  on public.job_candidates (job_id, lower(email))
  where source = 'public_link';

-- El CV enviado por el enlace público no tiene un usuario que lo suba
alter table public.candidate_documents alter column uploaded_by drop not null;

-- Límite de envíos por IP. Solo se guarda el hash de la IP.
create table if not exists public.public_cv_submission_attempts (
  id         bigserial   primary key,
  ip_hash    text        not null,
  job_id     uuid        references public.jobs(id) on delete cascade,
  created_at timestamptz not null default now()
);

create index if not exists public_cv_submission_attempts_ip_idx
  on public.public_cv_submission_attempts (ip_hash, created_at desc);

-- Sin políticas: solo service_role la usa.
alter table public.public_cv_submission_attempts enable row level security;
