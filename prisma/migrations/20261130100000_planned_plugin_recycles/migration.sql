-- Expand-only. A process that exits for a newer plugin runtime revision records that on
-- its own drain acknowledgement, so the lifecycle broker can label the exit as planned.
ALTER TABLE "PluginRuntimeDrainAck"
  ADD COLUMN "recycleFromRevision" INTEGER,
  ADD COLUMN "recycleRevision" INTEGER,
  ADD COLUMN "recycleRequestedAt" TIMESTAMP(3);

-- The latest account-runtime process per binding, and its recycle announcement if any.
-- The broker reads only this view; a missing or empty row keeps its unexpected_exit label.
CREATE OR REPLACE VIEW public.wabp_lifecycle_planned_recycles_v1
WITH (security_barrier = true)
AS
SELECT DISTINCT ON (ack."runtimeBindingId")
  ack."runtimeBindingId" AS runtime_binding_id,
  ack."startedAt" AT TIME ZONE 'UTC' AS process_started_at,
  ack."recycleFromRevision" AS recycle_from_revision,
  ack."recycleRevision" AS recycle_revision,
  ack."recycleRequestedAt" AT TIME ZONE 'UTC' AS recycle_requested_at,
  ack."stoppedAt" AT TIME ZONE 'UTC' AS stopped_at
FROM public."PluginRuntimeDrainAck" AS ack
WHERE ack."consumerKind" = 'ACCOUNT_RUNTIME'
  AND ack."runtimeBindingId" ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'
ORDER BY ack."runtimeBindingId", ack."startedAt" DESC, ack."createdAt" DESC, ack.id DESC;

REVOKE ALL ON public.wabp_lifecycle_planned_recycles_v1 FROM PUBLIC;
GRANT SELECT ON public.wabp_lifecycle_planned_recycles_v1 TO wabp_lifecycle_broker;
