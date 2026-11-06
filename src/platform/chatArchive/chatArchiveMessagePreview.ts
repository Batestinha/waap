import type { ChatArchiveMention } from './chatArchiveService';

export function publicMessageText(body: string, mentions: readonly ChatArchiveMention[]): string {
  const characters = Array.from(body);
  const ordered = [...mentions].sort((left, right) => (right.start ?? -1) - (left.start ?? -1));
  const unresolved: ChatArchiveMention[] = [];
  for (const mention of ordered) {
    const label = `@${mention.identity?.displayName?.trim() || 'Unknown participant'}`;
    if (mention.start !== null && mention.start !== undefined && mention.length !== null && mention.length !== undefined
      && mention.start >= 0 && mention.start + mention.length <= characters.length) {
      characters.splice(mention.start, mention.length, ...Array.from(label));
    } else unresolved.push(mention);
  }
  let rendered = characters.join('');
  for (const mention of unresolved) {
    if (mention.token) rendered = rendered.split(mention.token).join(`@${mention.identity?.displayName?.trim() || 'Unknown participant'}`);
  }
  return rendered;
}
