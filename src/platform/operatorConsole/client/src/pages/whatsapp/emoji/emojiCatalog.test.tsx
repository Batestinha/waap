import { afterEach, describe, expect, it, vi } from 'vitest';
import { emojiCompletionQuery, loadEmojiCatalog, readEmojiTone, readRecentEmoji, rememberEmoji, rememberEmojiTone, tonedEmoji, type EmojiEntry } from './emojiCatalog';
import { emojiGridKey, moveEmoji } from './emojiPickerKeys';

afterEach(() => vi.unstubAllGlobals());

describe('emoji catalog', () => {
  it('ranks label and shortcode prefixes ahead of tags and ignores case and accents in either language', async () => {
    const catalog = await loadEmojiCatalog();
    expect(catalog.search('PÓLEGAR PARA CIMA')[0]?.[0]).toBe('👍️');
    expect(catalog.search('BICÍCLETA')[0]?.[0]).toBe('🚲️');
    expect(catalog.search('THUMBS_UP')[0]?.[0]).toBe('👍️');
    expect(catalog.search('SMÍLE', 8)[0]?.[0]).toBe('😄');
    expect(catalog.search('SMÍLE', 8)).toHaveLength(8);
    expect(catalog.search('pollex-no-match')).toEqual([]);
    expect(catalog.exact('Smíle')?.[0]).toBe('😄');
    expect(catalog.exact('thumbs-up')?.[0]).toBe('👍️');
    expect(catalog.exact('smi')).toBeUndefined();
  });

  it('retries a failed module import using the same-origin data asset', async () => {
    const { groups } = await loadEmojiCatalog();
    const fetch = vi.fn(async () => Response.json({ groups }));
    vi.stubGlobal('fetch', fetch);
    vi.resetModules();
    vi.doMock('./emojiData.json', () => { throw new Error('Emoji chunk failed'); });
    try {
      const { loadEmojiCatalog: retryableLoad } = await import('./emojiCatalog');
      await expect(retryableLoad()).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
      expect((await retryableLoad()).exact('smile')?.[0]).toBe('😄');
      expect(fetch).toHaveBeenCalledWith(expect.stringContaining('emojiData.json'), { cache: 'reload' });
    } finally {
      vi.doUnmock('./emojiData.json');
    }
  });

  it('stores the last 32 distinct emoji in most recent order and applies the saved tone', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key),
      setItem: (key: string, value: string) => values.set(key, value),
    });
    const catalog = await loadEmojiCatalog();
    const entries = catalog.groups.smileys.slice(0, 33);
    entries.forEach(rememberEmoji);
    expect(readRecentEmoji()).toEqual(entries.slice(1).reverse().map(entry => entry[0]));
    rememberEmoji(entries[1]!);
    expect(readRecentEmoji().slice(0, 3)).toEqual([entries[1]![0], entries[32]![0], entries[31]![0]]);
    const thumbs = catalog.exact('thumbs_up')!;
    expect(tonedEmoji(thumbs, 0)).toBe('👍️');
    rememberEmojiTone(5);
    expect(tonedEmoji(thumbs, readEmojiTone())).toBe('👍🏿');
    expect(tonedEmoji(entries[0]!, readEmojiTone())).toBe(entries[0]![0]);
  });

  it('remembers choices for the session when storage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('Storage disabled'); },
      setItem: () => { throw new Error('Storage disabled'); },
    });
    const entry: EmojiEntry = ['🎉', 'party popper', 'confetes', 'party_popper', '', ''];
    rememberEmoji(entry);
    rememberEmojiTone(3);
    expect(readRecentEmoji()[0]).toBe('🎉');
    expect(readEmojiTone()).toBe(3);
  });
});

describe('emoji completion', () => {
  it.each([
    [':sm', 3, { start: 0, end: 3, query: 'sm', closed: false }],
    ['Hi :smile: friend', 10, { start: 3, end: 10, query: 'smile', closed: true }],
    ['Hi\n:áé', 6, { start: 3, end: 6, query: 'áé', closed: false }],
    [':thumbs_up', 10, { start: 0, end: 10, query: 'thumbs_up', closed: false }],
  ])('detects the shortcode ending at the caret in %s', (text, end, expected) => {
    expect(emojiCompletionQuery(text, end)).toEqual(expected);
  });

  it.each(['https://host/path/:smile', 'https://host/:smile:', '10:30', '10:am', '::smile', 'Hello:smile', 'Hey :a', ':1smile', ':s1'])
    ('ignores %s', text => expect(emojiCompletionQuery(text, text.length)).toBeNull());
});

describe('emoji picker keyboard', () => {
  it('navigates uneven rows and moves between sections', () => {
    const sizes = [4, 8, 2];
    expect(moveEmoji(sizes, { section: 0, index: 2 }, 'ArrowDown', 3)).toEqual({ section: 0, index: 3 });
    expect(moveEmoji(sizes, { section: 0, index: 3 }, 'ArrowDown', 3)).toEqual({ section: 1, index: 0 });
    expect(moveEmoji(sizes, { section: 1, index: 2 }, 'ArrowUp', 3)).toEqual({ section: 0, index: 3 });
    expect(moveEmoji(sizes, { section: 1, index: 7 }, 'ArrowRight', 3)).toEqual({ section: 2, index: 0 });
    expect(moveEmoji(sizes, { section: 2, index: 0 }, 'ArrowLeft', 3)).toEqual({ section: 1, index: 7 });
    expect(moveEmoji(sizes, { section: 2, index: 1 }, 'ArrowDown', 3)).toEqual({ section: 2, index: 1 });
  });

  it('routes arrows, typing, Enter and Escape without bubbling to the composer', () => {
    const actions = { move: vi.fn(), choose: vi.fn(), search: vi.fn(), close: vi.fn() };
    const press = (key: string, isComposing = false) => {
      const event = { key, isComposing, ctrlKey: false, altKey: false, metaKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      emojiGridKey(event, actions);
      return event;
    };
    expect(press('ArrowDown').stopPropagation).toHaveBeenCalledOnce();
    expect(press('Enter').preventDefault).toHaveBeenCalledOnce();
    expect(press('Escape').stopPropagation).toHaveBeenCalledOnce();
    press('é');
    expect(press('Enter', true).preventDefault).not.toHaveBeenCalled();
    expect(press('Tab').preventDefault).not.toHaveBeenCalled();
    expect(actions.move).toHaveBeenCalledWith('ArrowDown');
    expect(actions.choose).toHaveBeenCalledOnce();
    expect(actions.close).toHaveBeenCalledOnce();
    expect(actions.search).toHaveBeenCalledWith('é');
  });
});
