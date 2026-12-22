import { EnrollmentStatus, type PrismaClient } from '@prisma/client';

export async function defaultCommunityAnnouncementGroupWidForProfile(input: {
  db: PrismaClient;
  runtimeBindingId: string;
  profileId: string;
}): Promise<string | undefined> {
  const communityGroupWid = await communityGroupWidForProfile(input);
  if (!communityGroupWid) {
    return undefined;
  }
  const announcementGroup = await input.db.groupRegistry.findFirst({
    where: {
      runtimeBindingId: input.runtimeBindingId, standsAside: false, whatsAppDeparture: null,
      enrollmentStatus: EnrollmentStatus.ENROLLED,
      communityMetadata: {
        is: {
          linkedParentChatId: communityGroupWid,
          isCommunityAnnounce: true
        }
      }
    },
    orderBy: [{ displayName: 'asc' }, { chatId: 'asc' }],
    select: { chatId: true }
  });
  return announcementGroup?.chatId;
}

async function communityGroupWidForProfile(input: {
  db: PrismaClient;
  runtimeBindingId: string;
  profileId: string;
}): Promise<string | undefined> {
  const policyGroup = await input.db.groupRegistry.findFirst({
    where: {
      runtimeBindingId: input.runtimeBindingId, standsAside: false, whatsAppDeparture: null,
      topologyCoverageGrants: { some: { enabled: true } },
      chatProfiles: {
        some: {
          botProfileId: input.profileId,
          directlyAttached: true
        }
      }
    },
    orderBy: [{ displayName: 'asc' }, { chatId: 'asc' }],
    select: { chatId: true }
  });
  if (policyGroup?.chatId) {
    return policyGroup.chatId;
  }
  const scopedCommunityGroup = await input.db.groupRegistry.findFirst({
    where: {
      runtimeBindingId: input.runtimeBindingId, standsAside: false, whatsAppDeparture: null,
      chatProfiles: {
        some: { botProfileId: input.profileId }
      },
      communityMetadata: {
        is: {
          isCommunity: true
        }
      }
    },
    orderBy: [{ displayName: 'asc' }, { chatId: 'asc' }],
    select: { chatId: true }
  });
  return scopedCommunityGroup?.chatId;
}
