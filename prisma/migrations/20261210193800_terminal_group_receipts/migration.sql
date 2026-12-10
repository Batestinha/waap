ALTER TABLE "DismantledChat" ADD COLUMN via TEXT NOT NULL DEFAULT 'group' CHECK (via IN ('group','community'));

-- Older audit events can identify the account through their group registry foreign key.
UPDATE "DismantledChat" d SET "runtimeBindingId"=g."runtimeBindingId"
FROM "AuditLog" a JOIN "GroupRegistry" g ON g.id=a."groupId"
WHERE d."runtimeBindingId" IS NULL AND a."createdAt"=d."dismantledAt" AND g."chatId"=d."chatId"
  AND a."targetJson"->>'chatId'=d."chatId" AND a.action IN ('group.dismantled','whatsapp.native_control.mutated');
UPDATE "DismantledChat" d SET "formerParentChatId"=u."rootChatId" FROM "Unit" u
WHERE d."formerParentChatId" IS NULL AND u.id=d."formerUnitId" AND u.kind='COMMUNITY' AND u."rootChatId"<>d."chatId";

-- A delayed discovery snapshot cannot restore a native community link after a terminal dismantle.
CREATE FUNCTION wabp_terminal_native_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."linkedParentChatId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "GroupRegistry" g JOIN "DismantledChat" d ON d."chatId"=g."chatId" WHERE g.id=NEW."groupId"
  ) THEN NEW."linkedParentChatId"=NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER terminal_native_link BEFORE INSERT OR UPDATE OF "linkedParentChatId" ON "GroupCommunityMetadata"
  FOR EACH ROW EXECUTE FUNCTION wabp_terminal_native_link();
