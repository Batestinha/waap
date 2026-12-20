BEGIN;
SET LOCAL lock_timeout='4s';
DO $$
BEGIN
 IF EXISTS (
  SELECT FROM "RuntimeSetting" r
  WHERE "valueJson" ? 'scopeId'
  AND ("valueJson" ? 'unitId' OR NOT (
   (key LIKE 'i18n.savedMessages:%' AND split_part(key,':',2)=coalesce("valueJson"->>'scopeId',''))
   OR (key LIKE 'assistant.personality.conversation.%' AND right(key,length("valueJson"->>'scopeId')+1)='.'||("valueJson"->>'scopeId')
       AND EXISTS(SELECT FROM "Unit" WHERE id=r."valueJson"->>'scopeId'))
  ))
 ) THEN RAISE EXCEPTION 'Unknown, ambiguous or mismatched runtime owner'; END IF;
END $$;
UPDATE "RuntimeSetting"
SET "valueJson"=("valueJson"-'scopeId')||jsonb_build_object('unitId',"valueJson"->'scopeId'), "updatedAt"=now()
WHERE "valueJson" ? 'scopeId' AND (key LIKE 'i18n.savedMessages:%' OR key LIKE 'assistant.personality.conversation.%');
COMMIT;
