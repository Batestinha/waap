ALTER TABLE "AssistantModelUsage"
  DROP CONSTRAINT "AssistantModelUsage_subjectKind_check",
  ADD CONSTRAINT "AssistantModelUsage_subjectKind_check"
    CHECK ("subjectKind" IN ('installation', 'account', 'plugin', 'task'));
