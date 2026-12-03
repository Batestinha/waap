import { describe, expect, it, vi } from 'vitest';
import { operatorBotsOf } from '../src/platform/governance/operatorBots';

type Binding = { id: string; desiredRunning: boolean; displayName: string | null; whatsAppSession: { state: string } | null;
  account: { identityId: string | null; wid: string | null; displayName: string | null } | null };

const employer: Binding = { id: 'bot-a', desiredRunning: true, displayName: 'Binding A', whatsAppSession: { state: 'READY' },
  account: { identityId: 'identity-a', wid: '111@s.whatsapp.net', displayName: 'Bot A' } };
const worker: Binding = { id: 'bot-b', desiredRunning: true, displayName: 'Binding B', whatsAppSession: { state: 'DISCONNECTED' },
  account: { identityId: 'identity-b', wid: '222@s.whatsapp.net', displayName: null } };
const stopped: Binding = { id: 'bot-c', desiredRunning: false, displayName: null, whatsAppSession: { state: 'READY' },
  account: { identityId: 'identity-c', wid: null, displayName: null } };
const neverLinked: Binding = { id: 'console', desiredRunning: false, displayName: 'Console', whatsAppSession: null,
  account: { identityId: null, wid: null, displayName: null } };

function fakeDb(bindings: Binding[]) {
  return {
    runtimeBinding: { findMany: vi.fn(async () => bindings) },
    waIdentityAlias: { findMany: vi.fn(async ({ where }: { where: { identityId: { in: string[] } } }) => [
      { identityId: 'identity-a', wid: '111@s.whatsapp.net' },
      { identityId: 'identity-a', wid: '9001@lid' },
      { identityId: 'identity-b', wid: '222@c.us' },
      { identityId: 'identity-b', wid: '9002@lid' },
      { identityId: 'identity-c', wid: '9003@lid' },
      { identityId: 'somebody-else', wid: '333@lid' }
    ].filter((alias) => where.identityId.in.includes(alias.identityId))) }
  };
}

describe('operatorBotsOf', () => {
  it('lists every linked bot with all its addresses, also a stopped one and one outside any crew', async () => {
    const db = fakeDb([employer, worker, stopped, neverLinked]);
    await expect(operatorBotsOf(db as never, 'bot-a')).resolves.toEqual([
      { identityId: 'identity-a', wids: ['111@s.whatsapp.net', '9001@lid'], displayName: 'Bot A', current: true, running: true },
      { identityId: 'identity-b', wids: ['222@s.whatsapp.net', '222@c.us', '9002@lid'], displayName: 'Binding B', current: false, running: false },
      { identityId: 'identity-c', wids: ['9003@lid'], current: false, running: false }
    ]);
  });

  it('is the same list whichever bot asks, except for which one is current', async () => {
    const db = fakeDb([employer, worker, stopped]);
    const asWorker = await operatorBotsOf(db as never, 'bot-b');
    expect(asWorker.map((bot) => [bot.identityId, bot.current])).toEqual([['identity-a', false], ['identity-b', true], ['identity-c', false]]);
  });

  it('throws instead of returning a list that could be missing a bot', async () => {
    await expect(operatorBotsOf(fakeDb([employer, worker]) as never, 'console')).rejects.toThrow('not available');
    await expect(operatorBotsOf(fakeDb([employer, neverLinked]) as never, 'console')).rejects.toThrow('not available');
    const aliasesFail = fakeDb([employer]);
    aliasesFail.waIdentityAlias.findMany.mockRejectedValueOnce(new Error('database away'));
    await expect(operatorBotsOf(aliasesFail as never, 'bot-a')).rejects.toThrow('database away');
    const bindingsFail = fakeDb([employer]);
    bindingsFail.runtimeBinding.findMany.mockRejectedValueOnce(new Error('database away'));
    await expect(operatorBotsOf(bindingsFail as never, 'bot-a')).rejects.toThrow('database away');
  });
});
