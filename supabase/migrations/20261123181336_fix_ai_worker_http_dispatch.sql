-- pg_net crea su propio esquema net, aunque la extensión esté en extensions.
CREATE OR REPLACE FUNCTION public.trigger_ai_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_url text;
  v_secret text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.ai_processing_runs
    WHERE status = 'queued' AND scheduled_at <= now()
  ) THEN
    RETURN;
  END IF;

  SELECT decrypted_secret INTO v_url
  FROM vault.decrypted_secrets WHERE name = 'ai_worker_url';
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets WHERE name = 'ai_worker_secret';

  IF v_url IS NULL OR v_secret IS NULL THEN
    RAISE WARNING 'trigger_ai_worker: faltan ai_worker_url / ai_worker_secret en Vault.';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := v_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_secret),
    body := jsonb_build_object('source', 'pg_cron'),
    -- El worker de Vercel puede tardar hasta 60 segundos.
    timeout_milliseconds := 65000
  );
END;
$$;

REVOKE ALL ON FUNCTION public.trigger_ai_worker() FROM PUBLIC, anon, authenticated;
