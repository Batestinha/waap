import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * The WABP fixture flag (user 12-10: "add wabp fixture flag so henceforth test groups are marked"): whether a chat is a
 * test group (fixture) or production, for every bot alike. A chat's own mark wins; else a chat of a community follows its
 * main group's mark; else the WhatsApp Web canary's designated groups are fixtures; everything else is production.
 * Marks are platform settings, one row per chat (no statistics trigger watches these keys).
 */
export const CHAT_FIXTURE_KEY_PREFIX = 'chat.fixture/';
export const COMPATIBILITY_TARGETS_KEY = 'whatsappWeb.compatibility.targets.v1';

/** Who marked it: the operator in the console, the console's create form, or the 12-10 one-time marking of old test groups. */
export type ChatFixtureSource = 'operator' | 'creation' | 'grandfathered';
export interface ChatFixtureMark { fixture: boolean; source: ChatFixtureSource; markedAt: string }
/** marked: its own mark; community: its community's main group's mark; canary: a designated WhatsApp Web canary group. */
export interface ChatFixtureStatus { fixture: boolean; reason: 'marked' | 'community' | 'canary' | null; source: ChatFixtureSource | null }

type Db = Pick<PrismaClient, 'botSetting'>;

export function chatFixtureKey(chatId: string): string {
  return `${CHAT_FIXTURE_KEY_PREFIX}${chatId}`;
}

function markOf(value: unknown): ChatFixtureMark | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.fixture !== 'boolean') return undefined;
  const source = row.source === 'creation' || row.source === 'grandfathered' ? row.source : 'operator';
  return { fixture: row.fixture, source, markedAt: typeof row.markedAt === 'string' ? row.markedAt : '' };
}

/** The marks of the given chats (all marks without a list). */
export async function readChatFixtureMarks(db: Db, chatIds?: readonly string[]): Promise<Map<string, ChatFixtureMark>> {
  if (chatIds && !chatIds.length) return new Map();
  const rows = await db.botSetting.findMany({
    where: chatIds ? { key: { in: [...new Set(chatIds)].map(chatFixtureKey) } } : { key: { startsWith: CHAT_FIXTURE_KEY_PREFIX } },
    select: { key: true, valueJson: true }
  });
  const marks = new Map<string, ChatFixtureMark>();
  for (const row of rows) {
    const mark = markOf(row.valueJson);
    if (mark) marks.set(row.key.slice(CHAT_FIXTURE_KEY_PREFIX.length), mark);
  }
  return marks;
}

/** Marks a chat as a fixture (true) or production (false); null removes its own mark, so it follows its community again. */
export async function setChatFixture(db: Db, input: { chatId: string; fixture: boolean | null; source: ChatFixtureSource; now?: Date }): Promise<void> {
  const key = chatFixtureKey(input.chatId);
  if (input.fixture === null) {
    await db.botSetting.deleteMany({ where: { key } });
    return;
  }
  const valueJson = { fixture: input.fixture, source: input.source, markedAt: (input.now ?? new Date()).toISOString() } satisfies Prisma.InputJsonObject;
  await db.botSetting.upsert({
    where: { key },
    create: { key, valueJson, description: 'WABP fixture flag: whether this chat is a test group' },
    update: { valueJson }
  });
}

/** The chats the WhatsApp Web canary designates as its fixture groups (as statistics count them). */
export async function canaryFixtureChats(db: Db): Promise<Set<string>> {
  const row = await db.botSetting.findUnique({ where: { key: COMPATIBILITY_TARGETS_KEY }, select: { valueJson: true } });
  const targets = Array.isArray(row?.valueJson) ? row!.valueJson : [];
  return new Set(targets.flatMap((target) => target && typeof target === 'object' && !Array.isArray(target)
    && typeof (target as Record<string, unknown>).groupChatId === 'string' ? [(target as Record<string, string>).groupChatId!] : []));
}

/** Whether one chat is a fixture, from its own mark, its community's main group's, or the canary's groups. */
export function chatFixtureStatus(chatId: string, input: {
  marks: ReadonlyMap<string, ChatFixtureMark>;
  /** The chat's community main group, when it is a chat of a community (not the main group itself). */
  rootChatId?: string | null | undefined;
  canary: ReadonlySet<string>;
}): ChatFixtureStatus {
  const own = input.marks.get(chatId);
  if (own) return { fixture: own.fixture, reason: 'marked', source: own.source };
  const root = input.rootChatId && input.rootChatId !== chatId ? input.marks.get(input.rootChatId) : undefined;
  if (root) return { fixture: root.fixture, reason: 'community', source: root.source };
  if (input.canary.has(chatId)) return { fixture: true, reason: 'canary', source: null };
  return { fixture: false, reason: null, source: null };
}

/** The chat a console create action made, from the runtime's answer ({ created: { chatId } }, possibly wrapped). */
export function createdChatId(result: unknown): string | undefined {
  const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
  for (const candidate of [record(result), record(record(result)?.result)]) {
    const chatId = record(candidate?.created)?.chatId;
    if (typeof chatId === 'string' && chatId.endsWith('@g.us')) return chatId;
  }
  return undefined;
}
