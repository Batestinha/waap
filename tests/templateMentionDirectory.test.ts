import { afterEach, describe, expect, it, vi } from 'vitest';
import { TemplateMentionDirectory } from '../src/platform/operatorConsole/templateMentionDirectory';
import { PluginConsoleGroupDirectory } from '../src/platform/operatorConsole/pluginConsoleGroupDirectory';

describe('scoped template mention directory', () => {
  afterEach(() => vi.restoreAllMocks());
  it('searches current members, excludes unrelated contacts and bots, and pages cached results', async () => {
    const covered = vi.spyOn(PluginConsoleGroupDirectory.prototype, 'covered').mockResolvedValue([
      { chatId: '123@g.us', displayName: 'Walks' }
    ] as never);
    const detail = vi.fn(async () => ({ participants: [
      ...Array.from({ length: 35 }, (_, n) => ({ identityId: `member-${n}`, displayName: `Member ${String(n).padStart(2, '0')}` })),
      { identityId: 'bot', isBot: true, displayName: 'Bot' }
    ], contacts: [{ identityId: 'outside', displayName: 'Private unrelated contact' }] }));
    const directory = new TemplateMentionDirectory({} as never, detail);
    const context = { runtimeBindingId: 'runtime-a', whatsAppAccountId: 'account-a' };
    const query = { scopeId: 'scope-a', query: '', offset: 0, people: true, groups: true };
    const first = await directory.search(context, query);
    expect(first.items).toHaveLength(30); expect(first.nextOffset).toBe(30);
    const second = await directory.search(context, { ...query, offset: 30 });
    expect(second.items).toHaveLength(6);
    expect([...first.items, ...second.items].map(item => item.label)).not.toContain('Private unrelated contact');
    expect([...first.items, ...second.items].map(item => item.label)).not.toContain('Bot');
    expect(detail).toHaveBeenCalledTimes(1);
    expect(covered).toHaveBeenCalledTimes(2);
  });
  it('rechecks scope authorization before using a cached directory', async () => {
    vi.spyOn(PluginConsoleGroupDirectory.prototype, 'covered').mockRejectedValue(new Error('Scope belongs to another account'));
    const detail = vi.fn();
    const directory = new TemplateMentionDirectory({} as never, detail);
    await expect(directory.search({ runtimeBindingId: 'runtime-a', whatsAppAccountId: 'account-a' },
      { scopeId: 'scope-b', query: '', offset: 0, people: true, groups: true })).rejects.toThrow('another account');
    expect(detail).not.toHaveBeenCalled();
  });
});
