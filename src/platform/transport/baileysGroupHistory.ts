import type { BinaryNode, WASocket, WAMessage } from '@whiskeysockets/baileys';

type Baileys = typeof import('@whiskeysockets/baileys');
const DAY = 86_400;
// WhatsApp's Web AB property registry. Missing rollout flags default to off.
const ADD_ACCOUNT = '15313';
const ADD_GROUP = '23245';
const POST_JOIN_ACCOUNT = '26451';
const POST_JOIN_GROUP = '30905';
const MESSAGE_LIMIT = '18405';
const HISTORY_WINDOW = '18406';
const NEW_MEMBER_WINDOW = '30333';
const historyPropertyCodes = new Map<string, string>([
  ['group_history_send', ADD_ACCOUNT],
  ['group_history_send_group_level', ADD_GROUP],
  ['group_history_send_after_join', POST_JOIN_ACCOUNT],
  ['group_history_send_after_join_group_level', POST_JOIN_GROUP],
  ['group_history_message_count_limit', MESSAGE_LIMIT],
  ['group_history_messages_time_limit_secs', HISTORY_WINDOW],
  ['group_history_new_user_threshold_secs', NEW_MEMBER_WINDOW]
]);

export interface GroupHistoryAudience {
  receivers: string[];
  aliases: Map<string, string>;
  joinTime: number;
  addressingMode: string;
  maxMessages: number;
  windowSeconds: number;
  /** The group has disappearing messages on now. Records that carry no expiration of their own must stay out. */
  disappearing: boolean;
}

function properties(baileys: Baileys, result: BinaryNode): Map<string, string> {
  const props = baileys.getBinaryNodeChild(result, 'props');
  if (result.tag !== 'iq' || result.attrs.type !== 'result' || !props || props.attrs.delta_update === 'true') {
    throw new Error('WhatsApp did not return a complete group-history policy.');
  }
  const values = new Map<string, string>();
  for (const { attrs } of baileys.getBinaryNodeChildren(props, 'prop')) {
    const name = attrs.name;
    const key = attrs.config_code ?? (name && (historyPropertyCodes.get(name) ?? name));
    const value = attrs.config_value ?? attrs.value;
    if (!key || value === undefined) continue;
    if (values.has(key) && values.get(key) !== value) throw new Error('Conflicting WhatsApp group-history policy.');
    values.set(key, value);
  }
  return values;
}

function enabled(value: string | undefined): boolean {
  return value === 'true' || value === '1';
}

function limit(value: string | undefined, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  const number = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(number) ? number : 0;
}

function directUser(baileys: Baileys, jid: string): string | undefined {
  const user = baileys.jidNormalizedUser(jid);
  if (!/^\d+@(s\.whatsapp\.net|lid)$/.test(user) || baileys.isJidBot(user.replace('@s.whatsapp.net', '@c.us'))) return undefined;
  return user;
}

const GROUP_JID = /^\d+(?:-\d+)?@g\.us$/;

function readHistoryProps(baileys: Baileys, socket: WASocket, attrs: Record<string, string>) {
  return socket.query({
    tag: 'iq', attrs: { to: baileys.S_WHATSAPP_NET, xmlns: 'abt', type: 'get' },
    content: [{ tag: 'props', attrs }]
  }, 10_000).then((result) => properties(baileys, result));
}

interface HistoryPolicy { maxMessages: number; windowSeconds: number; newMemberWindow: number }

/** WhatsApp's rollout flags and limits for sending history to added (or, without `adding`, newly joined) members. */
async function readHistoryPolicy(baileys: Baileys, socket: WASocket, group: string, adding: boolean): Promise<HistoryPolicy | null> {
  const account = await readHistoryProps(baileys, socket, { protocol: '1' });
  const accountFlag = adding ? ADD_ACCOUNT : POST_JOIN_ACCOUNT;
  const groupFlag = adding ? ADD_GROUP : POST_JOIN_GROUP;
  if (!enabled(account.get(accountFlag)) && !enabled((await readHistoryProps(baileys, socket, { group })).get(groupFlag))) return null;
  const maxMessages = Math.min(100, limit(account.get(MESSAGE_LIMIT), 100));
  const windowSeconds = Math.min(14 * DAY, limit(account.get(HISTORY_WINDOW), 30 * DAY));
  const newMemberWindow = limit(account.get(NEW_MEMBER_WINDOW), 30 * DAY);
  return maxMessages && windowSeconds && newMemberWindow ? { maxMessages, windowSeconds, newMemberWindow } : null;
}

/** The group's own server record and this account's participant row, when the group can carry shared history. */
async function readHistoryGroup(baileys: Baileys, socket: WASocket, group: string) {
  const iq: BinaryNode = await socket.query({ tag: 'iq', attrs: { to: group, xmlns: 'w:g2', type: 'get' },
    content: [{ tag: 'query', attrs: { request: 'interactive' } }] }, 10_000);
  const metadata = baileys.getBinaryNodeChild(iq, 'group');
  if (iq.tag !== 'iq' || iq.attrs.type !== 'result' || !metadata ||
      ![group, group.split('@')[0]].includes(metadata.attrs.id) ||
      ['parent', 'capi', 'support', 'terminated'].some(tag => baileys.getBinaryNodeChild(metadata, tag))) return undefined;
  const own = new Set([socket.user?.id, socket.user?.lid, socket.authState.creds.me?.id, socket.authState.creds.me?.lid]
    .filter((id): id is string => !!id).map(id => baileys.jidNormalizedUser(id)));
  const participants = baileys.getBinaryNodeChildren(metadata, 'participant');
  const sender = participants.find(node => [node.attrs.jid, node.attrs.phone_number, node.attrs.lid]
    .some(id => id && own.has(baileys.jidNormalizedUser(id))));
  // Members other than admins share history only where the group lets every member share it.
  if (!sender || (!['admin', 'superadmin'].includes(sender.attrs.type ?? '') &&
      (baileys.getBinaryNodeChild(metadata, 'default_sub_group') ||
       baileys.getBinaryNodeChildString(metadata, 'member_share_group_history_mode') !== 'all_member_share'))) return undefined;
  return { metadata, participants, own };
}

/**
 * Whether this account may send recent history to members it adds to a group: WhatsApp has rolled the feature out
 * to the account or the group, and the account is an admin or the group lets every member share history.
 */
export async function canSendAddedGroupHistory(baileys: Baileys, socket: WASocket, group: string): Promise<boolean> {
  if (!GROUP_JID.test(group)) return false;
  return Boolean(await readHistoryPolicy(baileys, socket, group, true) && await readHistoryGroup(baileys, socket, group));
}

// Read the current group's own server response, including join times and previous shares.
// The general Baileys groupMetadata projection discards both fields.
export async function readGroupHistoryAudience(
  baileys: Baileys, socket: WASocket, group: string, requested: readonly string[], now: number, messages: readonly WAMessage[] = [], addStartedAt?: number
): Promise<GroupHistoryAudience | null | undefined> {
  if (!GROUP_JID.test(group) || !requested.length) return undefined;
  const policy = await readHistoryPolicy(baileys, socket, group, addStartedAt !== undefined);
  if (!policy) return null;
  const { maxMessages, windowSeconds, newMemberWindow } = policy;
  const record = await readHistoryGroup(baileys, socket, group);
  if (!record) return undefined;
  const { metadata, participants, own } = record;
  const aliases = new Map<string, string>();
  const members = new Map<string, BinaryNode>();
  for (const node of participants) {
    const ids = [node.attrs.jid, node.attrs.phone_number, node.attrs.lid].filter((id): id is string => !!id);
    if (ids.some(id => own.has(baileys.jidNormalizedUser(id)))) continue;
    if (!ids.length || ids.some(id => !directUser(baileys, id))) continue;
    const primary = directUser(baileys, node.attrs.jid!)!;
    if (members.has(primary)) return undefined;
    members.set(primary, node);
    for (const id of ids) {
      const alias = baileys.jidNormalizedUser(id);
      if (aliases.has(alias) && aliases.get(alias) !== primary) return undefined;
      aliases.set(alias, primary);
    }
  }
  const receivers = new Set<string>();
  let joinTime = now;
  for (const id of requested) {
    const primary = aliases.get(baileys.jidNormalizedUser(id));
    const row = primary && members.get(primary);
    const membership = primary ? observedMembership(baileys, messages, group, aliases, primary) : undefined;
    const joined = row && (row.attrs.join_time === undefined ? (membership?.joined || addStartedAt) : Number(row.attrs.join_time));
    if (!row || !primary || !joined || !Number.isSafeInteger(joined) || joined > now || now - joined > newMemberWindow ||
        (addStartedAt !== undefined && joined < addStartedAt) ||
        (membership && (membership.removed >= joined || membership.shared >= joined)) ||
        (row.attrs.group_history_sent !== undefined && !['false', '0'].includes(row.attrs.group_history_sent)) ||
        (row.attrs.addressable !== undefined && !enabled(row.attrs.addressable))) return undefined;
    receivers.add(primary);
    joinTime = Math.min(joinTime, joined);
  }
  const expiration = baileys.getBinaryNodeChild(metadata, 'ephemeral')?.attrs.expiration;
  return { receivers: [...receivers].sort(), aliases, joinTime,
    addressingMode: metadata.attrs.addressing_mode ?? (participants.some(p => p.attrs.jid?.endsWith('@lid')) ? 'lid' : 'pn'),
    maxMessages, windowSeconds, disappearing: expiration !== undefined && expiration !== '0' };
}

function observedMembership(baileys: Baileys, messages: readonly WAMessage[], group: string, aliases: Map<string, string>, user: string) {
  const state = { joined: 0, removed: 0, shared: 0 };
  const stub = baileys.WAMessageStubType;
  for (const msg of messages) {
    const time = Number(msg.messageTimestamp);
    if (msg.key.remoteJid !== group || !Number.isSafeInteger(time) || time <= 0) continue;
    const meta = msg.message?.messageHistoryNotice?.messageHistoryMetadata ?? msg.message?.messageHistoryBundle?.messageHistoryMetadata;
    if (meta?.historyReceivers?.some(id => aliases.get(baileys.jidNormalizedUser(id)) === user)) state.shared = Math.max(state.shared, time);
    const type = msg.messageStubType;
    const added = type === stub.GROUP_PARTICIPANT_ADD || type === stub.GROUP_PARTICIPANT_INVITE || type === stub.GROUP_PARTICIPANT_ADD_REQUEST_JOIN;
    if (!added && type !== stub.GROUP_PARTICIPANT_LEAVE && type !== stub.GROUP_PARTICIPANT_REMOVE) continue;
    for (const parameter of msg.messageStubParameters ?? []) {
      let ids: unknown[] = [parameter];
      if (parameter.startsWith('{')) {
        try {
          const member = JSON.parse(parameter);
          ids = [member.id, member.lid, member.phoneNumber];
        } catch { continue; }
      }
      if (ids.some(id => typeof id === 'string' && aliases.get(baileys.jidNormalizedUser(id)) === user)) {
        if (added) state.joined = Math.max(state.joined, time);
        else state.removed = Math.max(state.removed, time);
      }
    }
  }
  return state;
}

/** Project only wire content intended for the group. Never serialize the chat cache record itself. */
export function selectGroupHistoryMessages(
  messages: readonly WAMessage[], group: string, audience: GroupHistoryAudience, count: number, ownJid: string
): WAMessage[] {
  const selected = new Map<string, WAMessage>();
  const revoked = new Set<string>();
  for (const message of messages) {
    const revoke = message.message?.protocolMessage;
    if (message.key.remoteJid === group && revoke?.type === 0 && revoke.key?.id) revoked.add(revoke.key.id);
  }
  for (const row of messages) {
    const id = row.key.id;
    const timestamp = Number(row.messageTimestamp);
    const payload = row.message;
    if (!id || revoked.has(id) || row.key.remoteJid !== group || !Number.isSafeInteger(timestamp) ||
        timestamp >= audience.joinTime || timestamp < audience.joinTime - audience.windowSeconds ||
        !payload || row.messageStubType || row.ephemeralDuration || row.ephemeralStartTimestamp ||
        row.ephemeralOffToOn || row.ephemeralOutOfSync || (row.key.fromMe && (row.status ?? 0) < 2)) continue;
    const content = groupHistoryContent(payload);
    if (!content) continue;
    const participant = row.key.participant ?? row.participant ?? (row.key.fromMe ? ownJid : undefined);
    if (!participant) continue;
    selected.set(id, { key: { remoteJid: group, fromMe: !!row.key.fromMe, id, participant },
      participant, messageTimestamp: timestamp, status: 2, message: content });
  }
  return [...selected.values()].sort((a, b) => Number(b.messageTimestamp) - Number(a.messageTimestamp))
    .slice(0, Math.min(count, audience.maxMessages));
}

const mediaKeys = ['directPath', 'mediaKey', 'mediaKeyTimestamp', 'fileSha256', 'fileEncSha256', 'fileLength',
  'mimetype', 'caption', 'width', 'height', 'seconds', 'ptt', 'gifPlayback', 'fileName', 'title', 'pageCount',
  'isAnimated', 'jpegThumbnail', 'waveform'] as const;

function groupHistoryContent(payload: NonNullable<WAMessage['message']>): WAMessage['message'] {
  // Baileys merges the separately decrypted sender-key distribution and group content
  // into one Message. Only the ordinary group content belongs in shared history.
  const fields = Object.keys(payload).filter(key => key !== 'messageContextInfo' && key !== 'senderKeyDistributionMessage' &&
    payload[key as keyof typeof payload] != null);
  if (fields.length !== 1 || payload.messageContextInfo?.messageAddOnDurationInSecs) return undefined;
  const key = fields[0]!;
  if (key === 'conversation') return payload.conversation ? { conversation: payload.conversation } : undefined;
  // Whitelist the fields that belong to a group-visible message. A quoted or forwarded record may
  // contain embedded content from outside the join window, even when the new message is ordinary.
  const source = payload[key as keyof typeof payload] as Record<string, unknown> | undefined;
  if (!source || typeof source !== 'object' || source.viewOnce) return undefined;
  const ctx = source.contextInfo as { expiration?: number; ephemeralSettingTimestamp?: unknown; disappearingMode?: unknown } | undefined;
  if (ctx?.expiration || ctx?.ephemeralSettingTimestamp || ctx?.disappearingMode) return undefined;
  if (key === 'extendedTextMessage') return typeof source.text === 'string' && source.text ? { conversation: source.text } : undefined;
  let allowed: readonly string[];
  switch (key) {
    case 'imageMessage': case 'videoMessage': case 'ptvMessage': case 'audioMessage': case 'documentMessage': case 'stickerMessage':
      if (!source.directPath || !source.mediaKey || !source.fileSha256 || !source.fileEncSha256) return undefined;
      allowed = mediaKeys;
      break;
    case 'contactMessage': allowed = ['displayName', 'vcard']; break;
    case 'locationMessage':
      if (source.isLive) return undefined;
      allowed = ['degreesLatitude', 'degreesLongitude', 'name', 'address', 'url', 'jpegThumbnail']; break;
    default: return undefined;
  }
  const published = Object.fromEntries(allowed.filter(field => source[field] != null).map(field => [field, source[field]]));
  return Object.keys(published).length ? { [key]: published } : undefined;
}
