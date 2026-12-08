import { unlink } from 'node:fs/promises';
import type { BaileysEventMap, MediaType, WASocket, WAMessage, proto } from '@whiskeysockets/baileys';
import type { NormalizedMessage } from './transportTypes';
import type {
  ArchivedGroupHistoryMediaKind, ArchivedGroupHistoryMessage, GroupHistoryArchiveCoverage, ReadArchivedGroupHistory
} from './groupHistoryBundle';

type Baileys = typeof import('@whiskeysockets/baileys');
export type ReadLinkedGroupHistory = (group: string, limit: number) => Promise<{ account: string; messages: NormalizedMessage[] }>;

/** Where a native history share may look beyond this session's own cache. */
export interface GroupHistoryReaders {
  /** Live group text the same account's other session holds. Lost when that session restarts. */
  readLinked?: ReadLinkedGroupHistory | undefined;
  /** The chat archive. It outlives restarts of both sessions. */
  readArchived?: ReadArchivedGroupHistory | undefined;
}

/** The stanza ID of a serialized group message ID (fromMe_chat_stanza_participant). */
function stanzaId(serialized: string, group: string): string | undefined {
  const prefix = /^(true|false)_/.exec(serialized)?.[0];
  if (!prefix || !serialized.startsWith(prefix + group + '_')) return undefined;
  const id = serialized.slice(prefix.length + group.length + 1).split('_')[0];
  return id && /^[A-Za-z0-9]+$/.test(id) ? id : undefined;
}

/**
 * Ordinary text the same account's native whatsmeow session received or sent live in the group. Only unedited,
 * plain content messages qualify; history, media, edits and system notices do not.
 */
function nativeGroupTextMessage(baileys: Baileys, msg: NormalizedMessage, group: string, ownGroupJid: string): WAMessage | undefined {
  if (msg.transportProviderId !== 'whatsmeow' || msg.chatId !== group || msg.type !== 'chat' || msg.hasMedia ||
      msg.isHistoryMessage || msg.historyBundleMessageId || msg.historyBundleSenderWid || !msg.body ||
      (msg.archive && (msg.archive.observationKind ?? 'content') !== 'content') || msg.archive?.mutation ||
      !(msg.timestamp instanceof Date) || Number.isNaN(msg.timestamp.getTime())) return undefined;
  const id = stanzaId(msg.id, group);
  const participant = msg.fromMe ? ownGroupJid : msg.authorWid;
  if (!id || !participant || (msg.id.startsWith('true_') !== msg.fromMe)) return undefined;
  const author = baileys.jidNormalizedUser(participant.replace(/@c\.us$/, '@s.whatsapp.net'));
  if (!/^\d+@(s\.whatsapp\.net|lid)$/.test(author)) return undefined;
  return { key: { remoteJid: group, id, fromMe: msg.fromMe, participant: author },
    messageTimestamp: Math.floor(msg.timestamp.getTime() / 1000), status: 2, message: { conversation: msg.body } };
}

/** Recover ordinary text from the same account's live linked chat. Ignore partial/archive projections. */
export function linkedGroupTextMessages(
  baileys: Baileys, socket: WASocket, group: string, source: Awaited<ReturnType<ReadLinkedGroupHistory>>, ownGroupJid: string
): WAMessage[] {
  const normalized = (id: string) => baileys.jidNormalizedUser(id.replace(/@c\.us$/, '@s.whatsapp.net'));
  const own = [socket.user?.id, socket.user?.lid, socket.authState.creds.me?.id, socket.authState.creds.me?.lid]
    .filter((id): id is string => !!id).map(normalized);
  if (!source.account || !own.includes(normalized(source.account))) return [];
  const rows: WAMessage[] = [];
  for (const msg of source.messages) {
    const row = nativeGroupTextMessage(baileys, msg, group, ownGroupJid);
    if (row) rows.push(row);
  }
  return rows;
}

// The SDK sends this bounded request to the paired phone. Subscribe first because a response
// can reach the socket before fetchMessageHistory resolves with its server request ID.
async function fetchPage(baileys: Baileys, socket: WASocket, group: string, anchor: WAMessage, limit: number): Promise<WAMessage[]> {
  let finish!: (rows: WAMessage[]) => void;
  const received = new Promise<WAMessage[]>(resolve => { finish = resolve; });
  let requestId: string | undefined;
  const early = new Map<string, WAMessage[]>();
  const onHistory = (event: BaileysEventMap['messaging-history.set']) => {
    const id = event.peerDataRequestSessionId;
    if (event.syncType !== baileys.proto.HistorySync.HistorySyncType.ON_DEMAND || !id) return;
    const rows = event.messages.filter(row => row.key.remoteJid === group);
    if (id === requestId) finish(rows);
    else if (!requestId && early.size < 4) early.set(id, rows);
  };
  socket.ev.on('messaging-history.set', onHistory);
  const timeout = setTimeout(() => finish([]), 8_000);
  try {
    // Baileys forwards this value verbatim. WhatsApp expects Unix seconds in its
    // oldestMsgTimestampMs field (whatsmeow Client.BuildHistorySyncRequest).
    void socket.fetchMessageHistory(limit, anchor.key, Number(anchor.messageTimestamp)).then(id => {
      requestId = id;
      if (!id) finish([]);
      else if (early.has(id)) finish(early.get(id)!);
    }, () => finish([]));
    return await received;
  } finally {
    clearTimeout(timeout);
    socket.ev.off('messaging-history.set', onHistory);
  }
}

export async function fetchPreJoinGroupMessages(
  baileys: Baileys, socket: WASocket, group: string, joinTime: number, limit: number, cached: readonly WAMessage[]
): Promise<WAMessage[]> {
  if (!socket.fetchMessageHistory) return [];
  const timestamp = (row: WAMessage) => Number(row.messageTimestamp);
  let anchor = cached.filter(row => row.key.remoteJid === group && row.key.id &&
    Number.isSafeInteger(timestamp(row)) && timestamp(row) >= joinTime).sort((a, b) => timestamp(a) - timestamp(b))[0];
  const result: WAMessage[] = [];
  for (let page = 0; anchor && page < 2 && result.length < limit; page++) {
    const take = Math.min(50, limit - result.length);
    const rows = await fetchPage(baileys, socket, group, anchor, take);
    result.push(...rows);
    if (rows.length < take) break;
    const oldest = rows.filter(row => row.key.id && Number.isSafeInteger(timestamp(row)) && timestamp(row) > 0)
      .sort((a, b) => timestamp(a) - timestamp(b))[0];
    if (!oldest || timestamp(oldest) >= timestamp(anchor)) break;
    anchor = oldest;
  }
  return result;
}

/** The key of an archived record, with its participant in the group's own addressing when the member is still there. */
function archivedKey(
  baileys: Baileys, row: ArchivedGroupHistoryMessage, group: string, ownGroupJid: string, aliases: ReadonlyMap<string, string>
): { key: WAMessage['key'] & { id: string; participant: string }; timestamp: number } | undefined {
  const id = stanzaId(row.id, group);
  const timestamp = Math.floor(row.timestamp.getTime() / 1000);
  if (!id || row.id.startsWith('true_') !== row.fromMe || !Number.isSafeInteger(timestamp) || timestamp <= 0) return undefined;
  let participant: string | undefined = row.fromMe ? ownGroupJid : undefined;
  if (!participant) {
    // The serialized ID names the sender as WhatsApp addressed it; the author field can carry a device suffix.
    const serialized = row.id.slice(row.id.indexOf('_') + 1 + group.length + 1).split('_')[1];
    for (const candidate of [serialized, row.authorWid]) {
      const user = candidate && baileys.jidNormalizedUser(candidate.replace(/@c\.us$/, '@s.whatsapp.net'));
      if (user && /^\d+@(s\.whatsapp\.net|lid)$/.test(user)) {
        participant = aliases.get(user) ?? user;
        break;
      }
    }
  }
  if (!participant) return undefined;
  return { key: { remoteJid: group, id, fromMe: row.fromMe, participant }, timestamp };
}

/** Archived plain text, as group records. Media records need their file uploaded first (uploadArchivedGroupMedia). */
export function archivedGroupTextMessages(
  baileys: Baileys, group: string, rows: readonly ArchivedGroupHistoryMessage[], ownGroupJid: string, aliases: ReadonlyMap<string, string>
): WAMessage[] {
  const messages: WAMessage[] = [];
  for (const row of rows) {
    if (row.media || !row.text.trim()) continue;
    const archived = archivedKey(baileys, row, group, ownGroupJid, aliases);
    if (archived) messages.push({ key: archived.key, participant: archived.key.participant, messageTimestamp: archived.timestamp,
      status: 2, message: { conversation: row.text } });
  }
  return messages;
}

/**
 * The archived media records that belong among the newest `limit` records, next to those already selected.
 * Only these are worth uploading. A record another source already holds is never replaced by its archived copy.
 */
export function archivedMediaToUpload(
  selected: readonly WAMessage[], held: ReadonlySet<string>, pending: readonly ArchivedGroupHistoryMessage[], group: string, limit: number
): ArchivedGroupHistoryMessage[] {
  const ranked: Array<{ timestamp: number; row?: ArchivedGroupHistoryMessage }> = selected.map(row => ({ timestamp: Number(row.messageTimestamp) }));
  for (const row of pending) {
    const id = row.media && stanzaId(row.id, group);
    if (id && !held.has(id)) ranked.push({ timestamp: Math.floor(row.timestamp.getTime() / 1000), row });
  }
  return ranked.sort((a, b) => b.timestamp - a.timestamp).slice(0, limit).flatMap(entry => entry.row ? [entry.row] : []);
}

/**
 * What the archive offered that the share did not carry. A live copy the selection skipped (deleted, or not plain
 * group content) was left out on purpose. A full bundle drops its oldest records, so then every gap counts.
 */
export function groupHistoryArchiveCoverage(
  selected: readonly WAMessage[], held: ReadonlySet<string>, archived: readonly ArchivedGroupHistoryMessage[], group: string, limit: number
): GroupHistoryArchiveCoverage {
  const carried = new Set(selected.map(row => row.key.id));
  const full = selected.length >= limit;
  const leftOut = archived.filter(row => {
    const id = stanzaId(row.id, group);
    return !id || (!carried.has(id) && (full || !held.has(id)));
  }).length;
  return { leftOut, capacity: limit };
}

const ARCHIVED_MEDIA: Record<ArchivedGroupHistoryMediaKind, { field: keyof proto.IMessage; type: MediaType; caption: boolean }> = {
  image: { field: 'imageMessage', type: 'image', caption: true },
  video: { field: 'videoMessage', type: 'video', caption: true },
  audio: { field: 'audioMessage', type: 'audio', caption: false },
  ptt: { field: 'audioMessage', type: 'audio', caption: false },
  document: { field: 'documentMessage', type: 'document', caption: true },
  sticker: { field: 'stickerMessage', type: 'sticker', caption: false }
};

/**
 * Uploads one retained archive file again, with a new media key, and returns it as the original group record
 * (same message ID, sender and time). The archive keeps the file, not WhatsApp's original media reference.
 */
export async function uploadArchivedGroupMedia(
  baileys: Baileys, socket: WASocket, group: string, row: ArchivedGroupHistoryMessage, ownGroupJid: string,
  aliases: ReadonlyMap<string, string>, limits: { timeoutMs: number; maxBytes: number }
): Promise<{ message: WAMessage; bytes: number } | undefined> {
  const media = row.media;
  const archived = media && archivedKey(baileys, row, group, ownGroupJid, aliases);
  if (!media || !archived || (media.sizeBytes !== undefined && media.sizeBytes > limits.maxBytes)) return undefined;
  const kind = ARCHIVED_MEDIA[media.kind];
  const file = await media.read();
  if (!file?.length || file.length > limits.maxBytes) return undefined;
  const encrypted = await baileys.encryptedStream(file, kind.type);
  let directPath: string | undefined;
  try {
    const upload = await socket.waUploadToServer(encrypted.encFilePath, {
      mediaType: kind.type, fileEncSha256B64: encrypted.fileEncSha256.toString('base64'), timeoutMs: limits.timeoutMs
    });
    directPath = upload.directPath;
  } finally {
    await unlink(encrypted.encFilePath);
    if (encrypted.originalFilePath) await unlink(encrypted.originalFilePath).catch(() => undefined);
  }
  if (!directPath) return undefined;
  const caption = kind.caption ? row.text.trim() : '';
  const content = {
    directPath, mediaKey: encrypted.mediaKey, mediaKeyTimestamp: Math.floor(Date.now() / 1000),
    fileSha256: encrypted.fileSha256, fileEncSha256: encrypted.fileEncSha256, fileLength: encrypted.fileLength, mimetype: media.mimeType,
    ...(caption ? { caption } : {}),
    ...(media.kind === 'ptt' ? { ptt: true } : {}),
    ...(media.kind === 'document' && media.filename ? { fileName: media.filename } : {})
  };
  const message: WAMessage = { key: archived.key, participant: archived.key.participant, messageTimestamp: archived.timestamp, status: 2,
    message: { [kind.field]: content } };
  return { message, bytes: file.length };
}
