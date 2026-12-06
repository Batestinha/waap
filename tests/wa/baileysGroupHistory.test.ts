import { EventEmitter } from 'node:events';
import { createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import * as baileys from '@whiskeysockets/baileys';
import type { BinaryNode, WASocket, WAMessage, proto } from '@whiskeysockets/baileys';
import { describe, expect, it, vi } from 'vitest';
import { readGroupHistoryAudience, selectGroupHistoryMessages } from '../../src/platform/transport/baileysGroupHistory';
import { fetchPreJoinGroupMessages, linkedGroupTextMessages } from '../../src/platform/transport/baileysGroupHistorySource';
import type { NormalizedMessage } from '../../src/platform/transport/transportTypes';
import { sendBaileysGroupHistory } from '../../src/platform/transport/baileysGroupHistorySender';

const group = '123456789-123@g.us';
const own = '11111@s.whatsapp.net';
const peer = '22222@s.whatsapp.net';
const peerLid = '55555@lid';
const at = Math.floor(Date.now() / 1000) - 25;
const node = (tag: string, attrs: Record<string, string> = {}, content: BinaryNode[] = []): BinaryNode => ({ tag, attrs, content });
const props = (code: string, value: string) => node('props', {}, [node('prop', { config_code: code, config_value: value })]);
const message = (id: string, t: number, content: proto.IMessage): WAMessage => ({
  key: { remoteJid: group, id, participant: own, fromMe: true }, messageTimestamp: t, status: 2, message: content
});

function fixture() {
  const member = node('participant', { jid: peerLid, phone_number: peer, join_time: String(at) });
  const metadata = node('group', { id: group, addressing_mode: 'lid' }, [
    node('participant', { jid: own, type: 'admin' }), member, node('participant', { jid: '33333@lid' })
  ]);
  const state = { rollout: true, failAck: false, rejectNotice: false, mismatchedDeviceHash: false, foreignDevice: false, dropEncryption: false, losePermissionOnRecheck: false };
  let metadataReads = 0;
  const sent: BinaryNode[] = [];
  let ciphertext: Buffer | undefined;
  let bundle: proto.IMessage | undefined;
  const socket = {
    user: { id: own }, authState: { creds: { me: { id: own } } },
    query: vi.fn(async (request: BinaryNode) => {
      if (request.tag === 'message') {
        sent.push(request);
        return node('ack', { from: group, id: request.attrs.id!, class: 'message', ...(state.failAck ? { code: '403' } : {}), ...(state.mismatchedDeviceHash ? { phash: 'changed' } : {}) });
      }
      if (request.attrs.xmlns === 'w:g2') {
        if (++metadataReads === 2 && state.losePermissionOnRecheck) member.attrs.group_history_sent = 'true';
        return node('iq', { type: 'result' }, [metadata]);
      }
      const requestProps = baileys.getBinaryNodeChild(request, 'props')!;
      return node('iq', { type: 'result' }, [props(requestProps.attrs.group ? '30905' : '26451', state.rollout ? '1' : '0')]);
    }),
    async waUploadToServer(path: string) { ciphertext = await readFile(path); return { directPath: '/fixture' }; },
    getUSyncDevices: vi.fn(async () => [{ jid: state.foreignDevice ? '33333:2@lid' : '55555:2@lid' }, { jid: '11111:1@s.whatsapp.net' }]),
    assertSessions: vi.fn(async () => true),
    async createParticipantNodes(targets: string[], payload: proto.IMessage, attrs: Record<string, string>, selfCopy: proto.IMessage) {
      expect(selfCopy.deviceSentMessage).toEqual({ destinationJid: group, message: payload });
      bundle = payload;
      return { nodes: state.dropEncryption ? [] : targets.map(jid => node('to', { jid }, [node('enc', attrs)])), shouldIncludeDeviceIdentity: false };
    },
    waitForMessage: vi.fn(async (id: string) => node('ack', { from: group, class: 'message', id, ...(state.rejectNotice ? { error: '406' } : {}) })),
    relayMessage: vi.fn(async () => 'notice')
  };
  return { socket: socket as unknown as WASocket, state, member, sent, socketMock: socket,
    ciphertext: () => ciphertext!, bundle: () => bundle!.messageHistoryBundle! };
}

describe('Baileys group history', () => {
  it('accepts a positively named post-join property on a linked device', async () => {
    const f = fixture();
    f.socketMock.query.mockResolvedValueOnce(node('iq', { type: 'result' }, [node('props', {}, [
      node('prop', { name: 'group_history_send_after_join', value: 'true' }),
      node('prop', { name: 'group_history_message_count_limit', value: '25' })
    ])]));
    expect(await readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 2)).toMatchObject({ maxMessages: 25, receivers: [peerLid] });
  });

  it('uses the direct-add rollout only for the verified add and refuses older membership', async () => {
    const f = fixture();
    const addProps = () => node('iq', { type: 'result' }, [props('15313', '1')]);
    f.socketMock.query.mockResolvedValueOnce(addProps());
    expect(await readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 2, [], at)).toMatchObject({ receivers: [peerLid] });
    f.socketMock.query.mockResolvedValueOnce(addProps());
    expect(await readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 2, [], at + 1)).toBeUndefined();
    delete f.member.attrs.join_time;
    f.socketMock.query.mockResolvedValueOnce(addProps());
    expect((await readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 2, [], at))?.joinTime).toBe(at);
    f.socketMock.query.mockResolvedValueOnce(addProps());
    const previousShare = message('shared', at + 1, { messageHistoryNotice: { messageHistoryMetadata: { historyReceivers: [peerLid] } } });
    expect(await readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 2, [previousShare], at)).toBeUndefined();
    f.socketMock.query.mockResolvedValueOnce(addProps()).mockResolvedValueOnce(node('iq', { type: 'result' }, [props('23245', '1')]));
    expect(await readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 2)).toBeNull();
  });

  it('reads the paired phone in two scoped pages and removes the event listener', async () => {
    const f = fixture();
    const events = new EventEmitter();
    const read = vi.fn(async (_take: number, anchor: WAMessage['key']) => {
      const first = anchor.id === 'join';
      const id = first ? 'request-1' : 'request-2';
      const rows = first ? Array.from({ length: 50 }, (_, i) => message(String(i), at - i - 1, { conversation: 'visible' }))
        : [message('last', at - 51, { conversation: 'older' })];
      const emit = (session: string, messages: WAMessage[]) => events.emit('messaging-history.set', {
        syncType: baileys.proto.HistorySync.HistorySyncType.ON_DEMAND, peerDataRequestSessionId: session, messages
      });
      emit('other-request', [message('other', at - 1, { conversation: 'other' })]);
      emit(id, [...rows, { ...rows[0]!, key: { remoteJid: '999@g.us', id: 'foreign' } }]);
      return id;
    });
    Object.assign(f.socket, { ev: events, fetchMessageHistory: read });
    const join = message('join', at, {});
    const result = await fetchPreJoinGroupMessages(baileys, f.socket, group, at, 100, [join]);
    expect(result).toHaveLength(51);
    expect(result.some(m => m.key.id === 'other' || m.key.id === 'foreign')).toBe(false);
    expect(read).toHaveBeenNthCalledWith(1, 50, join.key, at);
    expect(read).toHaveBeenNthCalledWith(2, 50, result[49]!.key, at - 50);
    expect(events.listenerCount('messaging-history.set')).toBe(0);
  });

  it('shares confirmed plain group text the same account\'s native session saw live', async () => {
    const f = fixture();
    const text = 'confirmed pre-join text';
    const msg = {
      id: `true_${group}_CONFIRMED1`, chatId: group, transportProviderId: 'whatsmeow', fromMe: true, type: 'chat',
      body: text, hasMedia: false, timestamp: new Date((at - 3) * 1000), authorWid: own
    } as unknown as NormalizedMessage;
    const source = { account: '11111@c.us', messages: [msg] };
    const read = vi.fn(async () => source).mockResolvedValueOnce({ ...source, messages: [] });
    await expect(sendBaileysGroupHistory(baileys, f.socket, group, [peer], 100, [], read))
      .resolves.toMatchObject({ providerId: 'baileys', sharedMessageCount: 1 });
    expect(read).toHaveBeenCalledWith(group, 100);
    expect(read).toHaveBeenCalledTimes(2);
    const only = (partial: Partial<NormalizedMessage>) => linkedGroupTextMessages(baileys, f.socket, group,
      { ...source, messages: [{ ...msg, ...partial }] }, own);
    expect(only({})).toEqual([{ key: { remoteJid: group, id: 'CONFIRMED1', fromMe: true, participant: own },
      messageTimestamp: at - 3, status: 2, message: { conversation: text } }]);
    expect(linkedGroupTextMessages(baileys, f.socket, group, { ...source, account: '99999@c.us' }, own)).toEqual([]);
    expect(only({ chatId: '999@g.us' })).toEqual([]);
    expect(only({ id: `true_999@g.us_CONFIRMED1` })).toEqual([]);
    expect(only({ id: `false_${group}_CONFIRMED1` })).toEqual([]);
    expect(only({ transportProviderId: 'baileys' } as Partial<NormalizedMessage>)).toEqual([]);
    expect(only({ hasMedia: true })).toEqual([]);
    expect(only({ isHistoryMessage: true } as Partial<NormalizedMessage>)).toEqual([]);
    expect(only({ historyBundleMessageId: 'earlier-share' })).toEqual([]);
    expect(only({ type: 'image' } as Partial<NormalizedMessage>)).toEqual([]);
    expect(only({ body: '' })).toEqual([]);
    expect(only({ timestamp: new Date(Number.NaN) })).toEqual([]);
    f.state.rollout = false;
    read.mockClear();
    expect((await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 100, [], read)).skippedReason).toBe('history-disabled');
    expect(read).not.toHaveBeenCalled();
  });

  it('encrypts a decodable newest-first pre-join bundle to the requested devices and sends the group a notice', async () => {
    const f = fixture();
    const rows = [
      message('one', at - 8, { conversation: 'first' }), message('two', at - 2, { extendedTextMessage: { text: 'second' } }),
      message('after', at + 1, { conversation: 'after joining' }),
      message('expired', at - 15 * 86400, { conversation: 'outside window' }),
      message('ephemeral', at - 5, { ephemeralMessage: { message: { conversation: 'private' } } })
    ];
    await expect(sendBaileysGroupHistory(baileys, f.socket, group, [peer], 100, rows))
      .resolves.toMatchObject({ historyReceiverCount: 1, nonHistoryReceiverCount: 0, sharedMessageCount: 2 });
    const bundle = f.bundle();
    expect(bundle.mimetype).toBe('application/protobuf');
    expect(bundle.messageHistoryMetadata?.historyReceivers).toEqual([peerLid]);
    expect(f.sent[0]?.attrs.to).toBe(group);
    expect(f.sent[0]?.attrs.type).toBe('media');
    expect(f.socketMock.getUSyncDevices).toHaveBeenCalledWith([peerLid, own], false, false);
    expect(baileys.getBinaryNodeChild(f.sent[0]!, 'enc')).toEqual({ tag: 'enc', attrs: { v: '2', type: 'skmsg', mediatype: 'group_history' } });
    const fanout = baileys.getBinaryNodeChild(f.sent[0]!, 'participants')!;
    expect(baileys.getBinaryNodeChild(baileys.getBinaryNodeChild(fanout, 'to')!, 'enc')?.attrs.mediatype).toBe('group_history');
    expect(f.socketMock.relayMessage).toHaveBeenCalledWith(group, { messageHistoryNotice: { messageHistoryMetadata: bundle.messageHistoryMetadata } },
      { messageId: expect.any(String) });
    const keys = Buffer.from(hkdfSync('sha256', bundle.mediaKey!, Buffer.alloc(32), 'Group History', 112));
    const encrypted = f.ciphertext();
    const payload = encrypted.subarray(0, -10);
    const mac = createHmac('sha256', keys.subarray(48, 80)).update(keys.subarray(0, 16)).update(payload).digest();
    expect(encrypted.subarray(-10)).toEqual(mac.subarray(0, 10));
    const cipher = createDecipheriv('aes-256-cbc', keys.subarray(16, 48), keys.subarray(0, 16));
    const decoded = inflateSync(Buffer.concat([cipher.update(payload), cipher.final()]));
    // Both synthetic records fit a one-byte protobuf length. Decode with the actual installed schema.
    const decodedIds: string[] = [];
    for (let offset = 0; offset < decoded.length;) {
      expect(decoded[offset++]).toBe(10);
      const length = decoded[offset++]!;
      decodedIds.push(baileys.proto.WebMessageInfo.decode(decoded.subarray(offset, offset + length)).key!.id!);
      offset += length;
    }
    expect(decodedIds).toEqual(['two', 'one']);
    const wire = baileys.proto.Message.encode({ messageHistoryBundle: bundle }).finish();
    const meta = baileys.proto.Message.decode(wire).messageHistoryBundle!.messageHistoryMetadata!;
    expect(Number(meta.oldestMessageTimestampInBundle)).toBe(at - 8);
  });

  it.each(['rollout', 'old join', 'already sent', 'nonmember', 'self'] as const)('rejects %s before upload', async reason => {
    const f = fixture();
    if (reason === 'rollout') f.state.rollout = false;
    if (reason === 'old join') f.member.attrs.join_time = '1';
    if (reason === 'already sent') f.member.attrs.group_history_sent = '1';
    const who = reason === 'self' ? own : reason === 'nonmember' ? '99999@lid' : peer;
    expect(await readGroupHistoryAudience(baileys, f.socket, group, [who], at + 30)).toBe(reason === 'rollout' ? null : undefined);
  });

  it('uses the timestamp on the matching WhatsApp add notice when group metadata omits the join time', async () => {
    const f = fixture();
    delete f.member.attrs.join_time;
    const add: WAMessage = { key: { remoteJid: group, id: 'notice' }, messageTimestamp: at,
      messageStubType: baileys.WAMessageStubType.GROUP_PARTICIPANT_ADD,
      messageStubParameters: [JSON.stringify({ id: peerLid, phoneNumber: peer })] };
    const verify = (rows: WAMessage[]) => readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 2, rows);
    expect(await verify([])).toBeUndefined();
    expect((await verify([add]))?.joinTime).toBe(at);
    expect(await verify([add, message('shared', at + 1, {
      messageHistoryNotice: { messageHistoryMetadata: { historyReceivers: [peerLid] } }
    })])).toBeUndefined();
    expect(await verify([add, { ...add, messageTimestamp: at + 1, messageStubType: baileys.WAMessageStubType.GROUP_PARTICIPANT_REMOVE }])).toBeUndefined();
  });

  it('keeps ordinary media while excluding private context, disappearing content, and revoked messages', async () => {
    const f = fixture();
    const audience = (await readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 3))!;
    const photo = { directPath: '/fixture', mimetype: 'image/jpeg', fileSha256: Buffer.alloc(32),
      mediaKey: Buffer.alloc(32), fileEncSha256: Buffer.alloc(32), caption: 'shared in this chat' };
    const rows = [
      message('photo', at - 5, { imageMessage: { ...photo, contextInfo: { quotedMessage: { conversation: 'outside window' } } } }),
      message('private', at - 4, { imageMessage: { ...photo, viewOnce: true } }),
      message('disappearing', at - 3, { imageMessage: { ...photo, contextInfo: { expiration: 60 } } }),
      message('revoked', at - 2, { conversation: 'withdrawn' }),
      message('revoke', at - 1, { protocolMessage: { type: 0, key: { remoteJid: group, id: 'revoked' } } })
    ];
    const [only, ...rest] = selectGroupHistoryMessages(rows, group, audience, 100, own);
    expect(rest).toHaveLength(0);
    expect(only?.message).toEqual({ imageMessage: photo });
  });

  it('shares only visible content from a group message carrying a sender-key distribution', async () => {
    const f = fixture();
    const audience = (await readGroupHistoryAudience(baileys, f.socket, group, [peer], at + 3))!;
    const distribution = { groupId: group, axolotlSenderKeyDistributionMessage: Buffer.from('not for history') };
    const rows = [
      message('ordinary', at - 2, { senderKeyDistributionMessage: distribution, conversation: 'First group message' }),
      message('keys-only', at - 3, { senderKeyDistributionMessage: distribution }),
      message('disappearing', at - 4, {
        senderKeyDistributionMessage: distribution, ephemeralMessage: { message: { conversation: 'temporary' } }
      })
    ];
    expect(selectGroupHistoryMessages(rows, group, audience, 100, own).map(row => row.message))
      .toEqual([{ conversation: 'First group message' }]);
  });

  it.each(['foreignDevice', 'dropEncryption', 'losePermissionOnRecheck'] as const)('sends nothing on %s', async fault => {
    const f = fixture(); f.state[fault] = true;
    const result = await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 25, [message('A', at - 1, { conversation: 'A' })]);
    expect(result.historyReceiverCount).toBe(0);
    expect(f.sent).toHaveLength(0);
    expect(f.socketMock.relayMessage).not.toHaveBeenCalled();
  });

  it('requires matching server device coverage and an accepted group notice', async () => {
    const rows = [message('A', at - 1, { conversation: 'A' })];
    const changed = fixture();
    changed.state.mismatchedDeviceHash = true;
    await expect(sendBaileysGroupHistory(baileys, changed.socket, group, [peer], 25, rows)).rejects.toThrow('selected device list');
    expect(changed.socketMock.relayMessage).not.toHaveBeenCalled();
    const rejected = fixture();
    rejected.state.rejectNotice = true;
    await expect(sendBaileysGroupHistory(baileys, rejected.socket, group, [peer], 25, rows)).rejects.toThrow('notice: server rejected it (406)');
  });

  it('requires an acknowledged bundle before publishing a notice', async () => {
    const f = fixture(); f.state.failAck = true;
    await expect(sendBaileysGroupHistory(baileys, f.socket, group, [peer], 25, [message('A', at - 1, { conversation: 'A' })])).rejects.toThrow('bundle: server rejected it (403)');
    expect(f.socketMock.relayMessage).not.toHaveBeenCalled();
  });
});
