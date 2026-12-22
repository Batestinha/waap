import { describe, expect, it, vi } from 'vitest';
import { paginateInlineMentionMessage, splitTemplateTransportText } from '../src/platform/templates/resolvedMessage';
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
  it('keeps old queued payload boundaries and recipients unchanged', () => {
    const first = 'A'.repeat(3490);
    const options = { mentionedWids: ['123@c.us'], idempotencyKey: 'old-receipt' };
    expect(splitTemplateTransportText(`${first}\n\nSecond chunk`, options)).toEqual([
      { text: first, options }, { text: 'Second chunk', options }
    ]);
  });
  it('splits opted-in bodies atomically while retaining delivery options on every page', () => {
    const text = `${'😀'.repeat(3498)} @123456789 ${'A'.repeat(3500)} @all @456789@g.us`;
    const pages = splitTemplateTransportText(text, { inlineMentions: true, mentionedWids: ['123456789@c.us'],
      mentionAll: true, groupMentions: [{ groupJid: '456789@g.us', groupSubject: 'Walks' }],
      idempotencyKey: 'receipt', waitForServerAck: true });
    expect(pages.map(page => page.text).join('')).toBe(text);
    for (const page of pages) {
      expect([...page.text].length).toBeLessThanOrEqual(3500);
      expect(page.options).toMatchObject({ inlineMentions: true, idempotencyKey: 'receipt', waitForServerAck: true });
      expect(Boolean(page.options?.mentionedWids?.length)).toBe(page.text.includes('@123456789'));
      expect(Boolean(page.options?.mentionAll)).toBe(page.text.includes('@all'));
      expect(Boolean(page.options?.groupMentions?.length)).toBe(page.text.includes('@456789@g.us'));
    }
  });
});

describe('plugin configuration migrations', () => {
  it('backs up original layers in the same transaction and runs once per account', async () => {
    let backup: any;
    const source = { messages: { mentionEligible: false, publication: 'Custom prose' } };
    const tx = {
      pluginDataRecord: { findFirst: vi.fn(async () => backup ? { id: 'backup' } : null), create: vi.fn(async (input: any) => { backup = input.data; }) },
      botProfile: { findMany: vi.fn(async () => [{ id: 'scope-a', parentProfileId: null }]) },
      pluginInstance: { findMany: vi.fn(async () => [{ id: 'instance-a', botProfileId: 'scope-a', configJson: source }]), update: vi.fn() },
      pluginIdentityConfig: { findMany: vi.fn(async () => []) },
      languagePackInstallation: { findMany: vi.fn(async () => []) }
    };
    const db = { $transaction: vi.fn(async (operation: any) => operation(tx)) };
    const migrate = pluginConfigurationMigrator(db as never, 'official.poll-assistant', 'account-a');
    const transform = vi.fn((input: any) => { input.layers[0].config.messages.publication = '{{default}}'; return [{ profileId: 'scope-a', config: input.layers[0].config }]; });
    expect(await migrate('messages-v2', transform)).toMatchObject({ changed: 1 });
    expect(backup.valueJson.layers[0].config.messages.publication).toBe('Custom prose');
    expect(source.messages.publication).toBe('Custom prose');
    expect(tx.botProfile.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { whatsAppAccountId: 'account-a' } }));
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable', timeout: 30000 });
    expect(await migrate('messages-v2', transform)).toMatchObject({ changed: 0 });
    expect(transform).toHaveBeenCalledTimes(1);
  });
  it('rejects another account, an unknown identity, or conflicting layer updates', () => {
    const scopes = new Set(['scope-a']); const identities = new Set(['person-a']);
    expect(() => validateConfigurationPatches([{ profileId: 'scope-b', config: {} }], scopes, identities, scopes)).toThrow('account scope');
    expect(() => validateConfigurationPatches([{ profileId: null, identityId: 'person-b', config: {} }], scopes, identities, scopes)).toThrow('unknown owner');
    expect(() => validateConfigurationPatches([{ profileId: 'scope-a', config: {} }, { profileId: 'scope-a', config: {} }], scopes, identities, scopes)).toThrow('duplicate');
  });
});
