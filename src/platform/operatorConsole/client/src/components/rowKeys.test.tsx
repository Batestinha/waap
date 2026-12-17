import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { followIdFrom, newRow, type Item } from '../builders/structuredList/model';
import { nextRowKeys, type RowKeyState } from './rowKeys';

// 12-09 (USER: "typing in event manager unfocuses the field on each character"; "it should be wabp that determines this,
// not each plugin"): a new choice's ID followed its label as it was typed, and the row's React key was built from that ID,
// so every character remounted the row and dropped focus. The console owns row keys now.
const draw = (ids: string[], previous?: RowKeyState) => nextRowKeys(previous, ids);

/** Every `key={…}` expression in a source file, braces balanced (template literals nest `${…}`). */
function keyExpressions(source: string): string[] {
  const found: string[] = [];
  for (let at = source.indexOf('key={'); at >= 0; at = source.indexOf('key={', at + 1)) {
    let depth = 0; let end = at + 4;
    for (; end < source.length; end += 1) {
      if (source[end] === '{') depth += 1;
      else if (source[end] === '}' && --depth === 0) break;
    }
    found.push(source.slice(at + 5, end));
  }
  return found;
}

describe('row keys belong to the console, not to the plugin\'s IDs', () => {
  it('keeps every key while a row is typed into, its ID included', () => {
    const choice = { idPath: 'id', idFrom: 'label', noun: 'Choice', newItem: { id: '', label: '' } };
    let rows: Item[] = [{ id: 'Hike', label: 'Caminhada' }, { id: 'Travel', label: 'Viagem' }];
    let state = draw(rows.map((row) => String(row.id)));
    rows = [...rows, newRow(choice, rows)];
    state = draw(rows.map((row) => String(row.id)), state);
    const keys = state.keys;
    // Type "Teste" into the new row, the way the editor applies each keystroke (its ID follows the label: idFrom).
    for (const label of ['T', 'Te', 'Tes', 'Test', 'Teste']) {
      const before = rows[2]!;
      rows = rows.map((row, index) => index === 2 ? followIdFrom(before, { ...before, label }, choice, rows.slice(0, 2), false) : row);
      state = draw(rows.map((row) => String(row.id)), state);
      expect(state.keys).toEqual(keys);
    }
    // The ID did follow the label (the plugin's data changed on every character), and the keys did not.
    expect(String(rows[2]!.id)).toMatch(/teste/iu);
  });

  it('gives added rows new keys and keeps the others, wherever the row is added', () => {
    const first = draw(['a', 'b', 'c']);
    const added = draw(['a', 'new', 'b', 'c'], first);
    expect(added.keys).toEqual([first.keys[0], 'row-3', first.keys[1], first.keys[2]]);
    const removed = draw(['a', 'b', 'c'], added);
    expect(removed.keys).toEqual(first.keys);
    // Two rows without an ID yet: each is its own row.
    const blank = draw(['a', '', ''], draw(['a', ''], draw(['a'])));
    expect(new Set(blank.keys).size).toBe(3);
  });

  it('moves each key with its row on Move up or Move down, and draws the same keys twice in a row', () => {
    const first = draw(['a', 'b', 'c']);
    const moved = draw(['b', 'a', 'c'], first);
    expect(moved.keys).toEqual([first.keys[1], first.keys[0], first.keys[2]]);
    expect(draw(['b', 'a', 'c'], moved)).toEqual(moved);
    const grown = draw(['b', 'a', 'c', ''], moved);
    expect(draw(['b', 'a', 'c', ''], grown)).toEqual(grown);
  });

  it('builds no React key from row data in the editors where people type into rows', () => {
    // The structured-list editor and the schema settings form draw rows that plugins define and people type into. Their
    // keys come from useRowKeys, a field path, a stage or timeline ID of the layout, or a position; never from a row's
    // values (structuredGet, idPath, a row ID, a key or a provided token), which a plugin or a person typing may change.
    const here = dirname(fileURLToPath(import.meta.url));
    const structuredList = join(here, '../builders/structuredList');
    const files = [...readdirSync(structuredList).filter((name) => name.endsWith('.tsx') && !name.endsWith('.test.tsx'))
      .map((name) => join(structuredList, name)), join(here, 'SchemaForm.tsx')];
    const offending = files.flatMap((file) => {
      const name = basename(file);
      return keyExpressions(readFileSync(file, 'utf8'))
        .filter((expression) => /structuredGet|idPath|rowId|\btoken\b|\brow\b|\.key\b/u.test(expression))
        // A sample event value is stored under its variable's token, and typing a sample value never changes the token.
        .filter((expression) => !(name === 'sampleEvent.tsx' && (expression === 'token' || expression === 'selected.token')))
        .map((expression) => `${name}: key={${expression}}`);
    });
    expect(offending).toEqual([]);
    // The scan itself: it finds the keys that dropped focus on 12-09.
    expect(keyExpressions("<div key={`${index}:${String(structuredGet(row, props.item.idPath) ?? '')}`} />")).toEqual(
      ["`${index}:${String(structuredGet(row, props.item.idPath) ?? '')}`"]);
  });
});
