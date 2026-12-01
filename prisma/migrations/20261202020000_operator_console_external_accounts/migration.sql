-- Neutral identity (12-02): operator-console accounts signed in through any OpenID Connect provider.
-- Expand-only: three nullable columns on a table only standalone installations use.
ALTER TABLE "OperatorConsoleAccount" ADD COLUMN "externalIssuer" TEXT;
ALTER TABLE "OperatorConsoleAccount" ADD COLUMN "externalSubject" TEXT;
ALTER TABLE "OperatorConsoleAccount" ADD COLUMN "displayName" TEXT;
CREATE UNIQUE INDEX "OperatorConsoleAccount_externalIssuer_externalSubject_key" ON "OperatorConsoleAccount"("externalIssuer", "externalSubject");
