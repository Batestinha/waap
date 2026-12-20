BEGIN;
SET LOCAL lock_timeout='4s';
-- Membership records already contain unitId. Preserve the authoritative
-- generation and the exact hashed array, including retired memberships.
DO $$
BEGIN
 IF EXISTS (
   SELECT FROM "PluginDataRecord"
   WHERE "pluginId"='official.integration-manager' AND "key"='scope-memberships:v1'
   AND ("valueJson" ? 'units' OR "valueJson" ? 'pending'
     OR jsonb_typeof("valueJson"->'scopes') IS DISTINCT FROM 'array'
     OR EXISTS(SELECT FROM jsonb_array_elements("valueJson"->'scopes') AS u
       WHERE nullif(u->>'unitId','') IS NULL OR u ? 'scopeId'))
 ) THEN RAISE EXCEPTION 'Ambiguous or pending membership publication'; END IF;
END $$;
UPDATE "PluginDataRecord"
SET "key"=replace("key",'scope-','unit-'),
    "valueJson"=CASE WHEN "key"='scope-memberships:v1'
      THEN ("valueJson"-'scopes')||jsonb_build_object('units',"valueJson"->'scopes')
      ELSE "valueJson" END, "updatedAt"=now()
WHERE "pluginId"='official.integration-manager'
  AND "key" IN ('scope-memberships:v1','scope-membership-retired:v1','scope-membership-uncovered:v1','scope-directory:v2');

-- Move active private-session evidence without refreshing any grant or TTL.
DO $$
BEGIN
 IF EXISTS (
   SELECT FROM "PluginDataRecord"
   WHERE "pluginId"='official.integration-manager' AND "key" LIKE 'workspace-private-choice:%'
   AND ("valueJson"->'session' ?| ARRAY['scopeEvidence','scopeAllowedCapabilityIds'])
   AND ("valueJson"->'session' ?| ARRAY['unitEvidence','unitAllowedCapabilityIds'])
 ) THEN RAISE EXCEPTION 'Conflicting private session evidence'; END IF;
END $$;
UPDATE "PluginDataRecord"
SET "valueJson"=jsonb_set("valueJson",'{session}',
    (("valueJson"->'session')-'scopeEvidence'-'scopeAllowedCapabilityIds')
    || CASE WHEN "valueJson"->'session' ? 'scopeEvidence' THEN jsonb_build_object('unitEvidence',
       CASE WHEN "valueJson"#>>'{session,scopeEvidence,basis}'='managed_scope_membership'
         THEN jsonb_set("valueJson"#>'{session,scopeEvidence}','{basis}','"managed_unit_membership"')
         ELSE "valueJson"#>'{session,scopeEvidence}' END) ELSE '{}'::jsonb END
    || CASE WHEN "valueJson"->'session' ? 'scopeAllowedCapabilityIds'
       THEN jsonb_build_object('unitAllowedCapabilityIds',"valueJson"#>'{session,scopeAllowedCapabilityIds}')
       ELSE '{}'::jsonb END)
WHERE "pluginId"='official.integration-manager' AND "key" LIKE 'workspace-private-choice:%'
  AND ("valueJson"->'session' ?| ARRAY['scopeEvidence','scopeAllowedCapabilityIds']);
COMMIT;
