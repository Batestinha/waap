-- Whether WhatsApp delivered an archived message as view-once or disappearing. A native history share must
-- never carry either; NULL means the archive did not record it (rows archived before this migration).
-- Nullable columns without a default: PostgreSQL adds them without rewriting the table.
ALTER TABLE "WaMessage" ADD COLUMN "archiveViewOnce" BOOLEAN;
ALTER TABLE "WaMessage" ADD COLUMN "archiveDisappearing" BOOLEAN;
