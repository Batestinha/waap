import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { deflate } from 'node:zlib';
import type { BinaryNode, WASocket, WAMessage, proto } from '@whiskeysockets/baileys';
import type { GroupHistoryMessageCount } from './transportTypes';
import { logger } from '../logging/logger';
import { findTransportRateLimitError } from './transportErrors';
import {
  archivedGroupTextMessages, archivedMediaToUpload, fetchPreJoinGroupMessages, groupHistoryArchiveCoverage, linkedGroupTextMessages,
  uploadArchivedGroupMedia,
  type GroupHistoryReaders, type ReadLinkedGroupHistory
} from './baileysGroupHistorySource';
import { readGroupHistoryAudience, selectGroupHistoryMessages } from './baileysGroupHistory';
import {
  skippedGroupHistoryBundle, type ArchivedGroupHistoryMessage, type GroupHistoryArchiveCoverage, type GroupHistoryMessageSources,
  type SendGroupHistoryBundleResult
} from './groupHistoryBundle';

type Baileys = typeof import('@whiskeysockets/baileys');
const compress = promisify(deflate);
const ACK_TIMEOUT_MS = 15_000;

/** Archived files a share may upload again: per file, in all, and in time. */
const ARCHIVED_MEDIA_MAX_FILE_BYTES = 16 * 1024 * 1024;
const ARCHIVED_MEDIA_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const ARCHIVED_MEDIA_UPLOAD_BUDGET_MS = 90_000;
const ARCHIVED_MEDIA_UPLOAD_TIMEOUT_MS = 30_000;

// Based on zapo-js WaMessageCoordinator.shareGroupHistory and the @pontalabs/baileys
// 1.2.26 port in lib/Socket/extras.js (MIT, see docs/licenses/baileys-group-history.LICENSE).
export async function sendBaileysGroupHistory(
  baileys: Baileys, socket: WASocket, chatId: string, requested: string[],
  count: GroupHistoryMessageCount, messages: readonly WAMessage[], readers: GroupHistoryReaders = {}, addStartedAt?: number
): Promise<SendGroupHistoryBundleResult> {
  const messageSources: GroupHistoryMessageSources = { cached: 0, linked: 0, archived: 0, archivedMediaUploaded: 0, phone: 0 };
  const skip = (reason: 'no-participants' | 'no-history-receivers' | 'history-disabled' | 'no-history-messages') =>
    ({ ...skippedGroupHistoryBundle(chatId, requested, count, reason), providerId: 'baileys' as const,
      ...(reason === 'no-history-messages' ? { messageSources: { ...messageSources } } : {}) });
  if (!requested.length) return skip('no-participants');
  const now = () => Math.floor(Date.now() / 1000);
  const ownJid = socket.user?.id;
  if (!ownJid) return skip('history-disabled');
  const audience = await readGroupHistoryAudience(baileys, socket, chatId, requested, now(), messages, addStartedAt);
  if (audience === null) return skip('history-disabled');
  if (!audience) return skip('no-history-receivers');
  const ownLid = socket.user?.lid ?? socket.authState.creds.me?.lid;
  const author = baileys.jidNormalizedUser(audience.addressingMode === 'lid' ? ownLid ?? ownJid : ownJid);
  const limit = Math.min(count, audience.maxMessages);
  const sources = [...messages];
  // Archived copies stand in only for records no live source holds: a live copy may have been left out on purpose.
  const archived: WAMessage[] = [];
  const held = () => new Set(sources.flatMap(row => row.key.remoteJid === chatId && row.key.id ? [row.key.id] : []));
  const records = () => {
    const live = held();
    return [...sources, ...archived.filter(row => !live.has(row.key.id!))];
  };
  const select = () => selectGroupHistoryMessages(records(), chatId, audience, limit, author);
  let history = select();
  messageSources.cached = history.length;
  let archiveCoverage: GroupHistoryArchiveCoverage | undefined;
  if (history.length < limit) {
    const initial = history.length;
    let linkedReadCount: number | undefined;
    let linkedCount = 0;
    async function readLinkedMessages(read: ReadLinkedGroupHistory) {
      try {
        const source = await read(chatId, limit);
        linkedReadCount = source.messages.length;
        const linked = linkedGroupTextMessages(baileys, socket, chatId, source, author);
        linkedCount += linked.length;
        sources.push(...linked);
      } catch (error) {
        if (findTransportRateLimitError(error)) throw error;
        // The paired phone can still serve history if the other linked session is offline.
      }
    }
    if (readers.readLinked) await readLinkedMessages(readers.readLinked);
    // Both live sources start empty after a restart. The archive keeps what the account received before it.
    let archivedMedia: ArchivedGroupHistoryMessage[] = [];
    let archivedRows: readonly ArchivedGroupHistoryMessage[] | undefined;
    // An archived record does not carry the live expiration, so a group with disappearing messages on reads none.
    if (readers.readArchived && !audience.disappearing) {
      try {
        const rows = await readers.readArchived(chatId, {
          since: new Date((audience.joinTime - audience.windowSeconds) * 1000), until: new Date(audience.joinTime * 1000), limit
        });
        messageSources.archived = rows.length;
        archivedRows = rows;
        archived.push(...archivedGroupTextMessages(baileys, chatId, rows, author, audience.aliases));
        archivedMedia = rows.filter(row => row.media);
      } catch (error) {
        logger.warn({ chatId, error: error instanceof Error ? error.message : String(error) },
          'Could not read the chat archive for the native history share');
      }
    }
    history = select();
    const phone = history.length < limit
      ? await fetchPreJoinGroupMessages(baileys, socket, chatId, audience.joinTime, limit, messages) : [];
    sources.push(...phone);
    messageSources.phone = phone.length;
    history = select();
    if (!history.length && linkedReadCount === 0 && readers.readLinked) {
      // A linked group can open before its messages arrive. Read once more before the document fallback.
      await new Promise(resolve => setTimeout(resolve, 1500));
      await readLinkedMessages(readers.readLinked);
      history = select();
    }
    messageSources.linked = linkedCount;
    if (archivedMedia.length) {
      const uploaded = await uploadArchivedMedia(archivedMediaToUpload(history, held(), archivedMedia, chatId, limit));
      archived.push(...uploaded);
      messageSources.archivedMediaUploaded = uploaded.length;
      history = select();
    }
    if (archivedRows) archiveCoverage = groupHistoryArchiveCoverage(history, held(), archivedRows, chatId, limit);
    logger.info({ chatId, cached: messages.length, eligibleCached: initial, linkedReadCount, linked: linkedCount,
      archived: messageSources.archived, archivedMediaUploaded: messageSources.archivedMediaUploaded,
      phone: phone.length, selected: history.length, archiveLeftOut: archiveCoverage?.leftOut }, 'Read original group messages for the native history share');
    if (!history.length) return skip('no-history-messages');
  }

  /** Newest first, within the per-file, total and time budgets. A failed upload leaves that record out. */
  async function uploadArchivedMedia(rows: readonly ArchivedGroupHistoryMessage[]): Promise<WAMessage[]> {
    const uploaded: WAMessage[] = [];
    const deadline = Date.now() + ARCHIVED_MEDIA_UPLOAD_BUDGET_MS;
    let bytes = 0;
    for (const row of rows) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || bytes >= ARCHIVED_MEDIA_MAX_TOTAL_BYTES) break;
      try {
        const result = await uploadArchivedGroupMedia(baileys, socket, chatId, row, author, audience!.aliases, {
          timeoutMs: Math.min(ARCHIVED_MEDIA_UPLOAD_TIMEOUT_MS, remaining),
          maxBytes: Math.min(ARCHIVED_MEDIA_MAX_FILE_BYTES, ARCHIVED_MEDIA_MAX_TOTAL_BYTES - bytes)
        });
        if (!result) continue;
        uploaded.push(result.message);
        bytes += result.bytes;
      } catch (error) {
        logger.warn({ chatId, kind: row.media?.kind, error: error instanceof Error ? error.message : String(error) },
          'Could not upload an archived file for the native history share');
        if (findTransportRateLimitError(error)) break;
      }
    }
    return uploaded;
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
  // Use group-direct delivery, including the sender's other linked devices. Each receiving
  // member gets their own encrypted copy. The account's companions get a DeviceSentMessage.
  const devices = await socket.getUSyncDevices([...audience.receivers, author], false, false);
  const ownAliases = new Set([socket.user?.id, socket.user?.lid, socket.authState.creds.me?.id, socket.authState.creds.me?.lid]
    .filter((id): id is string => !!id).map(id => baileys.jidNormalizedUser(id)));
  const currentDevice = baileys.jidDecode(ownJid)?.device ?? 0;
  const receiverSet = new Set(audience.receivers);
  const covered = new Set<string>();
  const deviceJids = new Set<string>();
  for (const { jid } of devices) {
    const user = baileys.jidNormalizedUser(jid);
    if (ownAliases.has(user) && (baileys.jidDecode(jid)?.device ?? 0) === currentDevice) continue;
    const owner = audience.aliases.get(user);
    if (owner && receiverSet.has(owner)) covered.add(owner);
    else if (!ownAliases.has(user)) return skip('no-history-receivers');
    deviceJids.add(jid);
  }
  if (covered.size !== receiverSet.size) return skip('no-history-receivers');
  const targets = [...deviceJids];
  await socket.assertSessions(targets);
  const selfCopy: proto.IMessage = { deviceSentMessage: { destinationJid: chatId, message: bundle } };
  const { nodes, shouldIncludeDeviceIdentity } = await socket.createParticipantNodes(targets, bundle,
    { mediatype: 'group_history' }, selfCopy);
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
  // WhatsApp's group-direct envelope requires the empty group encryption marker in addition
  // to the per-device ciphertext (whatsapp-rust 0.8, send_group_direct_branch).
  content.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg', mediatype: 'group_history' } });
  // Membership or group permissions can change while the encrypted file is uploading.
  const current = await readGroupHistoryAudience(baileys, socket, chatId, requested, now(), sources, addStartedAt);
  if (!current || current.joinTime !== audience.joinTime || current.addressingMode !== audience.addressingMode ||
      current.receivers.join(',') !== audience.receivers.join(',') || history.length > current.maxMessages ||
      Number(history[history.length - 1]!.messageTimestamp) < current.joinTime - current.windowSeconds) return skip('no-history-receivers');

  // A retry of the same share must not publish a second copy, including after a lost ACK.
  const key = [baileys.jidNormalizedUser(ownJid), chatId, current.joinTime, current.receivers.join(',')].join('|');
  const stanzaId = (kind: string) => '3EB0' + createHash('sha256').update(key).update(kind).digest('hex').slice(0, 18).toUpperCase();
  const bundleId = stanzaId('bundle');
  assertGroupHistoryAck(await socket.query({ tag: 'message', attrs: {
    id: bundleId, to: chatId, type: 'media', addressing_mode: current.addressingMode
  }, content }, ACK_TIMEOUT_MS), chatId, bundleId, 'bundle', baileys.generateParticipantHashV2([...targets]));
  const noticeId = stanzaId('notice');
  // Install the ACK listener before relayMessage writes. Even an immediate server ACK is observable.
  const [noticeAck] = await Promise.all([
    socket.waitForMessage<BinaryNode>(noticeId, ACK_TIMEOUT_MS),
    socket.relayMessage(chatId, { messageHistoryNotice: { messageHistoryMetadata: metadata } }, { messageId: noticeId })
  ]);
  assertGroupHistoryAck(noticeAck, chatId, noticeId, 'notice');
  return { chatId, requestedParticipantWids: requested, selectedMessageCount: count, historyReceiverCount: current.receivers.length,
    nonHistoryReceiverCount: 0, sharedMessageCount: history.length, messageSources, ...(archiveCoverage ? { archiveCoverage } : {}),
    providerId: 'baileys', bundleMessageId: bundleId,
    noticeMessageId: noticeId };
}

function assertGroupHistoryAck(
  ack: BinaryNode | undefined, group: string, id: string, stage: 'bundle' | 'notice', expectedHash?: string
): void {
  const attrs = ack?.attrs;
  if (ack?.tag !== 'ack' || attrs?.class !== 'message' || attrs.id !== id || attrs.from !== group) {
    const tag = ack?.tag === 'receipt' ? 'receipt' : ack?.tag === 'ack' ? 'ack' : 'other';
    logger.info({ stage, tag: ack ? tag : 'missing', messageClass: attrs?.class === 'message', matchingId: attrs?.id === id,
      matchingGroup: attrs?.from === group }, 'Group history response did not match the pending acknowledgement');
    throw new Error(`WhatsApp did not acknowledge the group-history ${stage} with a matching group message receipt.`);
  }
  if (attrs.error || attrs.code || attrs.type === 'error') {
    const status = [attrs.code, attrs.error].find(value => value && /^\d{3}$/.test(value));
    throw new Error(`WhatsApp did not acknowledge the group-history ${stage}: server rejected it${status ? ' (' + status + ')' : ''}.`);
  }
  if (expectedHash && attrs.phash && attrs.phash !== expectedHash) {
    throw new Error(`WhatsApp did not acknowledge the group-history ${stage} for the selected device list.`);
  }
}
