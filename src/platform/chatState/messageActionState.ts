import { Prisma, type PrismaClient } from '@prisma/client';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';

export interface MessageActionState {
  deleted: boolean;
  starred?: boolean;
  pinned?: boolean;
  kept?: boolean;
  revisions: Record<'star' | 'pin' | 'keep', string | null>;
}

export const messageActionPair = {
  star: 'star', unstar: 'star',
  'pin-message': 'pin', 'unpin-message': 'pin',
  keep: 'keep', unkeep: 'keep'
} as const;

export type PairedMessageAction = keyof typeof messageActionPair;

export function isPairedMessageAction(action: string): action is PairedMessageAction {
  return Object.hasOwn(messageActionPair, action);
}

interface MessageStateTarget {
  runtimeBindingId: string;
  addresses: string[];
  waMsgId: string;
  fromMe: boolean;
}

const deletionTypes = ['message_deleted', 'revoked'];

function readMessageNotices(db: PrismaClient, target: MessageStateTarget, noticeTypes: string[][]) {
  const stanzaId = parseSerializedWhatsAppMessageId(target.waMsgId)?.stanzaId ?? target.waMsgId;
  const direction = target.fromMe ? 'true' : 'false';
  return db.$queryRaw<{ id: string; messageType: string; archivePinExpiresAt: Date | null; bodyText: string | null }[]>`
      SELECT notice.*, d."bodyText"
      FROM (VALUES ${Prisma.join(noticeTypes.map(types => Prisma.sql`(ARRAY[${Prisma.join(types)}]::text[])`))}) kinds(types)
      CROSS JOIN LATERAL (
        SELECT m.id, m."messageType", m."archivePinExpiresAt"
        FROM "WaMessageReply" r
        JOIN "WaMessage" m ON m.id = r."waMessageId"
        WHERE (CASE WHEN r."targetWaMsgId" ~ '^(true|false)_[^_]+_[^_]+'
                    THEN split_part(r."targetWaMsgId", '_', 3) ELSE r."targetWaMsgId" END) = ${stanzaId}
          AND m."runtimeBindingId" = ${target.runtimeBindingId}
          AND m."chatId" IN (${Prisma.join(target.addresses)})
          AND m."messageType" = ANY(kinds.types)
          AND (r."targetWaMsgId" = ${stanzaId} OR (
            split_part(r."targetWaMsgId", '_', 1) = ${direction}
            AND split_part(r."targetWaMsgId", '_', 2) IN (${Prisma.join(target.addresses)})
          ))
        ORDER BY m.timestamp DESC, m.id DESC
        LIMIT 1
      ) notice
      LEFT JOIN "WaMessageSearchDocument" d ON d."waMessageId" = notice.id`;
}

export async function isArchivedMessageRevoked(db: PrismaClient, target: MessageStateTarget): Promise<boolean> {
  return (await readMessageNotices(db, target, [deletionTypes])).length > 0;
}

export async function readMessageActionState(db: PrismaClient, target: MessageStateTarget & { disappearing: boolean },
  now = new Date()): Promise<MessageActionState> {
  const stanzaId = parseSerializedWhatsAppMessageId(target.waMsgId)?.stanzaId ?? target.waMsgId;
  const [star, notices] = await Promise.all([
    db.waMessageStar.findFirst({
      where: { runtimeBindingId: target.runtimeBindingId, chatId: { in: target.addresses }, stanzaId, fromMe: target.fromMe },
      orderBy: [{ observedAt: 'desc' }, { chatId: 'asc' }],
      select: { starred: true, observedAt: true }
    }),
    readMessageNotices(db, target, [
      deletionTypes,
      ...(target.addresses.some(id => id.endsWith('@g.us')) ? [['pin_in_chat']] : []),
      ...(target.disappearing ? [['keep_in_chat', 'unkeep_in_chat']] : [])
    ])
  ]);
  const pin = notices.find(notice => notice.messageType === 'pin_in_chat');
  const keep = notices.find(notice => notice.messageType === 'keep_in_chat' || notice.messageType === 'unkeep_in_chat');
  const pinned = pin?.archivePinExpiresAt ? pin.archivePinExpiresAt > now : pin?.bodyText === 'Unpinned a message' ? false : undefined;
  return {
    deleted: notices.some(notice => deletionTypes.includes(notice.messageType)),
    ...(star ? { starred: star.starred } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
    ...(keep ? { kept: keep.messageType === 'keep_in_chat' } : {}),
    revisions: {
      star: star ? `${star.observedAt.toISOString()}:${star.starred}` : null,
      pin: pin ? `${pin.id}:${pinned ?? 'unknown'}` : null,
      keep: keep?.id ?? null
    }
  };
}

export const editCaptionTypes = ['image', 'video', 'document'];
const editWindowMs = 15 * 60_000;
const nonForwardableTypes = new Set([
  'poll', 'poll_creation', 'poll_update', 'event', 'scheduled_event_creation', 'reaction', 'album'
]);

export function canForwardArchivedMessage(message: { messageType: string; archiveViewOnce?: boolean | null | undefined }): boolean {
  return message.archiveViewOnce !== true && !nonForwardableTypes.has(message.messageType);
}

export function canEditArchivedMessage(message: {
  fromMe: boolean; timestamp: Date; messageType: string; archiveViewOnce?: boolean | null | undefined;
}, text: string, now = new Date()): boolean {
  const age = now.getTime() - message.timestamp.getTime();
  return message.fromMe && message.archiveViewOnce !== true && age >= 0 && age < editWindowMs && Boolean(text.trim()) &&
    (['chat', 'text'].includes(message.messageType) || editCaptionTypes.includes(message.messageType));
}

export function pairedMessageAction(state: MessageActionState, pair: typeof messageActionPair[PairedMessageAction]): PairedMessageAction {
  if (pair === 'star') return state.starred ? 'unstar' : 'star';
  if (pair === 'pin') return state.pinned ? 'unpin-message' : 'pin-message';
  return state.kept ? 'unkeep' : 'keep';
}
