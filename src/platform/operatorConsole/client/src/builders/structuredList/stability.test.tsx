import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseStructuredListLayout } from '../../../../../../../packages/plugin-sdk/src/structured-list';
import { discardSelection, heldFieldData, StructuredListSaveStrip } from './StructuredListEditor';
import { FieldEditor, StructuredEditorContext, type StructuredEditorContextValue } from './fields';
import { capabilityKey, fieldSites, type Capabilities, type CapabilityVariable, type Item } from './model';

// 12-11 layout stability: while draft capabilities are late, fields keep their last data in place, disabled.

beforeAll(() => vi.stubGlobal('React', React));
afterAll(() => vi.unstubAllGlobals());

const question = { idPath: 'key', labelPath: 'prompt', noun: 'Question', newItem: { key: '', prompt: '' }, provides: { variable: 'key' },
  fields: [{ path: 'prompt', label: 'Prompt', kind: 'template' }, { path: 'askWhen', label: 'Ask only when', kind: 'condition' },
    { path: 'choices', label: 'Choices', kind: 'list', item: { idPath: 'id', labelPath: 'label', noun: 'Choice', newItem: { id: '', label: '' }, provides: { option: 'id' },
      display: 'inline', fields: [{ path: 'label', label: 'Label', kind: 'template' }] } }] };
const parsed = parseStructuredListLayout({ kind: 'structured-list.v2', item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
  view: { kind: 'timeline', stages: [{ id: 'asks', title: 'The bot asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list', item: question }], steps: { list: 'questions' } }] } }, ['layout']);
if (!parsed.ok) throw new Error(parsed.reason);
const layout = parsed.layout;
const profile = (): Item => ({ id: 'p', label: 'P', questions: [
  { key: 'style', prompt: 'Tipo?', askWhen: '', choices: [{ id: 'Hike', label: 'Caminhada' }, { id: 'Climb', label: 'Escalada' }] },
  { key: 'level', prompt: 'Nível?', askWhen: '', choices: [{ id: 'easy', label: 'Fácil' }, { id: 'hard', label: 'Difícil' }] },
  { key: 'place', prompt: 'Onde?', askWhen: 'level == "hard"', choices: [] }] });
const enumVariable = (token: string, label: string, options: Array<[string, string]>): CapabilityVariable =>
  ({ token, label, valueType: 'enum', options: options.map(([value, text]) => ({ value, label: text })) });
const style = enumVariable('style', 'Tipo?', [['Hike', 'Caminhada'], ['Climb', 'Escalada']]);
const level = enumVariable('level', 'Nível?', [['easy', 'Fácil'], ['hard', 'Difícil']]);
const ruleKey = capabilityKey(['list', 0, 'questions', 2, 'askWhen']);
const labelKey = capabilityKey(['list', 0, 'questions', 0, 'choices', 1, 'label', '$text']);
const answer = (variables: CapabilityVariable[]): Capabilities => new Map([
  [ruleKey, { path: [], variables }],
  [labelKey, { path: [], variables, dialect: 'conditional-values-v2', maxLength: 100, surface: 'poll-option' }]]);

const context = (capabilities: Capabilities, heldFields?: Capabilities): StructuredEditorContextValue => ({
  builder: {} as never, endpoints: {}, capabilities, issues: new Map(), removeRow: () => undefined, describeCondition: () => undefined,
  ...(heldFields ? { heldFields } : {}) });
const rule = (value: Item, ctx: StructuredEditorContextValue) => renderToStaticMarkup(<StructuredEditorContext.Provider value={ctx}>
  <FieldEditor field={question.fields[1] as never} value={(value.questions as Item[])[2]!} root={value} saved onChange={() => undefined}
    textPath={['list', 0, 'questions', 2]} parentIds={['p', 'place']} onBeforeApply={() => Promise.resolve(true)} />
</StructuredEditorContext.Provider>);
const choiceLabel = (value: Item, ctx: StructuredEditorContextValue) => renderToStaticMarkup(<StructuredEditorContext.Provider value={ctx}>
  <FieldEditor field={question.fields[2]!.item!.fields[0] as never} value={((value.questions as Item[])[0]!.choices as Item[])[1]!} root={value} saved
    onChange={() => undefined} textPath={['list', 0, 'questions', 0, 'choices', 1]} parentIds={['p', 'style', 'Climb']} onBeforeApply={() => Promise.resolve(true)} />
</StructuredEditorContext.Provider>);
/** The element skeleton: tags and their nesting, without attributes or text (what the browser lays out). */
const skeleton = (html: string) => html.replace(/<([a-z0-9-]+)\b[^>]*>/gu, '<$1>').replace(/>[^<]+</gu, '><');
const disabledControls = (html: string) => (html.match(/data-ui="select"[^>]*data-disabled/gu) ?? []).length;

describe('late field data (draftCapabilities)', () => {
  const item = profile();
  const sites = fieldSites(layout, item, 0, 'list');
  const before = answer([style, level]);

  it('holds the last data of the same fields while the answer is late', () => {
    const held = heldFieldData(layout, { item, map: before }, sites, 0, 'list', new Map());
    expect([...held.keys()].sort()).toEqual([labelKey, ruleKey].sort());
    // The current answer wins wherever it has the field.
    expect(heldFieldData(layout, { item, map: before }, sites, 0, 'list', new Map([[ruleKey, { path: [], variables: [] }]])).has(ruleKey)).toBe(false);
    // A row moved to the rule's place is another field: its data is not held for it.
    const moved = structuredClone(item);
    (moved.questions as Item[]).reverse();
    expect(heldFieldData(layout, { item, map: before }, fieldSites(layout, moved, 0, 'list'), 0, 'list', new Map()).has(ruleKey)).toBe(false);
    // A choice inserted before the label's row moves that row: its label is not held either.
    const inserted = structuredClone(item);
    ((inserted.questions as Item[])[0]!.choices as Item[]).splice(1, 0, { id: 'Run', label: 'Corrida' });
    expect(heldFieldData(layout, { item, map: before }, fieldSites(layout, inserted, 0, 'list'), 0, 'list', new Map()).has(labelKey)).toBe(false);
  });

  it('keeps the rule editor mounted with the same elements, disabled, then enables it with the new variables', () => {
    const fresh = rule(item, context(before));
    // The sample changed: the answer for it is 800 ms late. Without held data this was a loading line or raw text.
    const waiting = rule(item, context(new Map(), heldFieldData(layout, { item, map: before }, sites, 0, 'list', new Map())));
    expect(skeleton(waiting)).toBe(skeleton(fresh));
    expect(waiting).not.toContain('<textarea');
    expect(waiting).not.toContain('Loading rule fields');
    expect(waiting).toContain('aria-busy="true"');
    // Every rule control is disabled: no field, operator or value can be chosen from held variables.
    expect(disabledControls(fresh)).toBe(0);
    expect(disabledControls(waiting)).toBe(3);
    // The new answer offers another level: the editor is enabled again and offers it.
    const after = answer([style, enumVariable('level', 'Nível?', [['easy', 'Fácil'], ['hard', 'Difícil'], ['expert', 'Muito difícil']])]);
    const arrived = rule(item, context(after));
    expect(disabledControls(arrived)).toBe(0);
    expect(arrived).not.toContain('aria-busy');
    expect(skeleton(arrived)).toBe(skeleton(fresh));
  });

  it("keeps a choice's Label editor whole, disabled, instead of shrinking it", () => {
    const fresh = choiceLabel(item, context(before));
    const bare = choiceLabel(item, context(new Map()));
    const waiting = choiceLabel(item, context(new Map(), heldFieldData(layout, { item, map: before }, sites, 0, 'list', new Map())));
    // Without data the editor loses its parts (what moved the page by ~117 px).
    expect(skeleton(bare)).not.toBe(skeleton(fresh));
    expect(skeleton(waiting)).toBe(skeleton(fresh));
    expect(waiting).toMatch(/contentEditable="false"/u);
    expect(fresh).toMatch(/contentEditable="true"/u);
    // Its variables can't be inserted while held.
    // The token button, disabled, still shows its label (one tag, whatever the order of its attributes).
    expect(waiting).toMatch(/<button(?=[^>]*\sdisabled="")(?=[^>]*guided-token-button)[^>]*>(<span>)?Nível\?/u);
    expect(fresh).not.toMatch(/<button(?=[^>]*\sdisabled="")(?=[^>]*guided-token-button)[^>]*>/u);
  });
});

describe('Discard changes after Duplicate or Add (12-11)', () => {
  const saved: Item[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  it('returns to the item the new one was made from', () => {
    const origins = new Map([['b-copy', 'b'], ['b-copy-copy', 'b-copy']]);
    expect(discardSelection(saved, 'id', 'b-copy', origins, 3)).toBe(1);
    expect(discardSelection(saved, 'id', 'b-copy-copy', origins, 4)).toBe(1);
    // A saved item stays selected where it now is.
    expect(discardSelection(saved, 'id', 'c', origins, 2)).toBe(2);
    // Nothing known: the nearest item, never past the end (that drew the empty state).
    expect(discardSelection(saved, 'id', 'other', new Map([['other', 'other']]), 7)).toBe(2);
    expect(discardSelection([], 'id', 'x', origins, 1)).toBe(0);
  });
});

describe('the save strip after an autosave (12-11)', () => {
  it('keeps the same elements in every state, so the page below does not move when a save lands', () => {
    const draw = (state: { dirty: boolean; saving: boolean }) => renderToStaticMarkup(<StructuredListSaveStrip {...state} failed={false} blocked={false}
      onSave={() => undefined} onDiscard={() => undefined} />);
    const typed = draw({ dirty: true, saving: false });
    const saving = draw({ dirty: true, saving: true });
    const saved = draw({ dirty: false, saving: false });
    expect(saved).toContain('All changes saved');
    expect(skeleton(saving)).toBe(skeleton(typed));
    expect(skeleton(saved)).toBe(skeleton(typed));
  });
});
