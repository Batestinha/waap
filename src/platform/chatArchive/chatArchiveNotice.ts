import { createHash } from 'node:crypto';
import { OutboxDeliveryClass } from '@prisma/client';
import type { CommandContext } from '../../adminBot/router/commandRouter';
import type { RuntimeConfigService } from '../config/configModel';
import type { OutboxService } from '../outbox/outboxService';
import { renderChatArchiveNotice } from './chatArchiveNoticeTemplate';

export class ChatArchiveNoticeService {
  constructor(private readonly options: {
    runtimeBindingId: string;
    archiveUrl?: string | undefined;
    runtimeConfig: Pick<RuntimeConfigService, 'chatArchiveNoticeSettings'>;
    outbox: Pick<OutboxService, 'enqueue'>;
    noticePolicy?: (scopeId: string | undefined, actorId: string) => Promise<{ allowed: boolean; noticeTemplate?: string }>;
    resolveScopeName?: ((scopeId: string) => Promise<string | undefined>) | undefined;
  }) {}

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
