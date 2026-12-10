import type { PrismaClient } from '@prisma/client';

/**
 * Which chats a bot dismantled before leaving (user 12-10: the crew's Chats page tells chats a bot left apart from chats
 * it dismantled first). From 12-10 the host records every dismantle it verified (`group.dismantled`, any caller: the
 * console, plugins' community operations, commands); before that, the console's dismantle controls are the record, and
 * a community dismantled from the console took its linked groups with it.
 */
export const GROUP_DISMANTLED_ACTION = 'group.dismantled';
const NATIVE_CONTROL_MUTATED = 'whatsapp.native_control.mutated';
const DISMANTLE_CONTROLS = ['group.dismantle', 'community.dismantle'] as const;

export interface ChatDismantle {
  at: Date;
  /** The bot that dismantled it, when the record says. */
  bindingId: string | null;
  /** group: the chat itself; community: dismantled with its community. */
  via: 'group' | 'community';
}

type Db = Pick<PrismaClient, 'auditLog' | 'groupRegistry' | 'groupCommunityMetadata'>;

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The dismantles recorded for the given chats, the latest per chat. */
export async function dismantledChats(db: Db, chatIds: readonly string[]): Promise<Map<string, ChatDismantle>> {
  const found = new Map<string, ChatDismantle>();
  if (!chatIds.length) return found;
  const wanted = new Set(chatIds);
  const rows = await db.auditLog.findMany({
    where: { OR: [
      { action: GROUP_DISMANTLED_ACTION },
      ...DISMANTLE_CONTROLS.map((controlId) => ({ action: NATIVE_CONTROL_MUTATED, targetJson: { path: ['controlId'], equals: controlId } }))
    ] },
    select: { action: true, createdAt: true, groupId: true, targetJson: true },
    orderBy: { createdAt: 'asc' }
  });
  const groupIds = [...new Set(rows.flatMap((row) => row.groupId ? [row.groupId] : []))];
  const bindingOfGroup = new Map((groupIds.length ? await db.groupRegistry.findMany({ where: { id: { in: groupIds } },
    select: { id: true, runtimeBindingId: true } }) : []).map((group) => [group.id, group.runtimeBindingId]));
  const communities = new Map<string, ChatDismantle>();
  for (const row of rows) {
    const target = objectOf(row.targetJson);
    const chatId = typeof target.chatId === 'string' ? target.chatId : undefined;
    if (!chatId) continue;
    const bindingId = typeof target.runtimeBindingId === 'string' ? target.runtimeBindingId
      : row.groupId ? bindingOfGroup.get(row.groupId) ?? null : null;
    const record: ChatDismantle = { at: row.createdAt, bindingId, via: 'group' };
    if (wanted.has(chatId)) found.set(chatId, record);
    if (row.action === NATIVE_CONTROL_MUTATED && target.controlId === 'community.dismantle') communities.set(chatId, record);
  }
  // Before 12-10 a community dismantle recorded only its main group: its linked groups went with it.
  if (communities.size) {
    const children = await db.groupCommunityMetadata.findMany({
      where: { linkedParentChatId: { in: [...communities.keys()] }, group: { chatId: { in: [...wanted] } } },
      select: { linkedParentChatId: true, group: { select: { chatId: true } } }
    });
    for (const child of children) {
      const community = child.linkedParentChatId ? communities.get(child.linkedParentChatId) : undefined;
      if (community && !found.has(child.group.chatId)) found.set(child.group.chatId, { ...community, via: 'community' });
    }
  }
  return found;
}
