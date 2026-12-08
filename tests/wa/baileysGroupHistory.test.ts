import { EventEmitter } from 'node:events';
import { createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import * as baileys from '@whiskeysockets/baileys';
import type { BinaryNode, WASocket, WAMessage, proto } from '@whiskeysockets/baileys';
import { describe, expect, it, vi } from 'vitest';
import { readGroupHistoryAudience, selectGroupHistoryMessages } from '../../src/platform/transport/baileysGroupHistory';
import {
  archivedGroupTextMessages, archivedMediaToUpload, fetchPreJoinGroupMessages, linkedGroupTextMessages
} from '../../src/platform/transport/baileysGroupHistorySource';
import type { ArchivedGroupHistoryMessage } from '../../src/platform/transport/groupHistoryBundle';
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
  return { socket: socket as unknown as WASocket, state, member, metadata, sent, socketMock: socket,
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
    await expect(sendBaileysGroupHistory(baileys, f.socket, group, [peer], 100, [], { readLinked: read }))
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
    expect((await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 100, [], { readLinked: read })).skippedReason).toBe('history-disabled');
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

/** The records of the last uploaded group-history bundle, in bundle order. */
function bundleRecords(f: ReturnType<typeof fixture>): proto.IWebMessageInfo[] {
  const bundle = f.bundle();
  const keys = Buffer.from(hkdfSync('sha256', bundle.mediaKey!, Buffer.alloc(32), 'Group History', 112));
  const encrypted = f.ciphertext();
  const cipher = createDecipheriv('aes-256-cbc', keys.subarray(16, 48), keys.subarray(0, 16));
  const decoded = inflateSync(Buffer.concat([cipher.update(encrypted.subarray(0, -10)), cipher.final()]));
  const records: proto.IWebMessageInfo[] = [];
  for (let offset = 0; offset < decoded.length;) {
    expect(decoded[offset++]).toBe(10);
    let length = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = decoded[offset++]!;
      length |= (byte & 0x7f) << shift;
      if (byte < 0x80) break;
    }
    records.push(baileys.proto.WebMessageInfo.decode(decoded.subarray(offset, offset + length)));
    offset += length;
  }
  return records;
}

const archivedRow = (id: string, t: number, text: string, extra: Partial<ArchivedGroupHistoryMessage> = {}): ArchivedGroupHistoryMessage => ({
  id: `false_${group}_${id}_${peerLid}`, authorWid: '55555:7@lid', fromMe: false, timestamp: new Date(t * 1000), text, ...extra
});

describe('Baileys group history from the chat archive', () => {
  it('shares archived text after a restart emptied both live sources', async () => {
    const f = fixture();
    const readLinked = vi.fn(async () => ({ account: '11111@c.us', messages: [] }));
    const readArchived = vi.fn(async () => [
      archivedRow('LATER', at - 2, 'second'),
      { ...archivedRow('MINE', at - 4, 'from the bot'), id: `true_${group}_MINE_${own}`, fromMe: true, authorWid: '11111@c.us' },
      archivedRow('FIRST', at - 6, 'first', { id: `false_${group}_FIRST`, authorWid: '22222@c.us' })
    ]);
    const result = await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 100, [], { readLinked, readArchived });
    expect(result).toMatchObject({ sharedMessageCount: 3,
      messageSources: { cached: 0, linked: 0, archived: 3, archivedMediaUploaded: 0, phone: 0 },
      archiveCoverage: { leftOut: 0, capacity: 100 } });
    expect(result.skippedReason).toBeUndefined();
    const window = (readArchived.mock.calls[0] as unknown[])[1] as { since: Date; until: Date; limit: number };
    expect(window.until.getTime()).toBe(at * 1000);
    expect(window.limit).toBe(100);
    expect(window.until.getTime() - window.since.getTime()).toBe(14 * 86400 * 1000);
    const records = bundleRecords(f);
    expect(records.map(r => [r.key!.id, r.key!.participant, r.message!.conversation])).toEqual([
      ['LATER', peerLid, 'second'],
      // The bot's own message is addressed as the group addresses the bot.
      ['MINE', own, 'from the bot'],
      // A phone-number author maps to the member's group address.
      ['FIRST', peerLid, 'first']
    ]);
  });

  it('never lets an archived copy replace a live record that was left out, and reads no archive under disappearing messages', async () => {
    const f = fixture();
    const live = [message('E', at - 3, { ephemeralMessage: { message: { conversation: 'temporary' } } }), message('A', at - 5, { conversation: 'kept' })];
    const readArchived = vi.fn(async () => [{ ...archivedRow('E', at - 3, 'temporary'), id: `true_${group}_E_${own}`, fromMe: true }]);
    const kept = await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 25, live, { readArchived });
    expect(kept.sharedMessageCount).toBe(1);
    // The live copy was left out on purpose, so the bundle still carried all it could.
    expect(kept.archiveCoverage).toEqual({ leftOut: 0, capacity: 25 });
    expect(bundleRecords(f).map(r => r.key!.id)).toEqual(['A']);

    const disappearing = fixture();
    (disappearing.metadata.content as BinaryNode[]).push(node('ephemeral', { expiration: '604800' }));
    readArchived.mockClear();
    const result = await sendBaileysGroupHistory(baileys, disappearing.socket, group, [peer], 25, [], { readArchived });
    expect(readArchived).not.toHaveBeenCalled();
    expect(result).toMatchObject({ skippedReason: 'no-history-messages', messageSources: { archived: 0 } });
    expect(result.archiveCoverage).toBeUndefined();
    expect(disappearing.sent).toHaveLength(0);
  });

  it('falls back to the document path when the archive cannot be read', async () => {
    const f = fixture();
    const result = await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 25, [],
      { readArchived: vi.fn(async () => { throw new Error('database unavailable'); }) });
    expect(result.skippedReason).toBe('no-history-messages');
    expect(f.sent).toHaveLength(0);
  });

  it('uploads again only the archived files that make the cut, within the size limits', async () => {
    const f = fixture();
    const upload = f.socketMock.waUploadToServer.bind(f.socketMock);
    const mediaUploads: string[] = [];
    Object.assign(f.socketMock, { waUploadToServer: vi.fn(async (path: string, options: { mediaType: string }) => {
      if (options.mediaType === 'group-history') return upload(path);
      mediaUploads.push(options.mediaType);
      return { directPath: `/archived/${mediaUploads.length}` };
    }) });
    const file = (bytes: number) => vi.fn(async () => Buffer.alloc(bytes, 1));
    const sticker = file(64), pdf = file(32), tooLarge = file(1), gone = vi.fn(async () => null), outside = file(8);
    const rows = [
      archivedRow('STICKER', at - 1, '', { media: { kind: 'sticker', mimeType: 'image/webp', sizeBytes: 64, read: sticker } }),
      archivedRow('DOC', at - 2, 'the plan', { media: { kind: 'document', mimeType: 'application/pdf', filename: 'plan.pdf', read: pdf } }),
      archivedRow('HUGE', at - 3, '', { media: { kind: 'video', mimeType: 'video/mp4', sizeBytes: 17 * 1024 * 1024, read: tooLarge } }),
      archivedRow('GONE', at - 4, '', { media: { kind: 'audio', mimeType: 'audio/ogg', read: gone } }),
      archivedRow('TEXT', at - 5, 'plain'),
      archivedRow('OLDEST', at - 9, '', { media: { kind: 'sticker', mimeType: 'image/webp', read: outside } })
    ];
    // WhatsApp allows five records here: the four newest files and the text. The oldest file is never uploaded,
    // even though two of the four turn out unusable (too large; no longer retained).
    f.socketMock.query.mockResolvedValueOnce(node('iq', { type: 'result' }, [node('props', {}, [
      node('prop', { config_code: '26451', config_value: '1' }), node('prop', { config_code: '18405', config_value: '5' })
    ])]));
    const result = await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 25,
      [message('LIVE', at - 8, { conversation: 'live' })], { readArchived: vi.fn(async () => rows) });
    expect(result.messageSources).toMatchObject({ cached: 1, archived: 6, archivedMediaUploaded: 2 });
    // Too large, no longer retained, and outside the ranking: three archived messages the bundle could not carry.
    expect(result.archiveCoverage).toEqual({ leftOut: 3, capacity: 5 });
    expect(mediaUploads).toEqual(['sticker', 'document']);
    expect(tooLarge).not.toHaveBeenCalled();
    expect(gone).toHaveBeenCalledOnce();
    expect(outside).not.toHaveBeenCalled();
    const records = bundleRecords(f);
    expect(records.map(r => r.key!.id)).toEqual(['STICKER', 'DOC', 'TEXT', 'LIVE']);
    expect(records[0]!.message!.stickerMessage).toMatchObject({ directPath: '/archived/1', mimetype: 'image/webp' });
    expect(records[0]!.message!.stickerMessage!.mediaKey).toHaveLength(32);
    expect(records[1]!.message!.documentMessage).toMatchObject({ directPath: '/archived/2', caption: 'the plan', fileName: 'plan.pdf' });
  });

  it('counts every archived message a full bundle drops, and reports nothing when the archive was not read', async () => {
    const f = fixture();
    f.socketMock.query.mockResolvedValueOnce(node('iq', { type: 'result' }, [node('props', {}, [
      node('prop', { config_code: '26451', config_value: '1' }), node('prop', { config_code: '18405', config_value: '2' })
    ])]));
    const result = await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 25, [message('LIVE', at - 1, { conversation: 'live' })],
      { readArchived: vi.fn(async () => [archivedRow('NEWER', at - 2, 'newer'), archivedRow('OLDER', at - 4, 'older')]) });
    expect(bundleRecords(f).map(r => r.key!.id)).toEqual(['LIVE', 'NEWER']);
    expect(result.archiveCoverage).toEqual({ leftOut: 1, capacity: 2 });

    const filled = fixture();
    const readArchived = vi.fn(async () => [archivedRow('NEWER', at - 2, 'newer')]);
    const full = await sendBaileysGroupHistory(baileys, filled.socket, group, [peer], 25,
      Array.from({ length: 25 }, (_, i) => message(`L${i}`, at - 1 - i, { conversation: `live ${i}` })), { readArchived });
    expect(readArchived).not.toHaveBeenCalled();
    expect(full.sharedMessageCount).toBe(25);
    expect(full.archiveCoverage).toBeUndefined();
  });

  it('ranks archived files against the records already chosen', () => {
    const chosen = [message('A', at - 1, { conversation: 'a' }), message('B', at - 5, { conversation: 'b' })];
    const media = (id: string, t: number) => archivedRow(id, t, '', { media: { kind: 'sticker', mimeType: 'image/webp', read: async () => null } });
    const pending = [media('NEW', at - 2), media('HELD', at - 3), media('OLD', at - 7), archivedRow('TEXT', at - 4, 'text')];
    expect(archivedMediaToUpload(chosen, new Set(['HELD']), pending, group, 3).map(row => row.id))
      .toEqual([`false_${group}_NEW_${peerLid}`]);
    expect(archivedMediaToUpload(chosen, new Set(), pending, group, 5).map(row => row.id.split('_')[2])).toEqual(['NEW', 'HELD', 'OLD']);
  });

  it('rejects archived records whose identity does not fit the group', () => {
    const aliases = new Map([[peer, peerLid], [peerLid, peerLid]]);
    const convert = (row: ArchivedGroupHistoryMessage) => archivedGroupTextMessages(baileys, group, [row], own, aliases);
    expect(convert(archivedRow('OK', at - 1, 'fine'))).toHaveLength(1);
    expect(convert({ ...archivedRow('OK', at - 1, 'fine'), id: `false_999@g.us_OK_${peerLid}` })).toEqual([]);
    expect(convert({ ...archivedRow('OK', at - 1, 'fine'), fromMe: true })).toEqual([]);
    expect(convert({ ...archivedRow('OK', at - 1, 'fine'), id: `false_${group}_OK`, authorWid: undefined })).toEqual([]);
    expect(convert(archivedRow('BLANK', at - 1, '   '))).toEqual([]);
    expect(convert({ ...archivedRow('OK', at - 1, 'fine'), timestamp: new Date(Number.NaN) })).toEqual([]);
  });
});
