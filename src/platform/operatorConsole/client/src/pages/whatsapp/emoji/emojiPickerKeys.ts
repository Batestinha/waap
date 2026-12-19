export interface EmojiPosition { section: number; index: number }

export function moveEmoji(sizes: readonly number[], position: EmojiPosition, key: string, columns: number): EmojiPosition {
  const size = sizes[position.section] ?? 0;
  const { section, index } = position;
  if (key === 'ArrowLeft' && index > 0) return { section, index: index - 1 };
  if (key === 'ArrowRight' && index + 1 < size) return { section, index: index + 1 };
  if (key === 'ArrowUp' && index >= columns) return { section, index: index - columns };
  if (key === 'ArrowDown' && Math.floor(index / columns) < Math.floor((size - 1) / columns)) {
    return { section, index: Math.min(size - 1, index + columns) };
  }
  const backwards = key === 'ArrowLeft' || key === 'ArrowUp';
  const next = section + (backwards ? -1 : 1);
  const nextSize = sizes[next];
  if (!nextSize) return position;
  if (key === 'ArrowLeft') return { section: next, index: nextSize - 1 };
  if (key === 'ArrowRight') return { section: next, index: 0 };
  const lastRow = backwards ? Math.floor((nextSize - 1) / columns) * columns : 0;
  return { section: next, index: Math.min(nextSize - 1, lastRow + index % columns) };
}

export function emojiGridKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'isComposing' | 'preventDefault' | 'stopPropagation'>,
  actions: { move(key: string): void; choose(): void; search(key: string): void; close(): void }) {
  if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
  const { key } = event;
  if (key === 'Escape') actions.close();
  else if (key === 'Enter') actions.choose();
  else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) actions.move(key);
  else if (key.length === 1 && key !== ' ') actions.search(key);
  else return;
  event.preventDefault();
  event.stopPropagation();
}
