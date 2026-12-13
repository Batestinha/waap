import { describe, expect, it } from 'vitest';
import { parseStructuredListLayout, structuredBranchTree, structuredBranches, type StructuredListLayout, type StructuredStage } from '../../../../../../../packages/plugin-sdk/src/structured-list';
import type { Item } from './model';
import { branchInfo, copyRows, moveBranchBlock, moveRowsTogether, orderedRowIds, placeRowsInArm, removeRowsPlan, stepsSequence, wrapRowsInBranch } from './timeline';

// 12-11 (USER): move, copy, put in a path and delete several questions at once.
const question = { idPath: 'key', labelPath: 'prompt', noun: 'Question', orderable: true, newItem: { key: '', prompt: 'New question', type: 'text', askWhen: '' },
  provides: { variable: 'key' }, idFrom: 'prompt',
  fields: [
    { path: 'prompt', label: 'Prompt', kind: 'template' },
    { path: 'askWhen', label: 'Ask only when', kind: 'condition' },
    { path: 'key', label: 'Key', kind: 'text', advanced: true, fixedOnceSaved: true }
  ] };
const parsed = parseStructuredListLayout({
  kind: 'structured-list.v2',
  item: { idPath: 'id', labelPath: 'label', noun: 'Event profile', newItem: { id: '', label: 'Events', questions: [] }, idFrom: 'label' },
  view: { kind: 'timeline', stages: [
    { id: 'asks', title: 'The bot asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list', item: question }],
      steps: { list: 'questions', insertable: true, preview: [{ kind: 'message', text: 'prompt' }], branches: { path: 'branches', rowPath: 'branch' } } }
  ] }
}, ['layout', 'capabilities', 'draftCapabilities']);
if (!parsed.ok) throw new Error(parsed.reason);
const layout = parsed.layout as StructuredListLayout & { view: { kind: 'timeline'; stages: StructuredStage[] } };
const stage = layout.view.stages[0]!;
const q = (key: string, extra: Item = {}): Item => ({ key, prompt: key.toUpperCase(), type: 'text', askWhen: '', ...extra });
const keys = (item: Item) => (item.questions as Item[]).map((row) => row.key);
const flat = (): Item => ({ id: 'p', label: 'P', questions: [q('a'), q('b'), q('c'), q('d')] });
const branched = (): Item => ({ id: 'p', label: 'P', branches: [{ id: 'len', on: 'a', arms: [{ id: 'one', values: ['x'] }, { id: 'many', values: ['y'] }] }],
  questions: [q('a'), q('b', { branch: 'one' }), q('c', { branch: 'one' }), q('d', { branch: 'many' }), q('e')] });
const treeIssues = (item: Item) => {
  const info = branchInfo(stage, item)!;
  return structuredBranchTree(stepsSequence(stage, item).entries, info.rowArm, structuredBranches(item.branches)).issues;
};

describe('several questions at once', () => {
  it('wraps adjacent questions inside their current path without moving them', () => {
    const input = branched();
    const wrapped = wrapRowsInBranch(stage, input, new Set(['b', 'c']))!;
    expect(keys(wrapped.item)).toEqual(keys(input));
    const branches = wrapped.item.branches as Item[];
    expect(branches.find(branch => branch.id === wrapped.branchId)?.in).toBe('one');
    expect(treeIssues(wrapped.item)).toEqual([]);
    expect(wrapRowsInBranch(stage, input, new Set(['a', 'c']))).toBeUndefined();
    expect(wrapRowsInBranch(stage, input, new Set(['c', 'd']))).toBeUndefined();
  });

  it('moves an entire branch together with its nested paths', () => {
    const wrapped = wrapRowsInBranch(stage, branched(), new Set(['b', 'c']))!;
    const moved = moveBranchBlock(stage, wrapped.item, 'len', 1)!;
    expect(keys(moved)).toEqual(['a', 'e', 'b', 'c', 'd']);
    expect(moved.branches).toEqual(wrapped.item.branches);
    expect(treeIssues(moved)).toEqual([]);
    expect(moveBranchBlock(stage, moved, 'len', 1)).toBeUndefined();
  });

  it('keeps an entire branch on its side of a fixed confirmation step', () => {
    const stageWithConfirmation = { ...stage, steps: { ...stage.steps!,
      builtIns: { orderPath: 'order', entries: [{ id: 'summary', stage: 'summary' as const, fixed: true }] }
    } };
    const item = { ...branched(), order: ['*', '*', '*', '*', 'summary', '*'] };
    expect(moveBranchBlock(stageWithConfirmation, item, 'len', 1)).toBeUndefined();
  });

  it('finds compound branch rules before deleting an answer they read', () => {
    const item = branched();
    item.branches = [{ id: 'len', on: '', arms: [
      { id: 'one', values: [], when: 'available(a) && none(a == "skip")' }, { id: 'many', values: [], when: 'a == "many"' }
    ] }];
    const plan = removeRowsPlan(layout, stage, item, 0, 'profiles', new Set(['a']))!;
    expect(plan.blocked).toEqual([{ row: 'A', uses: ['The bot asks · Branch rule'] }]);
  });

  it('moves the chosen questions together, or not at all', () => {
    expect(keys(moveRowsTogether(stage, flat(), new Set(['b', 'c']), -1)!)).toEqual(['b', 'c', 'a', 'd']);
    expect(keys(moveRowsTogether(stage, flat(), new Set(['b', 'c']), 1)!)).toEqual(['a', 'd', 'b', 'c']);
    // Each chosen question moves one place: apart ones stay apart.
    expect(keys(moveRowsTogether(stage, flat(), new Set(['b', 'd']), -1)!)).toEqual(['b', 'a', 'd', 'c']);
    expect(moveRowsTogether(stage, flat(), new Set(['a', 'c']), -1)).toBeUndefined();
    expect(moveRowsTogether(stage, flat(), new Set(), -1)).toBeUndefined();
  });

  it('copies the chosen questions after the last of them, in order, with new keys', () => {
    const copied = copyRows(stage, flat(), new Set(['c', 'a']), ['a-copy'])!;
    expect(keys(copied.item)).toEqual(['a', 'b', 'c', 'a-copy-2', 'c-copy', 'd']);
    expect(copied.ids).toEqual(['a-copy-2', 'c-copy']);
    expect(orderedRowIds(stage, copied.item, new Set(copied.ids))).toEqual(['a-copy-2', 'c-copy']);
  });

  it('copies questions of several paths each into its own path, so no path is split', () => {
    const copied = copyRows(stage, branched(), new Set(['c', 'd']), [])!;
    expect(keys(copied.item)).toEqual(['a', 'b', 'c', 'c-copy', 'd', 'd-copy', 'e']);
    expect((copied.item.questions as Item[]).map((row) => row.branch ?? '')).toEqual(['', 'one', 'one', 'one', 'many', 'many', '']);
    expect(treeIssues(copied.item)).toEqual([]);
    // In one path: right after the last chosen one.
    expect(keys(copyRows(stage, branched(), new Set(['b']), [])!.item)).toEqual(['a', 'b', 'b-copy', 'c', 'd', 'e']);
  });

  it('puts the chosen questions at the end of a path, in their order', () => {
    const placed = placeRowsInArm(stage, branched(), new Set(['e', 'b']), 'many')!;
    expect(keys(placed)).toEqual(['a', 'c', 'd', 'b', 'e']);
    expect((placed.questions as Item[]).map((row) => row.branch ?? '')).toEqual(['', 'one', 'many', 'many', 'many']);
    expect(treeIssues(placed)).toEqual([]);
    const out = placeRowsInArm(stage, branched(), new Set(['b', 'c']), undefined)!;
    expect((out.questions as Item[]).filter((row) => row.branch === 'one')).toEqual([]);
    expect(treeIssues(out)).toEqual([]);
  });

  it('deletes the chosen questions in one change, unless something outside them uses them', () => {
    const item = (): Item => ({ id: 'p', label: 'P', questions: [q('a'), q('b', { askWhen: 'a == "x"' }), q('c', { prompt: 'About {b}' }), q('d')] });
    const alone = removeRowsPlan(layout, stage, item(), 0, 'profiles', new Set(['a']))!;
    expect(alone.blocked.map((entry) => entry.row)).toEqual(['A']);
    expect(alone.blocked[0]!.uses.join(' ')).toContain('Ask only when');
    // Deleting the questions that use it too: nothing outside uses them but question c's text uses b.
    const pair = removeRowsPlan(layout, stage, item(), 0, 'profiles', new Set(['a', 'b']))!;
    expect(pair.blocked.map((entry) => entry.row)).toEqual(['B']);
    const three = removeRowsPlan(layout, stage, item(), 0, 'profiles', new Set(['a', 'b', 'c']))!;
    expect(three.blocked).toEqual([]);
    expect(keys(three.item)).toEqual(['d']);
  });
});
