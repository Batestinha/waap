export interface QuickReply {
  shortcut: string;
  text: string;
}

export function quickReplyQuery(text: string, offset: number) {
  if (offset !== text.length || /^\/[\p{L}\p{M}\p{N}_-]*$/u.exec(text)?.[0] !== text) return null;
  return { start: 0, end: offset, query: text.slice(1) };
}

const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export function matchQuickReplies(replies: QuickReply[], query: string) {
  const match = normalize(query);
  return replies.filter(reply => normalize(reply.shortcut).startsWith(match)).slice(0, 8);
}
