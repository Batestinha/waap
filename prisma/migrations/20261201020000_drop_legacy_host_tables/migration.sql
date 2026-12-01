-- Neutral-host contract step (12-01): the host keeps no moderation state (#183, Group Administration owns its
-- cases) and no community inheritance policy (#182, Group Administration decides coverage through
-- TopologyCoverageGrant). Nothing reads these tables any more. A backup of both was taken before this ran.
DROP TABLE IF EXISTS "MemberStanding";
DROP TABLE IF EXISTS "CommunityInheritancePolicy";
DROP TYPE IF EXISTS "MemberStandingKind";
