import { createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import * as baileys from '@whiskeysockets/baileys';
import type { BinaryNode, WASocket, WAMessage, proto } from '@whiskeysockets/baileys';
import { describe, expect, it, vi } from 'vitest';
import { readGroupHistoryAudience, selectGroupHistoryMessages } from '../../src/platform/transport/baileysGroupHistory';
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
  const state = { rollout: true, failAck: false, foreignDevice: false, dropEncryption: false, losePermissionOnRecheck: false };
  let metadataReads = 0;
  const sent: BinaryNode[] = [];
  let ciphertext: Buffer | undefined;
  let bundle: proto.IMessage | undefined;
  const socket = {
    user: { id: own }, authState: { creds: { me: { id: own } } },
    query: vi.fn(async (request: BinaryNode) => {
      if (request.tag === 'message') {
        sent.push(request);
        return node('ack', { from: group, id: request.attrs.id!, class: 'message', ...(state.failAck ? { error: '403' } : {}) });
      }
      if (request.attrs.xmlns === 'w:g2') {
        if (++metadataReads === 2 && state.losePermissionOnRecheck) member.attrs.group_history_sent = 'true';
        return node('iq', { type: 'result' }, [metadata]);
      }
      const requestProps = baileys.getBinaryNodeChild(request, 'props')!;
      return node('iq', { type: 'result' }, [props(requestProps.attrs.group ? '30905' : '26451', state.rollout ? '1' : '0')]);
    }),
    async waUploadToServer(path: string) { ciphertext = await readFile(path); return { directPath: '/fixture' }; },
    async getUSyncDevices() { return [{ jid: state.foreignDevice ? '33333:2@lid' : '55555:2@lid' }]; },
    assertSessions: vi.fn(async () => true),
    async createParticipantNodes(targets: string[], payload: proto.IMessage, attrs: Record<string, string>) {
      bundle = payload;
      return { nodes: state.dropEncryption ? [] : targets.map(jid => node('to', { jid }, [node('enc', attrs)])), shouldIncludeDeviceIdentity: false };
    },
    waitForMessage: vi.fn(async (id: string) => node('ack', { from: group, class: 'message', id })),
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
      decodedIds.push(baileys.proto.WebMessageInfo.decode(decoded.subarray(offset, offset + length)).key.id!);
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

  it.each(['foreignDevice', 'dropEncryption', 'losePermissionOnRecheck'] as const)('sends nothing on %s', async fault => {
    const f = fixture(); f.state[fault] = true;
    const result = await sendBaileysGroupHistory(baileys, f.socket, group, [peer], 25, [message('A', at - 1, { conversation: 'A' })]);
    expect(result.historyReceiverCount).toBe(0);
    expect(f.sent).toHaveLength(0);
    expect(f.socketMock.relayMessage).not.toHaveBeenCalled();
  });

  it('requires an acknowledged bundle before publishing a notice', async () => {
    const f = fixture(); f.state.failAck = true;
    await expect(sendBaileysGroupHistory(baileys, f.socket, group, [peer], 25, [message('A', at - 1, { conversation: 'A' })])).rejects.toThrow('acknowledge');
    expect(f.socketMock.relayMessage).not.toHaveBeenCalled();
  });
});
