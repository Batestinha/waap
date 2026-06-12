ALTER TABLE "GroupCapabilitySnapshot"
  ADD COLUMN "canDeleteMessages" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "canApproveMembers" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "canManageInvite" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "canSetSubject" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "canSetDescription" BOOLEAN NOT NULL DEFAULT false;
