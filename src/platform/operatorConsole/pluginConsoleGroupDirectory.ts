import { profileExtensionChats } from './pluginExtensionContext';
import { EnrollmentStatus, type PrismaClient } from '@prisma/client';
import type { PluginConsoleChoice } from '../../../packages/plugin-sdk/src/console-operations';
import { consoleScopeExists } from './pluginConsoleScopeDirectory';

export class PluginConsoleGroupDirectory {
  constructor(private readonly db: Pick<PrismaClient, 'botProfile' | 'unit' | 'unitChat' | 'groupRegistry' | 'waMessageSearchDocument' | 'outboxMessage' | 'waMessage'>,
    private readonly context: { runtimeBindingId: string; whatsAppAccountId: string },
    private readonly tool?: { target: string; domainId: string; profileId: string },
    private readonly boundUnitId?: string) {}

  private isToolUnit(id: string) {
    return this.boundUnitId === id || (this.tool?.domainId === id && ['group','community','person'].includes(this.tool.target));
  }
  private async assertScope(unitId: string): Promise<void> { if (!await consoleScopeExists(this.db, this.context.whatsAppAccountId, unitId, this.isToolUnit(unitId))) throw Object.assign(new Error('Bot Profile not found.'), { statusCode: 404 }); }
  async communityForScope(unitId: string): Promise<PluginConsoleChoice | null> {
    const context = this.context;
    await this.assertScope(unitId);
    const unit = this.isToolUnit(unitId) ? await this.db.unit.findUnique({ where: { id: unitId }, select: { kind: true, rootChatId: true, name: true } }) : null;
    if (unit) return unit.kind === 'COMMUNITY' && unit.rootChatId ? this.lookup(unit.rootChatId, unit.name) : null;
    const chats = await profileExtensionChats(this.db, context.runtimeBindingId, unitId);
    const roots = await this.db.unit.findMany({ where: { id: { in: chats.map(chat => chat.domainId) }, kind: 'COMMUNITY' },
      select: { rootChatId: true, name: true }, take: 2 });
    const root = roots.length === 1 ? roots[0] : null;
    return root?.rootChatId ? this.lookup(root.rootChatId, root.name) : null;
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
    const chatId = announcementGroup.value;
    const runtimeBindingId = context.runtimeBindingId;
    const [rows, sent] = await Promise.all([
      this.db.waMessageSearchDocument.findMany({
        where: { runtimeBindingId, chatId, messageType: 'poll_creation', redactedAt: null },
        include: { message: { select: { waMsgId: true, payloadJson: true } } },
        orderBy: { timestamp: 'desc' },
        take: 100
      }),
      this.db.outboxMessage.findMany({
        where: { runtimeBindingId, chatId, status: 'SENT', operatorPrincipalId: { not: null }, providerMessageId: { not: null },
          payloadJson: { path: ['content', 'kind'], equals: 'poll' } },
        select: { providerMessageId: true, sentAt: true, createdAt: true, payloadJson: true },
        orderBy: { createdAt: 'desc' },
        take: 100
      })
    ]);
    const visible = rows.map(row => ({
      value: row.message.waMsgId,
      label: pollTitleFromArchive(row.message.payloadJson, row.bodyText, row.message.waMsgId),
      chatId: row.chatId,
      timestamp: row.timestamp.toISOString()
    }));
    // A verified send receipt also identifies the operator's own poll when the transport never emitted an archive copy.
    // Once an archive row exists, its visibility takes precedence over the receipt.
    const receiptIds = sent.flatMap(row => row.providerMessageId ? [row.providerMessageId] : []);
    const archived = receiptIds.length ? await this.db.waMessage.findMany({
      where: { runtimeBindingId, chatId, waMsgId: { in: receiptIds } }, select: { waMsgId: true }
    }) : [];
    const seen = new Set([...archived.map(row => row.waMsgId), ...visible.map(row => row.value)]);
    for (const receipt of sent) {
      const id = receipt.providerMessageId;
      if (!id || seen.has(id) || !isRecord(receipt.payloadJson) || receipt.payloadJson.kind !== 'operator-message') continue;
      const content = receipt.payloadJson.content;
      if (!isRecord(content) || content.kind !== 'poll' || typeof content.question !== 'string' || !content.question.trim()) continue;
      visible.push({ value: id, label: content.question.trim(), chatId, timestamp: (receipt.sentAt ?? receipt.createdAt).toISOString() });
      seen.add(id);
    }
    return visible.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 100);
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

  async covered(unitIds: string[]) {
    const context = this.context;
    if (!unitIds.length) return [];
    for (const unitId of unitIds) await this.assertScope(unitId);
    const toolUnits = new Set(unitIds.filter(id => this.isToolUnit(id)));
    const [members, profiles] = await Promise.all([
      this.db.unitChat.findMany({ where: { unitId: { in: [...toolUnits] } }, select: { chatId: true } }),
      Promise.all(unitIds.filter(id => !toolUnits.has(id)).map(id => profileExtensionChats(this.db, context.runtimeBindingId, id)))
    ]);
    const chatIds = [...new Set([...members, ...profiles.flat()].map(chat => chat.chatId))];
    return this.db.groupRegistry.findMany({
      where: { runtimeBindingId: context.runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED, standsAside: false, chatId: { in: chatIds } },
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
