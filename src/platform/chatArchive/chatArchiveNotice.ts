import { createHash } from 'node:crypto';
import { OutboxDeliveryClass, type PrismaClient } from '@prisma/client';
import { readProfilesMode } from '../governance/units/unitResolver';
import { usableProfileWhere, usableUnitWhere } from '../governance/units/sharedProfiles';
import type { CommandContext } from '../../adminBot/router/commandRouter';
import type { RuntimeConfigService } from '../config/configModel';
import type { OutboxService } from '../outbox/outboxService';
import { renderChatArchiveNotice } from './chatArchiveNoticeTemplate';

/**
 * The workspace name an archive notice shows. Until Bot Profiles v2, this bot's own profile; with v2 the unit's name,
 * whichever bot set it up (else a profile of the shared library, for a workspace that is a profile made after the switch).
 */
export async function chatArchiveScopeName(db: Pick<PrismaClient, 'botProfile' | 'unit' | 'botSetting'>, whatsAppAccountId: string,
  scopeId: string): Promise<string | undefined> {
  const v2 = (await readProfilesMode(db)).v2;
  const unit = v2 ? await db.unit.findFirst({ where: { id: scopeId, ...usableUnitWhere(whatsAppAccountId) }, select: { name: true } }) : null;
  return unit?.name ?? (await db.botProfile.findFirst({ where: { id: scopeId, ...usableProfileWhere(whatsAppAccountId, v2) }, select: { name: true } }))?.name;
}

export class ChatArchiveNoticeService {
  constructor(private readonly options: {
    runtimeBindingId: string;
    translatorFor?: (identityId: string, scopeId: string) => Promise<CommandContext['t']>;
    archiveUrl?: string | undefined;
    runtimeConfig: Pick<RuntimeConfigService, 'chatArchiveNoticeSettings'>;
    outbox: Pick<OutboxService, 'enqueue'>;
    noticePolicy?: (scopeId: string | undefined, actorId: string) => Promise<{ allowed: boolean; noticeTemplate?: string }>;
    resolveScopeName?: ((scopeId: string) => Promise<string | undefined>) | undefined;
  }) {}

  async sendForSelection(input: { scopeId: string; actorId: string; recipient: string; url: string; invocationId: string; displayName?: string | undefined; locale?: string | undefined }): Promise<void> {
    const t = await this.options.translatorFor?.(input.actorId, input.scopeId);
    if (!t || !input.recipient || input.recipient.endsWith('@g.us')) return;
    const policy = await this.options.noticePolicy?.(input.scopeId, input.actorId);
    if (!policy?.allowed) return;
    const settings = await this.options.runtimeConfig.chatArchiveNoticeSettings();
    const origin = settings.archiveUrl || this.options.archiveUrl;
    if (!origin) return;
    const text = renderChatArchiveNotice({ archiveUrl: origin, navigationUrl: input.url,
      template: policy.noticeTemplate || settings.scopeTemplates[input.scopeId] || settings.template,
      defaultSource: t('core.archive.webNotice', { archiveUrl: '{archiveUrl}', scopeName: '{scopeName}', userDisplayName: '{userDisplayName}' }),
      scopeName: await this.options.resolveScopeName?.(input.scopeId), userDisplayName: input.displayName });
    const key = 'chatarchive-selection:' + createHash('sha256').update(JSON.stringify([this.options.runtimeBindingId, input.actorId, input.invocationId])).digest('hex');
    await this.options.outbox.enqueue({ chatId: input.recipient, dedupeKey: key, deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payload: { kind: 'text', text, idempotencyKey: key } });
  }

  async sendForInvocation(ctx: CommandContext): Promise<void> {
    if (!ctx.actor) throw new Error('Chat archive notice requires an authoritative actor.');
    const settings = await this.options.runtimeConfig.chatArchiveNoticeSettings();
    settings.archiveUrl ||= this.options.archiveUrl ?? '';
    if (!settings.archiveUrl) return;
    const recipient = ctx.actor.identityAddress.deliveryChatId;
    if (!recipient || recipient.endsWith('@g.us')) throw new Error('Chat archive notice requires private delivery.');
    const scopes = [...new Set([ctx.scopeId, ctx.targets?.scope?.id].filter((id): id is string => Boolean(id)))];
    const scopeId = scopes.length === 1 ? scopes[0] : undefined;
    const policy = await this.options.noticePolicy?.(scopeId, ctx.actor.identityAddress.identityId);
    if (policy && !policy.allowed) return;
    const scopeName = scopeId ? await this.options.resolveScopeName?.(scopeId) : undefined;
    const text = renderChatArchiveNotice({
      archiveUrl: settings.archiveUrl,
      template: policy?.noticeTemplate || (scopeId ? settings.scopeTemplates[scopeId] : undefined) || settings.template,
      defaultSource: ctx.t('core.archive.webNotice', { archiveUrl: '{archiveUrl}', scopeName: '{scopeName}', userDisplayName: '{userDisplayName}' }),
      scopeName, userDisplayName: ctx.actor.identityAddress.displayName
    });
    const dedupeKey = `chatarchive-notice:${createHash('sha256').update([
      this.options.runtimeBindingId, ctx.actor.identityAddress.identityId, ctx.message.chatId, ctx.message.id
    ].join('\0')).digest('hex')}`;
    await this.options.outbox.enqueue({ dedupeKey, chatId: recipient, deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payload: { kind: 'text', text, idempotencyKey: dedupeKey,
        urlPreview: { url: settings.archiveUrl, title: ctx.t('core.archive.webNoticeTitle'), description: ctx.t('core.archive.webNoticeDescription') } }
    });
  }
}
