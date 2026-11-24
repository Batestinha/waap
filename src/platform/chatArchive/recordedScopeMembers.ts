import { EnrollmentStatus, KnownAccessSourceKind, type PrismaClient } from '@prisma/client';

const RECORDED_MEMBER_SOURCES = [
  KnownAccessSourceKind.MANAGED_GROUP_ADMIN,
  KnownAccessSourceKind.MANAGED_GROUP_MEMBER
] as const;

/** Members already recorded from group traffic. This does not ask WhatsApp. */
export async function recordedScopeMemberIds(
  db: PrismaClient,
  runtimeBindingId: string,
  scopeId: string
): Promise<string[]> {
  const records = await db.identityAccessRecord.findMany({
    where: {
      runtimeBindingId,
      scopeId,
      active: true,
      sourceKind: { in: [...RECORDED_MEMBER_SOURCES] },
      group: { is: { runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED } }
    },
    select: { identityId: true }
  });
  return [...new Set(records.map((record) => record.identityId))].sort((left, right) => left.localeCompare(right));
}

/** Whether this identity is already recorded in the scope. This does not ask WhatsApp. */
export async function recordedScopeMember(
  db: PrismaClient,
  runtimeBindingId: string,
  scopeId: string,
  identityId: string
): Promise<boolean> {
  const record = await db.identityAccessRecord.findFirst({
    where: {
      runtimeBindingId,
      scopeId,
      identityId,
      active: true,
      sourceKind: { in: [...RECORDED_MEMBER_SOURCES] },
      group: { is: { runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED } }
    },
    select: { identityId: true }
  });
  return record !== null;
}
