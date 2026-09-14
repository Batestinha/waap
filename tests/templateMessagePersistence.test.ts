import { describe, expect, it, vi } from 'vitest';
import { paginateInlineMentionMessage } from '../src/platform/templates/resolvedMessage';
import { pluginConfigurationMigrator, validateConfigurationPatches } from '../src/platform/pluginRuntime/manager/pluginConfigurationMigration';

describe('resolved template delivery', () => {
  it('keeps emoji and mentions intact with only the recipients present on each page', () => {
    const pages = paginateInlineMentionMessage({ text: '😀😀 @123456789 next @all @456789@g.us',
      mentionedWids: ['123456789@c.us'], mentionAll: true,
      groupMentions: [{ groupJid: '456789@g.us', groupSubject: 'Walks' }] }, 15);
    expect(pages.map(page => page.text).join('')).toBe('😀😀 @123456789 next @all @456789@g.us');
    for (const page of pages) {
      expect([...page.text].length).toBeLessThanOrEqual(15);
      expect(Boolean(page.mentionedWids?.length)).toBe(page.text.includes('@123456789'));
      expect(Boolean(page.mentionAll)).toBe(page.text.includes('@all'));
      expect(Boolean(page.groupMentions?.length)).toBe(page.text.includes('@456789@g.us'));
    }
  });
  it('does not turn ordinary at-sign text or longer numbers into mentions', () => {
    expect(paginateInlineMentionMessage({ text: '@1234 @all', mentionedWids: ['123@c.us'] }))
      .toEqual([{ text: '@1234 @all' }]);
  });
});

describe('plugin configuration migrations', () => {
  it('backs up original layers in the same transaction and runs once per account', async () => {
    let backup: any;
    const source = { messages: { mentionEligible: false, publication: 'Custom prose' } };
    const tx = {
      pluginDataRecord: { findFirst: vi.fn(async () => backup ? { id: 'backup' } : null), create: vi.fn(async (input: any) => { backup = input.data; }) },
      scope: { findMany: vi.fn(async () => [{ id: 'scope-a', parentScopeId: null }]) },
      pluginInstance: { findMany: vi.fn(async () => [{ id: 'instance-a', scopeId: 'scope-a', configJson: source }]), update: vi.fn() },
      pluginIdentityConfig: { findMany: vi.fn(async () => []) }
    };
    const db = { $transaction: vi.fn(async (operation: any) => operation(tx)) };
    const migrate = pluginConfigurationMigrator(db as never, 'official.poll-assistant', 'account-a');
    const transform = vi.fn((input: any) => { input.layers[0].config.messages.publication = '{{default}}'; return [{ scopeId: 'scope-a', config: input.layers[0].config }]; });
    expect(await migrate('messages-v2', transform)).toMatchObject({ changed: 1 });
    expect(backup.valueJson.layers[0].config.messages.publication).toBe('Custom prose');
    expect(source.messages.publication).toBe('Custom prose');
    expect(tx.scope.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { whatsAppAccountId: 'account-a' } }));
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable', timeout: 30000 });
    expect(await migrate('messages-v2', transform)).toMatchObject({ changed: 0 });
    expect(transform).toHaveBeenCalledTimes(1);
  });
  it('rejects another account, an unknown identity, or conflicting layer updates', () => {
    const scopes = new Set(['scope-a']); const identities = new Set(['person-a']);
    expect(() => validateConfigurationPatches([{ scopeId: 'scope-b', config: {} }], scopes, identities, scopes)).toThrow('account scope');
    expect(() => validateConfigurationPatches([{ scopeId: null, identityId: 'person-b', config: {} }], scopes, identities, scopes)).toThrow('unknown owner');
    expect(() => validateConfigurationPatches([{ scopeId: 'scope-a', config: {} }, { scopeId: 'scope-a', config: {} }], scopes, identities, scopes)).toThrow('duplicate');
  });
});
