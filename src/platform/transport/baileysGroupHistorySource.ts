import type { BaileysEventMap, WASocket, WAMessage } from '@whiskeysockets/baileys';
import type { NormalizedMessage } from './transportTypes';

type Baileys = typeof import('@whiskeysockets/baileys');
export type ReadLinkedGroupHistory = (group: string, limit: number) => Promise<{ account: string; messages: NormalizedMessage[] }>;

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
