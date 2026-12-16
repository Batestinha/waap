/** Legacy snapshots are retained for review. Only crew rules apply to new members. */
export interface CrewStartingDefault {
  capturedFrom: string;
  capturedAt: string;
  capturedBy: string;
  /** botProfileId null: the bot does not act in the chat (stands aside). */
  chats: Array<{ chatId: string; botProfileId: string | null }>;
  /** botProfileIds null: the bot does not act in the person's private chat; otherwise their private-only profiles. */
  people: Array<{ identityId: string; botProfileIds: string[] | null }>;
}

export function parseStartingDefault(value: unknown): CrewStartingDefault | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Partial<CrewStartingDefault>;
  const chats = (Array.isArray(raw.chats) ? raw.chats : []).flatMap((chat) =>
    chat && typeof chat.chatId === 'string' && (chat.botProfileId === null || typeof chat.botProfileId === 'string')
      ? [{ chatId: chat.chatId, botProfileId: chat.botProfileId }] : []);
  const people = (Array.isArray(raw.people) ? raw.people : []).flatMap((person) =>
    person && typeof person.identityId === 'string'
      && (person.botProfileIds === null || (Array.isArray(person.botProfileIds) && person.botProfileIds.every((id) => typeof id === 'string')))
      ? [{ identityId: person.identityId, botProfileIds: person.botProfileIds === null ? null : [...person.botProfileIds] }] : []);
  return { capturedFrom: String(raw.capturedFrom ?? ''), capturedAt: String(raw.capturedAt ?? ''), capturedBy: String(raw.capturedBy ?? ''), chats, people };
}
