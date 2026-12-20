-- Only migrate live assistant state. Immutable proposal and approval records keep
-- their original digests. A schema upgrade must never grant a new approval.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "WorkflowRun" w
    WHERE w.source='assistant' AND w.status NOT IN ('completed','cancelled')
      AND (w."stateJson"#>'{principal}' ? 'scopeId' OR w."stateJson"#>'{continuation,pending}' ? 'scopeId')
      AND (w.status NOT IN ('awaiting_input','awaiting_approval')
        OR w."stateJson"#>>'{principal,scopeId}' IS DISTINCT FROM w."unitId"
        OR w."stateJson"#>>'{continuation,pending,scopeId}' IS DISTINCT FROM w."unitId"
        OR w."stateJson"#>'{principal}' ? 'unitId'
        OR w."stateJson"#>'{continuation,pending}' ? 'unitId'
        OR (w.status='awaiting_approval' AND coalesce((w."stateJson"->>'approvalExpiresAt')::timestamptz, 'infinity') > now()))
  ) THEN
    RAISE EXCEPTION 'Resolve active approvals or ambiguous assistant ownership before migration';
  END IF;
END $$;
UPDATE "WorkflowRun" w
SET "stateJson" = jsonb_set(
      jsonb_set(w."stateJson",'{principal}',((w."stateJson"->'principal') - 'scopeId') || jsonb_build_object('unitId',w."unitId")),
      '{continuation,pending}', ((w."stateJson"#>'{continuation,pending}') - 'scopeId') || jsonb_build_object('unitId',w."unitId")),
    revision=revision+1, "updatedAt"=now()
WHERE w.source='assistant' AND w.status IN ('awaiting_input','awaiting_approval')
  AND w."stateJson"#>'{principal}' ? 'scopeId';
COMMIT;
