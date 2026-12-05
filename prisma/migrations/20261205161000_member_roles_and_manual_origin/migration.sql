ALTER TABLE "Role" ADD COLUMN "humanOnly" BOOLEAN NOT NULL DEFAULT false;

-- A role can acquire the restriction after people have already been assigned,
-- and a member can link their WhatsApp identity as a bot later.
CREATE FUNCTION revoke_bot_delegations(target_role text, target_identity text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  WITH revoked AS (
    UPDATE "RoleAssignment" AS a SET "revokedAt" = CURRENT_TIMESTAMP
    FROM "Role" AS r, "WhatsAppAccount" AS bot
    WHERE a."roleId" = r.id AND r."humanOnly" AND a."identityId" = bot."identityId"
      AND a."revokedAt" IS NULL AND (target_role IS NULL OR r.id = target_role)
      AND (target_identity IS NULL OR a."identityId" = target_identity)
    RETURNING a.id, a."identityId", a."scopeId", r.name
  ), deactivate AS (
    UPDATE "IdentityAccessRecord" AS access SET active = false
    FROM revoked WHERE access."sourceKind" = 'ROLE_ASSIGNMENT' AND access."sourceId" = revoked.id AND access.active
  )
  INSERT INTO "AuditLog" (id, "scopeId", action, "targetJson", "createdAt")
  SELECT gen_random_uuid()::text, "scopeId", 'permission.role.revoked',
    jsonb_build_object('assignmentId', id, 'identityId', "identityId", 'roleName', name, 'reason', 'bot-account'), CURRENT_TIMESTAMP
  FROM revoked;
END;
$$;

CREATE FUNCTION reconcile_bot_role_restriction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'Role' THEN
    PERFORM revoke_bot_delegations(NEW.id, NULL);
  ELSE
    PERFORM revoke_bot_delegations(NULL, NEW."identityId");
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reconcile_human_role AFTER UPDATE OF "humanOnly" ON "Role"
FOR EACH ROW WHEN (NEW."humanOnly" AND NOT OLD."humanOnly") EXECUTE FUNCTION reconcile_bot_role_restriction();
CREATE TRIGGER reconcile_linked_bot AFTER INSERT OR UPDATE OF "identityId" ON "WhatsAppAccount"
FOR EACH ROW WHEN (NEW."identityId" IS NOT NULL) EXECUTE FUNCTION reconcile_bot_role_restriction();

ALTER TABLE "WaMessage" ADD COLUMN "fromPrimaryPhone" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "operatorReactionId" TEXT;
