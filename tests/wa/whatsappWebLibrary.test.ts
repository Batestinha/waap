import { afterEach, describe, expect, it, vi } from 'vitest';
import { whatsappWebLibrary as lib } from '../../src/platform/transport/whatsappWebLibrary';
import { readWhatsAppWebVersion } from '../../src/platform/transport/whatsappWebVersion';
import type { PrivateProbePage } from '../../src/platform/transport/privateProbes';

const page: PrivateProbePage = { evaluate: async (fn, ...args) => fn(...args) };
const group = '100@g.us';
const user = '123@c.us';
const lid = '456@lid';
function install(overrides: Record<string, unknown> = {}) {
  const sdk = { isInjected: true, isReady: true, ...overrides };
  vi.stubGlobal('WPP', sdk);
  return sdk;
}
afterEach(() => vi.unstubAllGlobals());

describe('public linked Web library', () => {
  it('reads the existing viewer build through the upstream Client', async () => {
    vi.stubGlobal('window', { Debug: { VERSION: '2.3000.1234' } });
    await expect(readWhatsAppWebVersion(page)).resolves.toBe('2.3000.1234');
  });

  it('requests exactly one pairing code before login and preserves a structured refusal', async () => {
    const request = vi.fn().mockResolvedValueOnce('ABCDEFGH').mockRejectedValueOnce({ type: { value: { text: 'rate-overlimit', code: 429 } } });
    install({ isReady: false, conn: { genLinkDeviceCodeForPhoneNumber: request } });
    await expect(lib.pairingCode(page, '10000000000', false, 1000)).resolves.toBe('ABCDEFGH');
    expect(request).toHaveBeenCalledExactlyOnceWith('10000000000', false);
    await expect(lib.pairingCode(page, '10000000000', false, 1000)).rejects.toMatchObject({ statusCode: 429 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('binds add receipts to the requested person across phone and LID addresses', async () => {
    const issued = { code: 403, wid: lid, message: 'invite required', invite_code: 'issued', invite_code_exp: 2_000_000_000 };
    const add = vi.fn().mockResolvedValueOnce({ [lid]: issued }).mockResolvedValueOnce({ 'other@lid': { ...issued, wid: 'other@lid' } });
    const members = vi.fn().mockResolvedValue([]);
    install({ group: { iAmAdmin: async () => true, getParticipants: members, addParticipants: add },
      contact: { getPnLidEntry: async () => ({ lid: { _serialized: lid }, phoneNumber: { _serialized: user } }) } });
    await expect(lib.addParticipant(page, group, user)).resolves.toMatchObject(issued);
    await expect(lib.addParticipant(page, group, user)).rejects.toThrow('Missing WhatsApp participant add receipt');
    members.mockResolvedValueOnce([{ id: lid }]);
    await expect(lib.addParticipant(page, group, user)).resolves.toMatchObject({ code: 409 });
    expect(add).toHaveBeenCalledTimes(2);
  });

  it('sends one recipient-bound V4 card and requires valid expiry and delivery evidence', async () => {
    const send = vi.fn().mockResolvedValueOnce({ id: 'card', ack: 1 }).mockResolvedValueOnce({ id: 'queued', ack: 0 });
    install({ chat: { sendGroupInviteMessage: send } });
    const exp = Math.floor(Date.now() / 1000) + 600;
    await expect(lib.inviteParticipant(page, group, user, 'issued', exp, 'Welcome')).resolves.toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(user, { groupId: group, inviteCode: 'issued', inviteCodeExpiration: exp, caption: 'Welcome', waitForAck: true });
    await expect(lib.inviteParticipant(page, group, user, 'issued', exp)).resolves.toBe(false);
    await expect(lib.inviteParticipant(page, group, user, 'issued', 0)).rejects.toThrow('expiry');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('reads model accessors and preserves the first numeric poll option', async () => {
    const key = Object.create({ id: 'key', _serialized: 'true_100@g.us_key', remote: group, fromMe: true });
    const cached = Object.create({ id: key, t: 17, type: 'chat', body: 'from model', ack: 2, from: user,
      serialize: () => ({ customField: 'retained' }) });
    install({ chat: { getMessages: async () => [cached], getVotes: async () => ({
      msgId: 'poll', chatId: group, votes: [{ sender: user, timestamp: 19, selectedOptions: [0] }]
    }) } });
    expect(await lib.messages(page, group, { limit: 1 })).toMatchObject([{ body: 'from model', t: 17, ack: 2,
      id: { id: 'key', fromMe: true, remote: group }, customField: 'retained' }]);
    expect(await lib.pollVotes(page, 'poll')).toMatchObject([{ selectedOptions: [{ localId: 0 }] }]);
  });

  it('continues past filtered messages and overlapping pages, tracking original WhatsApp IDs', async () => {
    const msg = (n: number, fromMe: boolean) => ({ id: { id: String(n), _serialized: String(n), remote: group, fromMe }, t: n, from: group });
    const first = Array.from({ length: 20 }, (_, i) => msg(20 + i, true));
    const getMessages = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce([msg(18, false), msg(19, false), first[0]]);
    install({ chat: { getMessages } });
    expect((await lib.messages(page, group, { limit: 2, fromMe: false })).map(m => m.id._serialized)).toEqual(['18', '19']);
    expect(getMessages.mock.calls[1]).toEqual([group, { count: 20, direction: 'before', id: '20' }]);
  });
});
