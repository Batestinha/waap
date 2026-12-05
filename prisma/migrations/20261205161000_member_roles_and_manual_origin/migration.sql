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

-- Direct role writers (including scope duplication) share the grant invariant.
CREATE FUNCTION check_human_role_grant() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE human_only boolean;
BEGIN
  IF NEW."revokedAt" IS NULL THEN
    SELECT "humanOnly" INTO human_only FROM "Role" WHERE id = NEW."roleId" FOR SHARE;
    IF human_only THEN
      PERFORM 1 FROM "WaIdentity" WHERE id = NEW."identityId" FOR UPDATE;
      IF EXISTS (SELECT 1 FROM "WhatsAppAccount" WHERE "identityId" = NEW."identityId") THEN
        RAISE EXCEPTION 'This role can only be granted to a person.' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reject_human_role_for_bot BEFORE INSERT OR UPDATE OF "roleId", "identityId", "revokedAt" ON "RoleAssignment"
FOR EACH ROW EXECUTE FUNCTION check_human_role_grant();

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
