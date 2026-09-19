import { describe, expect, it } from 'vitest';
import { ChatArchiveNoticeService } from '../src/platform/chatArchive/chatArchiveNotice';
import { renderChatArchiveNotice, chatArchiveNoticeTemplateSchema } from '../src/platform/chatArchive/chatArchiveNoticeTemplate';
import { I18nService } from '../src/platform/i18n';
import { testMessageActor } from './identityAddressTestDouble';
import type { CommandContext } from '../src/adminBot/router/commandRouter';
import type { OutboxPayload } from '../src/platform/outbox/outboxService';

function context(scopeId?: string, locale = 'en'): CommandContext {
  const actor = testMessageActor('351900000001@c.us');
  actor.identityAddress.displayName = 'Alex';
  return { actor, scopeId, locale, t: new I18nService().translator(locale), message: { id: 'request-1', chatId: 'group@g.us' } } as CommandContext;
}
function harness(settings: { archiveUrl: string; template: string; scopeTemplates: Record<string, string> }) {
  const rows = new Map<string, { chatId: string; payload: OutboxPayload }>();
  const service = new ChatArchiveNoticeService({ runtimeBindingId: 'runtime', runtimeConfig: { chatArchiveNoticeSettings: async () => settings },
    resolveScopeName: async id => id === 'scope' ? 'Coast' : undefined,
    outbox: { enqueue: async input => { if (!rows.has(input.dedupeKey)) rows.set(input.dedupeKey, input); return input.dedupeKey; } }
  });
  return { service, rows };
}
const url = 'https://chatarchive.topomare.pt';

describe('private archive notice', () => {
  it('uses a scope override, renders all shared variables, and durably deduplicates a repeated invocation', async () => {
    const h = harness({ archiveUrl: url, template: 'Account', scopeTemplates: { scope: '{userDisplayName}, {scopeName}: {archiveUrl}' } });
    await h.service.sendForInvocation(context('scope'));
    await h.service.sendForInvocation(context('scope'));
    expect([...h.rows.values()]).toEqual([{ ...[...h.rows.values()][0], chatId: '351900000001@c.us', payload: {
      kind: 'text', text: `Alex, Coast: ${url}`, idempotencyKey: [...h.rows.keys()][0],
      urlPreview: { url, title: 'Topo & Maré Chat Archive', description: 'Browse the group history and personal conversations available to you.' }
    } }]);
    expect(h.rows.size).toBe(1);
  });
  it('uses the account default for missing or ambiguous scope and appends a missing canonical URL', async () => {
    const h = harness({ archiveUrl: url, template: 'Account {userDisplayName}', scopeTemplates: { scope: 'Scope' } });
    const ctx = context('scope');
    ctx.targets = { scope: { id: 'other', kind: 'scope', name: 'Scope', source: 'flag' } };
    await h.service.sendForInvocation(ctx);
    expect([...h.rows.values()][0]?.payload).toMatchObject({ text: `Account Alex\n\n${url}` });
    expect(renderChatArchiveNotice({ archiveUrl: url, defaultSource: 'Open {archiveUrl}', template: `Look at ${url}.evil` })).toBe(`Look at ${url}.evil\n\n${url}`);
  });
  it('uses localized defaults and cannot suppress the configured URL with an empty conditional result', async () => {
    const h = harness({ archiveUrl: url, template: '', scopeTemplates: {} });
    await h.service.sendForInvocation(context(undefined, 'pt-PT'));
    expect([...h.rows.values()][0]?.payload).toMatchObject({ text: expect.stringContaining('Arquivo de Conversas de Topo & Maré') });
    expect(renderChatArchiveNotice({ archiveUrl: url, defaultSource: 'Open {archiveUrl}', template: '{{#if scopeName}}Scope{{/if}}' })).toBe(url);
    expect(chatArchiveNoticeTemplateSchema.safeParse('{unknown}').success).toBe(false);
  });
});
