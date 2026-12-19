import emojiDataUrl from './emojiData.json?url';

export const emojiGroups = ['smileys', 'people', 'nature', 'food', 'travel', 'activities', 'objects', 'symbols', 'flags'] as const;
type EmojiGroup = typeof emojiGroups[number];
export type EmojiEntry = readonly [emoji: string, en: string, pt: string, shortcode: string, tagsEn: string, tagsPt: string, tones?: readonly string[]];

const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const searchText = (value: string) => normalize(value).replace(/[_-]/g, ' ');
const shortcodeKey = (value: string) => normalize(value).replace(/-/g, '_');
const shortcodeAliases: Record<string, readonly string[]> = { '😄': ['smile'] };

export function createEmojiCatalog(groups: Record<EmojiGroup, readonly EmojiEntry[]>) {
  const byEmoji = new Map<string, EmojiEntry>();
  const byShortcode = new Map<string, EmojiEntry>();
  const index = emojiGroups.flatMap(group => groups[group].map(entry => {
    const [emoji, en, pt, shortcode, tagsEn, tagsPt] = entry;
    byEmoji.set(emoji, entry);
    const shortcodes = [shortcode, ...(shortcodeAliases[emoji] ?? [])];
    for (const name of shortcodes) byShortcode.set(shortcodeKey(name), entry);
    return { entry, labels: [en, pt, ...shortcodes].map(searchText), tags: searchText(tagsEn + ' ' + tagsPt) };
  }));

  return {
    groups,
    byEmoji,
    exact: (query: string) => byShortcode.get(shortcodeKey(query)),
    search(query: string, limit = Infinity) {
      const term = searchText(query.trim());
      const matches: EmojiEntry[][] = [[], [], [], []];
      for (const { entry, labels, tags } of index) {
        const rank = labels.includes(term) ? 0
          : labels.some(label => label.startsWith(term)) ? 1
          : labels.some(label => label.includes(term)) ? 2
          : tags.includes(term) ? 3 : -1;
        if (rank >= 0) matches[rank]!.push(entry);
      }
      return matches.flat().slice(0, limit);
    },
  };
}

export type EmojiCatalog = ReturnType<typeof createEmojiCatalog>;
type EmojiData = { groups: Record<EmojiGroup, EmojiEntry[]> };
let loading: Promise<EmojiCatalog> | undefined;
let importFailed = false;
async function readCatalog() {
  if (!importFailed) {
    try {
      const { default: data } = await import('./emojiData.json');
      return data as unknown as EmojiData;
    } catch (error) {
      importFailed = true;
      throw error;
    }
  }
  // Browser module maps can remember a failed import. Retry via the static asset URL.
  const response = await fetch(emojiDataUrl, { cache: 'reload' });
  if (!response.ok) throw new Error('Emoji data could not be loaded.');
  return await response.json() as EmojiData;
}

export function loadEmojiCatalog() {
  loading ??= readCatalog().then(data => createEmojiCatalog(data.groups)).catch(error => {
    loading = undefined;
    throw error;
  });
  return loading;
}

const recentsKey = 'waap.chats.emoji.recents';
const toneKey = 'waap.chats.emoji.tone';
let recents: string[] | undefined;
let tone: number | undefined;
function readPreference(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; }
}
function writePreference(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Storage can be unavailable. */ }
}
export function readRecentEmoji() {
  const stored = readPreference(recentsKey);
  return Array.isArray(stored) ? [...new Set(stored.filter((value): value is string => typeof value === 'string'))].slice(0, 32) : recents ?? [];
}
export function rememberEmoji(entry: EmojiEntry) {
  recents = [entry[0], ...readRecentEmoji().filter(emoji => emoji !== entry[0])].slice(0, 32);
  writePreference(recentsKey, recents);
  return recents;
}
export function readEmojiTone() {
  const stored = readPreference(toneKey);
  return typeof stored === 'number' && Number.isInteger(stored) && stored >= 0 && stored <= 5 ? stored : tone ?? 0;
}
export function rememberEmojiTone(value: number) {
  tone = value;
  writePreference(toneKey, tone);
}
export function tonedEmoji(entry: EmojiEntry, tone: number) {
  return entry[6]?.[tone - 1] ?? entry[0];
}

export function emojiCompletionQuery(text: string, end: number) {
  const match = /(?:^|\s):([\p{L}\p{M}\p{N}_+-]{1,80})(:?)$/u.exec(text.slice(0, end));
  const query = match?.[1];
  if (!query || !/^\p{L}\p{M}*\p{L}/u.test(query)) return null;
  const closed = match[2] === ':';
  return { start: end - query.length - (closed ? 2 : 1), end, query, closed };
}
