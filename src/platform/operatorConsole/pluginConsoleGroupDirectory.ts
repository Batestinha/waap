import { EnrollmentStatus, type PrismaClient } from '@prisma/client';
import type { PluginConsoleChoice } from '../../../packages/plugin-sdk/src/console-operations';
import { readProfilesMode, type ProfilesMode } from '../governance/units/unitResolver';
import { consoleScopeExists } from './pluginConsoleScopeDirectory';

export class PluginConsoleGroupDirectory {
 constructor(private readonly db: Pick<PrismaClient, 'botProfile' | 'groupRegistry' | 'chatProfile' | 'waMessageSearchDocument'> & Partial<Pick<PrismaClient, 'unit'>>, private readonly context: { runtimeBindingId: string; whatsAppAccountId: string },
   // A database without the switch (a test double) reads as v1.
   private readonly profilesMode: () => Promise<ProfilesMode> = () => readProfilesMode(db as unknown as Pick<PrismaClient, 'botSetting'>)) {}
 private async assertScope(scopeId: string): Promise<void> { if (!await consoleScopeExists(this.db, this.context.whatsAppAccountId, scopeId, (await this.profilesMode()).v2)) throw Object.assign(new Error('Bot Profile not found.'), { statusCode: 404 }); }
async communityForScope(scopeId: string): Promise<PluginConsoleChoice | null> {
    const context = this.context;
    await this.assertScope(scopeId);
    const policyGroup = await this.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        topologyCoverageGrants: { some: { enabled: true } },
        chatProfiles: {
          some: {
            botProfileId: scopeId,
            directlyAttached: true
          }
        }
      },
      orderBy: { displayName: 'asc' },
      select: { chatId: true, displayName: true }
    });
    if (policyGroup) {
      return groupOption(policyGroup.chatId, policyGroup.displayName);
    }

    const scopeGroups = await this.db.chatProfile.findMany({
      where: {
        botProfileId: scopeId,
        group: { runtimeBindingId: context.runtimeBindingId }
      },
      include: {
        group: {
          include: { communityMetadata: true }
        }
      }
    });
    const scopedCommunity = scopeGroups
      .map((link) => link.group)
      .find((group) => group.communityMetadata?.isCommunity === true);
    if (scopedCommunity) {
      return groupOption(scopedCommunity.chatId, scopedCommunity.displayName);
    }

    const scopedChatIds = new Set(scopeGroups.map((link) => link.group.chatId));
    const parentChatIds = uniqueStrings(scopeGroups
      .map((link) => link.group.communityMetadata?.linkedParentChatId ?? '')
      .filter((chatId) => chatId && !scopedChatIds.has(chatId)));
    if (!parentChatIds.length) {
      return null;
    }
    const parent = await this.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        chatId: { in: parentChatIds }
      },
      orderBy: { displayName: 'asc' },
      select: { chatId: true, displayName: true }
    });
    return parent ? groupOption(parent.chatId, parent.displayName) : null;
  }

async lookup(chatId: string, fallbackLabel: string): Promise<PluginConsoleChoice | null> {
    const context = this.context;
    const normalizedChatId = chatId.trim().toLowerCase();
    if (!normalizedChatId) {
      return null;
    }
    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: context.runtimeBindingId,
          chatId: normalizedChatId
        }
      },
      select: { chatId: true, displayName: true }
    });
    return groupOption(normalizedChatId, group?.displayName || fallbackLabel);
  }

async announcementForCommunity(communityGroup: PluginConsoleChoice | null): Promise<PluginConsoleChoice | null> {
    const context = this.context;
    if (!communityGroup) {
      return null;
    }
    const announcementGroup = await this.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityMetadata: {
          is: {
            linkedParentChatId: communityGroup.value,
            isCommunityAnnounce: true
          }
        }
      },
      orderBy: { displayName: 'asc' },
      select: { chatId: true, displayName: true }
    });
    return announcementGroup
      ? groupOption(announcementGroup.chatId, announcementGroup.displayName)
      : communityGroup;
  }

async archivedPolls(announcementGroup: PluginConsoleChoice | null): Promise<PluginConsoleChoice[]> {
    const context = this.context;
    if (!announcementGroup) {
      return [];
    }
    const rows = await this.db.waMessageSearchDocument.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        chatId: announcementGroup.value,
        messageType: 'poll_creation',
        redactedAt: null
      },
      include: {
        message: {
          select: {
            waMsgId: true,
            payloadJson: true
          }
        }
      },
      orderBy: { timestamp: 'desc' },
      take: 100
    });
    return rows.map((row) => ({
      value: row.message.waMsgId,
      label: pollTitleFromArchive(row.message.payloadJson, row.bodyText, row.message.waMsgId),
      chatId: row.chatId,
      timestamp: row.timestamp.toISOString()
    }));
  }

async nonAnnouncementChildren(communityGroup: PluginConsoleChoice | null, announcementGroup: PluginConsoleChoice | null): Promise<PluginConsoleChoice[]> {
    const context = this.context;
    if (!communityGroup) {
      return [];
    }
    const excludedChatIds = new Set([communityGroup.value, announcementGroup?.value].filter((value): value is string => Boolean(value)));
    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: { not: EnrollmentStatus.LEFT },
        communityMetadata: {
          is: {
            linkedParentChatId: communityGroup.value
          }
        }
      },
      include: { communityMetadata: true },
      orderBy: { displayName: 'asc' }
    });
    return groups
      .filter((group) => !excludedChatIds.has(group.chatId))
      .filter((group) => group.communityMetadata?.isCommunityAnnounce !== true)
      .map((group) => groupOption(group.chatId, group.displayName));
  }

async children(communityGroup: PluginConsoleChoice | null): Promise<PluginConsoleChoice[]> {
    const context = this.context;
    if (!communityGroup) {
      return [];
    }
    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: { not: EnrollmentStatus.LEFT },
        communityMetadata: {
          is: {
            linkedParentChatId: communityGroup.value
          }
        }
      },
      orderBy: { displayName: 'asc' },
      select: { chatId: true, displayName: true }
    });
    return groups.map((group) => groupOption(group.chatId, group.displayName));
  }

  async covered(scopeIds: string[]) {
    const context = this.context;
    if (!scopeIds.length) return [];
    for (const scopeId of scopeIds) await this.assertScope(scopeId);
    const communityGroups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        topologyCoverageGrants: { some: { enabled: true } },
        chatProfiles: {
          some: {
            botProfileId: { in: scopeIds },
            directlyAttached: true
          }
        }
      },
      select: { chatId: true }
    });
    const communityChatIds = communityGroups.map((group) => group.chatId);
    return this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        OR: [
          { chatProfiles: { some: { botProfileId: { in: scopeIds } } } },
          ...(communityChatIds.length > 0
            ? [{ communityMetadata: { is: { linkedParentChatId: { in: communityChatIds } } } }]
            : [])
        ]
      },
      include: {
        communityMetadata: true,
        chatProfiles: {
          orderBy: { id: 'asc' },
          include: {
            botProfile: {
              select: {
                id: true,
                name: true,
                kind: true
              }
            }
          }
        }
      },
      orderBy: [
        { displayName: 'asc' },
        { chatId: 'asc' }
      ]
    });
  }
}
function groupOption(chatId: string, displayName: string): PluginConsoleChoice {
  const label = displayName?.trim() || chatId;
  return {
    value: chatId,
    label,
    chatId
  };
}

function pollTitleFromArchive(payload: unknown, bodyText: string, fallback: string): string {
  const payloadRecord = isRecord(payload) ? payload : {};
  const poll = isRecord(payloadRecord.poll) ? payloadRecord.poll : {};
  const title = typeof poll.question === 'string' ? poll.question.trim() : '';
  if (title) {
    return title;
  }
  const display = bodyText.trim().replace(/^\[poll\]\s*/i, '').trim();
  return display || fallback;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
