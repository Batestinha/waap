import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { deflate } from 'node:zlib';
import type { BinaryNode, WASocket, WAMessage, proto } from '@whiskeysockets/baileys';
import type { GroupHistoryMessageCount } from './transportTypes';
import { logger } from '../logging/logger';
import { fetchPreJoinGroupMessages, linkedGroupTextMessages, type ReadLinkedGroupHistory } from './baileysGroupHistorySource';
import { readGroupHistoryAudience, selectGroupHistoryMessages } from './baileysGroupHistory';
import { skippedGroupHistoryBundle, type SendGroupHistoryBundleResult } from './groupHistoryBundle';

type Baileys = typeof import('@whiskeysockets/baileys');
const compress = promisify(deflate);
const ACK_TIMEOUT_MS = 15_000;

// Based on zapo-js WaMessageCoordinator.shareGroupHistory and the @pontalabs/baileys
// 1.2.26 port in lib/Socket/extras.js (MIT, see docs/licenses/baileys-group-history.LICENSE).
export async function sendBaileysGroupHistory(
  baileys: Baileys, socket: WASocket, chatId: string, requested: string[],
  count: GroupHistoryMessageCount, messages: readonly WAMessage[], readLinked?: ReadLinkedGroupHistory
): Promise<SendGroupHistoryBundleResult> {
  const skip = (reason: 'no-participants' | 'no-history-receivers' | 'history-disabled' | 'no-history-messages') =>
    ({ ...skippedGroupHistoryBundle(chatId, requested, count, reason), providerId: 'baileys' as const });
  if (!requested.length) return skip('no-participants');
  const now = () => Math.floor(Date.now() / 1000);
  const ownJid = socket.user?.id;
  if (!ownJid) return skip('history-disabled');
  const audience = await readGroupHistoryAudience(baileys, socket, chatId, requested, now(), messages);
  if (audience === null) return skip('history-disabled');
  if (!audience) return skip('no-history-receivers');
  const ownLid = socket.user?.lid ?? socket.authState.creds.me?.lid;
  const author = baileys.jidNormalizedUser(audience.addressingMode === 'lid' ? ownLid ?? ownJid : ownJid);
  const limit = Math.min(count, audience.maxMessages);
  const sources = [...messages];
  const select = () => selectGroupHistoryMessages(sources, chatId, audience, limit, author);
  let history = select();
  if (history.length < limit) {
    const initial = history.length;
    let linked: WAMessage[] = [];
    if (readLinked) {
      try {
        linked = linkedGroupTextMessages(baileys, socket, chatId, await readLinked(chatId, limit), author);
      } catch {
        // An unavailable or disabled read provider does not prevent the linked phone from replying.
      }
      sources.push(...linked);
      history = select();
    }
    const phone = history.length < limit
      ? await fetchPreJoinGroupMessages(baileys, socket, chatId, audience.joinTime, limit, messages) : [];
    sources.push(...phone);
    history = select();
    logger.info({ chatId, cached: messages.length, eligibleCached: initial, linked: linked.length,
      phone: phone.length, selected: history.length }, 'Read original group messages for the native history share');
    if (!history.length) return skip('no-history-messages');
  }

  const parts: Uint8Array[] = [];
  for (const message of history) {
    // WA GroupHistory.messages is repeated WebMessageInfo, field 1.
    parts.push(Buffer.from([0x0a]), baileys.proto.WebMessageInfo.encode(message).ldelim().finish());
  }
  const compressed = await compress(Buffer.concat(parts));
  const encrypted = await baileys.encryptedStream(compressed, 'group-history');
  let directPath: string | undefined;
  try {
    const upload = await socket.waUploadToServer(encrypted.encFilePath, {
      mediaType: 'group-history', fileEncSha256B64: encrypted.fileEncSha256.toString('base64'), timeoutMs: 30_000
    });
    directPath = upload.directPath;
  } finally {
    await unlink(encrypted.encFilePath);
  }
  if (!directPath) throw new Error('WhatsApp returned no group-history upload path.');
  const metadata: proto.Message.IMessageHistoryMetadata = {
    historyReceivers: audience.receivers,
    oldestMessageTimestamp: audience.joinTime - audience.windowSeconds,
    messageCount: history.length, oldestMessageTimestampInBundle: Number(history[history.length - 1]!.messageTimestamp)
  };
  const bundle: proto.IMessage = { messageHistoryBundle: { mimetype: 'application/protobuf', directPath,
    fileSha256: encrypted.fileSha256, fileEncSha256: encrypted.fileEncSha256, mediaKey: encrypted.mediaKey,
    mediaKeyTimestamp: now(), messageHistoryMetadata: metadata } };
  const devices = await socket.getUSyncDevices(audience.receivers, false, false);
  const receiverSet = new Set(audience.receivers);
  const covered = new Set<string>();
  const deviceJids = new Set<string>();
  for (const { jid } of devices) {
    const owner = audience.aliases.get(baileys.jidNormalizedUser(jid));
    if (!owner || !receiverSet.has(owner)) return skip('no-history-receivers');
    covered.add(owner);
    deviceJids.add(jid);
  }
  if (covered.size !== receiverSet.size) return skip('no-history-receivers');
  const targets = [...deviceJids];
  await socket.assertSessions(targets);
  const { nodes, shouldIncludeDeviceIdentity } = await socket.createParticipantNodes(targets, bundle, { mediatype: 'group_history' });
  const encryptedDevices = new Set(nodes.filter(n => n.tag === 'to' && baileys.getBinaryNodeChild(n, 'enc')).map(n => n.attrs.jid));
  if (nodes.length !== targets.length || encryptedDevices.size !== targets.length || targets.some(jid => !encryptedDevices.has(jid))) {
    return skip('no-history-receivers');
  }
  const content: BinaryNode[] = [{ tag: 'participants', attrs: {}, content: nodes }];
  if (shouldIncludeDeviceIdentity) {
    const identity = socket.authState.creds.account;
    if (!identity) throw new Error('The linked device has no signed identity.');
    content.push({ tag: 'device-identity', attrs: {}, content: baileys.encodeSignedDeviceIdentity(identity, true) });
  }
  // Membership or group permissions can change while the encrypted file is uploading.
  const current = await readGroupHistoryAudience(baileys, socket, chatId, requested, now(), sources);
  if (!current || current.joinTime !== audience.joinTime || current.addressingMode !== audience.addressingMode ||
      current.receivers.join(',') !== audience.receivers.join(',') || history.length > current.maxMessages ||
      Number(history[history.length - 1]!.messageTimestamp) < current.joinTime - current.windowSeconds) return skip('no-history-receivers');

  // A retry of the same share must not publish a second copy, including after a lost ACK.
  const key = [baileys.jidNormalizedUser(ownJid), chatId, current.joinTime, current.receivers.join(',')].join('|');
  const stanzaId = (kind: string) => '3EB0' + createHash('sha256').update(key).update(kind).digest('hex').slice(0, 18).toUpperCase();
  const bundleId = stanzaId('bundle');
  assertGroupHistoryAck(await socket.query({ tag: 'message', attrs: {
    id: bundleId, to: chatId, type: 'media', addressing_mode: current.addressingMode
  }, content }, ACK_TIMEOUT_MS), chatId, bundleId);
  const noticeId = stanzaId('notice');
  // Install the ACK listener before relayMessage writes. Even an immediate server ACK is observable.
  const [noticeAck] = await Promise.all([
    socket.waitForMessage<BinaryNode>(noticeId, ACK_TIMEOUT_MS),
    socket.relayMessage(chatId, { messageHistoryNotice: { messageHistoryMetadata: metadata } }, { messageId: noticeId })
  ]);
  assertGroupHistoryAck(noticeAck, chatId, noticeId);
  return { chatId, requestedParticipantWids: requested, selectedMessageCount: count, historyReceiverCount: current.receivers.length,
    nonHistoryReceiverCount: 0, sharedMessageCount: history.length, providerId: 'baileys', bundleMessageId: bundleId, noticeMessageId: noticeId };
}

function assertGroupHistoryAck(ack: BinaryNode | undefined, group: string, id: string): void {
  if (ack?.tag !== 'ack' || ack.attrs.class !== 'message' || ack.attrs.id !== id ||
      ack.attrs.from !== group || ack.attrs.error || ack.attrs.type === 'error') {
    throw new Error('WhatsApp did not acknowledge the group-history share.');
  }
}
