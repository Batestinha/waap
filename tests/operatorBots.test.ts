import { describe, expect, it, vi } from 'vitest';
import { operatorBotsOf } from '../src/platform/governance/operatorBots';

type Binding = { id: string; desiredRunning: boolean; displayName: string | null; whatsAppSession: { state: string } | null;
  account: { identityId: string | null; displayName: string | null } | null };

const employer: Binding = { id: 'bot-a', desiredRunning: true, displayName: 'Binding A', whatsAppSession: { state: 'READY' },
  account: { identityId: 'identity-a', displayName: 'Bot A' } };
const worker: Binding = { id: 'bot-b', desiredRunning: true, displayName: 'Binding B', whatsAppSession: { state: 'DISCONNECTED' },
  account: { identityId: 'identity-b', displayName: null } };
const stopped: Binding = { id: 'bot-c', desiredRunning: false, displayName: null, whatsAppSession: { state: 'READY' },
  account: { identityId: 'identity-c', displayName: null } };
const neverLinked: Binding = { id: 'console', desiredRunning: false, displayName: 'Console', whatsAppSession: null,
  account: { identityId: null, displayName: null } };

function fakeDb(bindings: Binding[]) {
  return { runtimeBinding: { findMany: vi.fn(async () => bindings) } };
}

/** The identity service: the addresses it keeps for each identity, and an error for one it doesn't know. */
function fakeIdentities(known: Record<string, string[]> = {
  'identity-a': ['111@s.whatsapp.net', '9001@lid'],
  'identity-b': ['222@s.whatsapp.net', '222@c.us', '9002@lid'],
  'identity-c': ['9003@lid'],
  'somebody-else': ['333@lid']
}) {
  return { resolveStableIdentityById: vi.fn(async (identityId: string) => {
    if (!known[identityId]) throw new Error(`Authoritative identity ${identityId} is unavailable.`);
    return { identityId, aliases: known[identityId] };
  }) };
}
const bots = (db: ReturnType<typeof fakeDb>, bindingId: string, identities = fakeIdentities()) =>
  operatorBotsOf(db as never, identities as never, bindingId);

describe('operatorBotsOf', () => {
  it('lists every linked bot with all its addresses, also a stopped one and one outside any crew', async () => {
    const db = fakeDb([employer, worker, stopped, neverLinked]);
    await expect(bots(db, 'bot-a')).resolves.toEqual([
      { identityId: 'identity-a', wids: ['111@s.whatsapp.net', '9001@lid'], displayName: 'Bot A', current: true, running: true },
      { identityId: 'identity-b', wids: ['222@s.whatsapp.net', '222@c.us', '9002@lid'], displayName: 'Binding B', current: false, running: false },
      { identityId: 'identity-c', wids: ['9003@lid'], current: false, running: false }
    ]);
  });

  it('is the same list whichever bot asks, except for which one is current', async () => {
    const db = fakeDb([employer, worker, stopped]);
    const asWorker = await bots(db, 'bot-b');
    expect(asWorker.map((bot) => [bot.identityId, bot.current])).toEqual([['identity-a', false], ['identity-b', true], ['identity-c', false]]);
  });

  it('throws instead of returning a list that could be missing a bot', async () => {
    await expect(bots(fakeDb([employer, worker]), 'console')).rejects.toThrow('not available');
    await expect(bots(fakeDb([employer, neverLinked]), 'console')).rejects.toThrow('not available');
    await expect(bots(fakeDb([employer, worker]), 'bot-a', fakeIdentities({ 'identity-a': ['111@s.whatsapp.net'] }))).rejects.toThrow('identity-b is unavailable');
    const bindingsFail = fakeDb([employer]);
    bindingsFail.runtimeBinding.findMany.mockRejectedValueOnce(new Error('database away'));
    await expect(bots(bindingsFail, 'bot-a')).rejects.toThrow('database away');
  });
});
