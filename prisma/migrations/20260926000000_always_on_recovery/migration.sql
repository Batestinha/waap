ALTER TABLE public."RuntimeBinding"
  ADD COLUMN "autoRecoverEnabled" boolean NOT NULL DEFAULT false,
  ADD COLUMN "desiredRunning" boolean NOT NULL DEFAULT false;

CREATE OR REPLACE VIEW public.wabp_lifecycle_runtime_bindings_v1
WITH (security_barrier = true)
AS
SELECT
  binding.id AS runtime_binding_id,
  binding."envFile" AS env_file,
  binding."appPort" AS host_port,
  binding."autoRecoverEnabled" AS auto_recover_enabled,
  binding."desiredRunning" AS desired_running
FROM public."RuntimeBinding" AS binding
WHERE binding.id ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'
  AND binding."envFile" ~ '^\.env\.bot-[a-z0-9][a-z0-9_.-]{0,127}$'
  AND binding."appPort" BETWEEN 1 AND 65535;

REVOKE ALL ON public.wabp_lifecycle_runtime_bindings_v1 FROM PUBLIC;
GRANT SELECT ON public.wabp_lifecycle_runtime_bindings_v1 TO wabp_lifecycle_broker;
