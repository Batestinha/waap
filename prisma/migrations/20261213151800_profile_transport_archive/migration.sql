BEGIN;
-- Retain all previously captured content, leaving tombstones and redactions intact.
UPDATE "WaMessageSearchDocument" SET "expiresAt" = NULL WHERE "expiresAt" IS NOT NULL;
UPDATE "WaMessageMedia" SET "expiresAt" = NULL,
  "retentionClass" = CASE WHEN "retentionClass" = 'BULKY_90_DAYS' THEN 'INDEFINITE' ELSE "retentionClass" END
  WHERE "expiresAt" IS NOT NULL OR "retentionClass" = 'BULKY_90_DAYS';

ALTER TABLE "Scope" ADD COLUMN "groupReadReceipts" boolean NOT NULL DEFAULT false,
  ADD COLUMN "privateReadReceipts" boolean NOT NULL DEFAULT false,
  ADD COLUMN "settingsReview" text[] NOT NULL DEFAULT '{}';

CREATE TEMP TABLE profile_accounts ON COMMIT DROP AS
WITH assignments AS (
  SELECT sg."scopeId" profile, rb."whatsAppAccountId" account FROM "ScopeGroup" sg
  JOIN "GroupRegistry" g ON g.id=sg."groupId" JOIN "RuntimeBinding" rb ON rb.id=g."runtimeBindingId"
  UNION
  SELECT p."botProfileId", rb."whatsAppAccountId" FROM "PrivateChatProfile" p
  JOIN "RuntimeBinding" rb ON rb.id=p."runtimeBindingId" WHERE p."botProfileId" IS NOT NULL
)
SELECT DISTINCT s.id AS profile, s."whatsAppAccountId" AS library, coalesce(a.account,s."whatsAppAccountId") AS account
FROM "Scope" s LEFT JOIN assignments a ON a.profile=s.id WHERE s.kind <> 'GLOBAL';

-- A new profile starts silent. For existing profiles keep unanimous choices, including implicit defaults.
CREATE TEMP TABLE inherited ON COMMIT DROP AS
SELECT p.*, coalesce(r."valueJson",base."valueJson",'{}'::jsonb) AS receipt, l.locale
FROM profile_accounts p
LEFT JOIN "RuntimeSetting" r ON r."whatsAppAccountId"=p.account AND r.key='transport.readReceipts'
LEFT JOIN LATERAL (SELECT "valueJson" FROM "RuntimeSetting" WHERE "whatsAppAccountId" IS NULL
  AND key='transport.readReceipts' ORDER BY "updatedAt" DESC LIMIT 1) base ON true
LEFT JOIN "LocalePreference" l ON l."whatsAppAccountId"=p.account AND l."subjectKind"='GLOBAL' AND l."subjectId"='global';

WITH options AS (
  SELECT profile, count(distinct coalesce(receipt->>'groups','scoped'))=1 AND bool_and(coalesce(receipt->>'groups','scoped') IN ('scoped','all')) AS groups,
    bool_and(coalesce(receipt->>'privateChats','scoped-members') = 'all') AS private,
    count(distinct coalesce(receipt->>'groups','scoped'))>1 OR
    count(distinct coalesce(receipt->>'privateChats','scoped-members'))>1 AS conflicting
  FROM inherited GROUP BY profile
)
UPDATE "Scope" s SET "groupReadReceipts"=o.groups, "privateReadReceipts"=o.private,
  "settingsReview"=CASE WHEN o.conflicting THEN ARRAY['Read receipts'] ELSE '{}' END
FROM options o WHERE s.id=o.profile;

INSERT INTO "LocalePreference" (id,"whatsAppAccountId","subjectKind","subjectId",locale,"updatedAt")
SELECT md5('profile-language:'||profile),library,'SCOPE',profile,min(locale),now()
FROM inherited GROUP BY library,profile HAVING count(distinct coalesce(locale,''))=1 AND min(locale) IS NOT NULL
ON CONFLICT ("whatsAppAccountId","subjectKind","subjectId") DO NOTHING;
UPDATE "Scope" s SET "settingsReview"=array_append("settingsReview",'Language')
WHERE s.id IN (SELECT profile FROM inherited GROUP BY profile HAVING count(distinct coalesce(locale,''))>1)
AND NOT EXISTS (SELECT 1 FROM "LocalePreference" l WHERE l."subjectKind"='SCOPE' AND l."subjectId"=s.id);

-- Scope-specific catalogs win over account-wide text. Never select one sender arbitrarily.
CREATE TEMP TABLE old_catalogs ON COMMIT DROP AS
SELECT p.profile,p.library,k.key,replace(k.key,'::',':'||p.profile||':') AS destination,
  count(distinct coalesce(r."valueJson",'null'::jsonb)) AS variants,(array_agg(r."valueJson"))[1] AS payload
FROM profile_accounts p CROSS JOIN (SELECT DISTINCT key FROM "RuntimeSetting"
  WHERE key LIKE 'i18n.savedMessages::%' OR key LIKE 'i18n.sourceMessages::%') k
LEFT JOIN "RuntimeSetting" r ON r."whatsAppAccountId"=p.account AND r.key=k.key
GROUP BY p.profile,p.library,k.key;
UPDATE "Scope" s SET "settingsReview"=array_append("settingsReview",'Replies')
WHERE EXISTS (SELECT 1 FROM old_catalogs c WHERE c.profile=s.id AND c.variants>1 AND NOT EXISTS
  (SELECT 1 FROM "RuntimeSetting" r WHERE r.key=c.destination AND r."whatsAppAccountId"=c.library));
INSERT INTO "RuntimeSetting" (id,"whatsAppAccountId",key,"valueJson","updatedAt")
SELECT md5('catalog:'||library||':'||destination),library,destination,CASE WHEN key LIKE 'i18n.savedMessages::%' THEN jsonb_set(payload,'{scopeId}',to_jsonb(profile)) ELSE payload END,now()
FROM old_catalogs WHERE variants=1 AND payload IS NOT NULL
ON CONFLICT ("whatsAppAccountId",key) DO NOTHING;
DELETE FROM "RuntimeSetting" WHERE key LIKE 'i18n.savedMessages::%' OR key LIKE 'i18n.sourceMessages::%'
  OR key IN ('transport.readReceipts','chatArchive.policy');
DELETE FROM "LocalePreference" WHERE "subjectKind"='GLOBAL';

-- Combine timing fields conservatively, including accounts that rely on a built-in value.
CREATE TEMP TABLE previous_transport ON COMMIT DROP AS
SELECT DISTINCT ON ("whatsAppAccountId",key) "whatsAppAccountId",key,"valueJson"
FROM "RuntimeSetting" WHERE key IN ('transport.nativeControls','transport.trafficLimits',
  'transport.privateMessageSafety','transport.groupControlGovernor') ORDER BY "whatsAppAccountId",key,"updatedAt" DESC;
DELETE FROM "RuntimeSetting" WHERE key IN (SELECT DISTINCT key FROM previous_transport);
CREATE UNIQUE INDEX "platform_transport_key" ON "RuntimeSetting"(key) WHERE "whatsAppAccountId" IS NULL
  AND key IN ('transport.nativeControls','transport.trafficLimits','transport.privateMessageSafety','transport.groupControlGovernor');
INSERT INTO "RuntimeSetting" (id,key,"valueJson","updatedAt")
SELECT md5('platform:'||key),key,jsonb_object_agg(field,value),now() FROM (
  SELECT t.key,entry.key AS field,bool_and(entry.value::boolean) AS value FROM previous_transport t
  CROSS JOIN LATERAL jsonb_each_text(t."valueJson") entry WHERE t.key='transport.nativeControls' GROUP BY t.key,entry.key
) formats GROUP BY key;

CREATE TEMP TABLE conservative ON COMMIT DROP AS
WITH defaults(policy,fields,bounds) AS (VALUES
  ('groupControlGovernor', '{"mutationSpacingMs": 2000, "readSpacingMs": 1000, "spacingJitterMs": 500, "baseCooldownMs": 300000, "maxCooldownMs": 3600000, "cooldownJitterMs": 5000, "strikeResetAfterMs": 3600000, "maxEligibilityWaitMs": 10000, "lookupIntervalMs": 5000, "lookupBurst": 10, "changeIntervalMs": 10000, "changeBurst": 4, "createIntervalMs": 3600000, "createBurst": 3, "createSpacingMs": 60000, "contactSaveIntervalMs": 10000, "contactSaveBurst": 5, "mediaIntervalMs": 2000, "mediaBurst": 10, "receiptIntervalMs": 2000, "receiptBurst": 20, "presenceIntervalMs": 2000, "presenceBurst": 10}'::jsonb, '{"mutationSpacingMs": {"min": 1000, "max": 60000}, "readSpacingMs": {"min": 500, "max": 10000}, "spacingJitterMs": {"min": 0, "max": 10000}, "baseCooldownMs": {"min": 300000, "max": 3600000}, "maxCooldownMs": {"min": 300000, "max": 86400000}, "cooldownJitterMs": {"min": 0, "max": 60000}, "strikeResetAfterMs": {"min": 60000, "max": 86400000}, "maxEligibilityWaitMs": {"min": 0, "max": 60000}, "lookupIntervalMs": {"min": 2500, "max": 3600000}, "lookupBurst": {"min": 1, "max": 20}, "changeIntervalMs": {"min": 5000, "max": 3600000}, "changeBurst": {"min": 1, "max": 8}, "createIntervalMs": {"min": 1800000, "max": 86400000}, "createBurst": {"min": 1, "max": 6}, "createSpacingMs": {"min": 30000, "max": 86400000}, "contactSaveIntervalMs": {"min": 5000, "max": 3600000}, "contactSaveBurst": {"min": 1, "max": 10}, "mediaIntervalMs": {"min": 1000, "max": 3600000}, "mediaBurst": {"min": 1, "max": 20}, "receiptIntervalMs": {"min": 1000, "max": 3600000}, "receiptBurst": {"min": 1, "max": 40}, "presenceIntervalMs": {"min": 1000, "max": 3600000}, "presenceBurst": {"min": 1, "max": 20}}'::jsonb),
  ('privateMessageSafety', '{"privateSpacingMs": 2000, "spacingJitterMs": 2000, "privateIntervalMs": 3000, "privateBurst": 10, "personIntervalMs": 6000, "personBurst": 5, "newPersonIntervalMs": 5400000, "newPersonBurst": 3, "newPersonSpacingMs": 600000, "throttlePauseMs": 21600000, "maxThrottlePauseMs": 86400000, "strikeResetAfterMs": 86400000, "requesterWindowMs": 21600000, "newcomerWindowMs": 86400000, "maxInlineWaitMs": 15000, "groupMessageSpacingMs": 2000, "groupMessageIntervalMs": 6000, "groupMessageBurst": 10, "groupChatIntervalMs": 6000, "groupChatBurst": 5}'::jsonb, '{"privateSpacingMs": {"min": 1000, "max": 60000}, "spacingJitterMs": {"min": 0, "max": 60000}, "privateIntervalMs": {"min": 1500, "max": 3600000}, "privateBurst": {"min": 1, "max": 20}, "personIntervalMs": {"min": 3000, "max": 3600000}, "personBurst": {"min": 1, "max": 10}, "newPersonIntervalMs": {"min": 2700000, "max": 604800000}, "newPersonBurst": {"min": 0, "max": 6}, "newPersonSpacingMs": {"min": 300000, "max": 86400000}, "throttlePauseMs": {"min": 1800000, "max": 86400000}, "maxThrottlePauseMs": {"min": 1800000, "max": 259200000}, "strikeResetAfterMs": {"min": 3600000, "max": 259200000}, "requesterWindowMs": {"min": 600000, "max": 86400000}, "newcomerWindowMs": {"min": 3600000, "max": 259200000}, "maxInlineWaitMs": {"min": 0, "max": 60000}, "groupMessageSpacingMs": {"min": 1000, "max": 60000}, "groupMessageIntervalMs": {"min": 3000, "max": 3600000}, "groupMessageBurst": {"min": 1, "max": 20}, "groupChatIntervalMs": {"min": 3000, "max": 3600000}, "groupChatBurst": {"min": 1, "max": 10}}'::jsonb)
), effective AS (
  SELECT policy, entry.key field, coalesce((r."valueJson"->>entry.key)::numeric,(base."valueJson"->>entry.key)::numeric,entry.value::numeric) value,
    coalesce(l."valueJson"->policy->entry.key,bl."valueJson"->policy->entry.key,bounds->entry.key) limits
  FROM defaults CROSS JOIN LATERAL jsonb_each_text(fields) entry CROSS JOIN "WhatsAppAccount" a
  LEFT JOIN previous_transport r ON r.key='transport.'||policy AND r."whatsAppAccountId"=a.id
  LEFT JOIN previous_transport base ON base.key='transport.'||policy AND base."whatsAppAccountId" IS NULL
  LEFT JOIN previous_transport l ON l.key='transport.trafficLimits' AND l."whatsAppAccountId"=a.id
  LEFT JOIN previous_transport bl ON bl.key='transport.trafficLimits' AND bl."whatsAppAccountId" IS NULL
)
SELECT policy,field,CASE WHEN field LIKE '%Burst' OR field IN ('requesterWindowMs','maxEligibilityWaitMs','maxInlineWaitMs')
  THEN min(value) ELSE max(value) END AS value, max((limits->>'min')::numeric) AS lo,min((limits->>'max')::numeric) AS hi
FROM effective GROUP BY policy,field;
INSERT INTO "RuntimeSetting"(id,key,"valueJson","updatedAt")
SELECT md5('platform:'||policy),'transport.'||policy,jsonb_object_agg(field,value),now() FROM conservative GROUP BY policy;
INSERT INTO "RuntimeSetting"(id,key,"valueJson","updatedAt")
SELECT md5('platform:limits'),'transport.trafficLimits',jsonb_object_agg(policy,fields),now() FROM (
 SELECT policy,jsonb_object_agg(field,jsonb_build_object('min',least(lo,value),'max',greatest(hi,value))) AS fields
 FROM conservative GROUP BY policy
) combined HAVING count(*)>0;
COMMIT;
