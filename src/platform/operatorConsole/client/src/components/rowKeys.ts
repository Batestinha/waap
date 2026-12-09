import { useRef } from 'react';

/**
 * Row identity for every list the structured-list editor draws (12-09, USER: "it should be wabp that determines this, not
 * each plugin"). A row's ID is the plugin's data, and it may change while someone types: a new row's ID follows its label
 * (`idFrom`), so a React key built from it remounted the row on every character and the field lost focus. The console
 * owns the keys instead. Plugin IDs are only a hint for which row is which when rows are added, removed or moved; they are
 * never the key, so no layout a plugin sends can bring this back.
 */
export interface RowKeyState {
  /** The rows' IDs as last drawn ('' for a row without one). */
  ids: string[];
  keys: string[];
  /** The next fresh key number. */
  next: number;
}

/** The keys for `ids`, given the keys of the previous draw: pure, so the rules below are tested without a browser. */
export function nextRowKeys(previous: RowKeyState | undefined, ids: readonly string[]): RowKeyState {
  if (!previous) return { ids: [...ids], keys: ids.map((_id, index) => `row-${index}`), next: ids.length };
  if (previous.ids.length === ids.length) {
    // The same rows in another order (Move up, Move down): each key follows its row.
    if (isReorder(previous.ids, ids)) return { ids: [...ids], keys: ids.map((id) => previous.keys[previous.ids.indexOf(id)]!), next: previous.next };
    // Otherwise rows were edited in place, typing included, even into a row's own ID: every key stays.
    return { ids: [...ids], keys: previous.keys, next: previous.next };
  }
  // Rows added or removed: a row whose ID is still there keeps its key (each previous key once); new rows get new keys.
  let next = previous.next;
  const used = new Set<number>();
  const keys = ids.map((id) => {
    const at = id === '' ? -1 : previous.ids.findIndex((candidate, index) => !used.has(index) && candidate === id);
    if (at >= 0) { used.add(at); return previous.keys[at]!; }
    return `row-${next++}`;
  });
  return { ids: [...ids], keys, next };
}

function isReorder(before: readonly string[], after: readonly string[]): boolean {
  if (before.every((id, index) => id === after[index])) return false;
  const unique = (ids: readonly string[]) => ids.every((id) => id !== '') && new Set(ids).size === ids.length;
  return unique(before) && unique(after) && after.every((id) => before.includes(id));
}

/** Stable keys for the rows drawn from `ids` (each row's plugin ID, '' when it has none), one per row, in order. */
export function useRowKeys(ids: readonly string[]): string[] {
  const state = useRef<RowKeyState | undefined>(undefined);
  // Computed while drawing: the result depends only on the previous draw and `ids`, so drawing twice gives the same keys.
  state.current = nextRowKeys(state.current, ids);
  return state.current.keys;
}
