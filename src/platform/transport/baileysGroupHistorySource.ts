import type { BaileysEventMap, WASocket, WAMessage } from '@whiskeysockets/baileys';
import type { NormalizedMessage } from './transportTypes';

type Baileys = typeof import('@whiskeysockets/baileys');
export type ReadLinkedGroupHistory = (group: string, limit: number) => Promise<{ account: string; messages: NormalizedMessage[] }>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function wid(value: unknown): string | undefined {
  const serialized = typeof value === 'string' ? value : record(value)?._serialized ?? record(value)?.$1;
  return typeof serialized === 'string' ? serialized : undefined;
}

/** Recover ordinary text from the same account's live WhatsApp Web chat. Ignore partial/archive projections. */
export function linkedGroupTextMessages(
  baileys: Baileys, socket: WASocket, group: string, source: Awaited<ReturnType<ReadLinkedGroupHistory>>, ownGroupJid: string
): WAMessage[] {
  const normalized = (id: string) => baileys.jidNormalizedUser(id.replace(/@c\.us$/, '@s.whatsapp.net'));
  const own = [socket.user?.id, socket.user?.lid, socket.authState.creds.me?.id, socket.authState.creds.me?.lid]
    .filter((id): id is string => !!id).map(normalized);
  if (!source.account || !own.includes(normalized(source.account))) return [];
  const rows: WAMessage[] = [];
  for (const msg of source.messages) {
    if (msg.transportProviderId !== 'web' || msg.chatId !== group || msg.type !== 'chat' ||
        msg.isHistoryMessage || msg.historyBundleMessageId || msg.historyBundleSenderWid) continue;
    const raw = record(msg.raw);
    const data = record(raw?._data);
    const key = record(raw?.id);
    if (!raw || !data || !key || typeof key.id !== 'string' || !key.id || wid(key.remote) !== group ||
        typeof key.fromMe !== 'boolean' || key.fromMe !== raw.fromMe || raw.fromMe !== msg.fromMe ||
        wid(msg.fromMe ? raw.to : raw.from) !== group || raw.type !== 'chat' || data.type !== 'chat' ||
        typeof raw.body !== 'string' || !raw.body || raw.body !== data.body || raw.body !== msg.body ||
        !Number.isSafeInteger(raw.timestamp) || raw.timestamp !== data.t || (msg.fromMe && !(typeof raw.ack === 'number' && raw.ack >= 1)) ||
        raw.isEphemeral || raw.hasMedia || raw.isStatus || data.isEphemeral || data.ephemeralDuration || data.ephemeralStartTimestamp ||
        data.isViewOnce || data.viewOnce || data.isUnsentMedia || data.isRevoked || data.isHistoryMessage ||
        data.groupHistoryIndividualMessageInfo || data.groupHistoryBundleMessageKey ||
        data.latestEditMsgKey || data.lastEditTimestamp || data.isNewsletterMsg || data.messageAddOnDurationInSecs) continue;
    const participant = msg.fromMe ? ownGroupJid : wid(key.participant) ?? wid(raw.author);
    if (!participant) continue;
    const author = normalized(participant);
    if (!/^\d+@(s\.whatsapp\.net|lid)$/.test(author)) continue;
    rows.push({ key: { remoteJid: group, id: key.id, fromMe: msg.fromMe, participant: author },
      messageTimestamp: Number(raw.timestamp), status: 2, message: { conversation: raw.body } });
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
