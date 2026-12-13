import { describe, expect, it } from 'vitest';
import { parseStructuredListLayout } from '../packages/plugin-sdk/src/structured-list';

const fields = [{ path: 'prompt', label: 'Prompt', kind: 'template' }, { path: 'key', label: 'Variable', kind: 'text' }];
const item = { idPath: 'key', labelPath: 'prompt', noun: 'Question', newItem: {} };
function parse(groups: unknown, samples?: true, fieldGroups?: unknown) {
  return parseStructuredListLayout({
    kind: 'structured-list.v2', draftSamples: samples, item,
    view: { kind: 'form', sections: [{ title: 'Flow', fields: [{ kind: 'list', path: 'questions', label: 'Questions',
      item: { ...item, fields, editorGroups: groups, fieldGroups } }] }] }
  }, []);
}

describe('plugin-declared row editors', () => {
  it('round-trips stable group IDs, field order and the initial disclosure state', () => {
    const groups = [{ id: 'main', title: 'Wording', fieldPaths: ['prompt'] },
      { id: 'key', title: 'Advanced', fieldPaths: ['key'], collapsed: true }];
    const result = parse(undefined, true, groups);
    if (!result.ok) throw Error(result.reason);
    expect(result.layout.sections[0]!.fields[0]!.item?.fieldGroups).toEqual(groups);
    for (const invalid of [
      [groups[0], { ...groups[1], id: 'main' }],
      [{ ...groups[0], id: 'invalid id' }],
      [{ ...groups[0], fieldPaths: ['absent'] }],
      [{ ...groups[0], fieldPaths: ['prompt', 'prompt'] }],
      [{ ...groups[0], collapsed: 0 }]
    ]) expect(parse(undefined, true, invalid).ok).toBe(false);
    expect(parse([{ label: 'Old', fields: ['key'] }], true, groups).ok).toBe(false);
  });

  it('resolves a row role to an existing boolean switch on its own list', () => {
    const layout = (flagPath: string) => ({ kind: 'structured-list.v2', item, view: { kind: 'timeline', stages: [{
      id: 'flow', title: 'Flow', steps: { list: 'rows' }, fields: [
        { path: 'rows', kind: 'list', label: 'Rows', item: { ...item, fields: [...fields, { path: 'member', label: 'Member', kind: 'switch' }] } },
        { path: 'selected', kind: 'select', label: 'Member', optionsFrom: { list: 'rows', value: 'key' }, rowRole: { label: 'Member', flagPath } }
      ]
    }] } });
    const result = parseStructuredListLayout(layout('member'), []);
    expect(result.ok).toBe(true);
    for (const invalid of ['prompt', 'unknown']) expect(parseStructuredListLayout(layout(invalid), []).ok).toBe(false);
  });

  it('preserves ordered groups and the sample opt-in, including ungrouped fields', () => {
    const groups = [{ label: 'Question', fields: ['prompt'] }];
    const result = parse(groups, true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error(result.reason);
    expect(result.layout.draftSamples).toBe(true);
    expect(result.layout.sections[0]!.fields[0]!.item).toMatchObject({ editorGroups: groups, fields });
    const legacy = parse(undefined);
    expect(legacy.ok && legacy.layout.draftSamples).toBeUndefined();
  });

  it('rejects unknown and multiply assigned fields and duplicate section labels', () => {
    for (const groups of [[{ label: 'A', fields: ['missing'] }],
      [{ label: 'A', fields: ['prompt'] }, { label: 'B', fields: ['prompt'] }],
      [{ label: 'A', fields: ['prompt'] }, { label: 'A', fields: ['key'] }]]) {
      expect(parse(groups).ok).toBe(false);
    }
  });
});

describe('structured timeline pages', () => {
  const withPages = (pages: unknown) => parseStructuredListLayout({ kind: 'structured-list.v2', item,
    view: { kind: 'timeline', stages: [{ id: 'conversation', title: 'Conversation', fields: [] },
      { id: 'poll', title: 'Poll', fields: [] }], settings: [{ title: 'General', fields: [] }], pages }
  }, []);
  const pages = [{ id: 'creating', title: 'Creating', presentation: 'timeline', stages: ['conversation'] },
    { id: 'attendance', title: 'Attendance', presentation: 'form', stages: ['poll'] },
    { id: 'general', title: 'General', presentation: 'form', settings: [0] }];
  it('routes each setting and action to exactly one tab and rejects stray references', () => {
    const result = withPages(pages);
    expect(result.ok && result.layout.view.kind === 'timeline' && result.layout.view.pages?.map(page => page.id))
      .toEqual(['creating', 'attendance', 'general']);
    expect(withPages(pages.slice(0, 2)).ok).toBe(false);
    expect(withPages([...pages, pages[0]]).ok).toBe(false);
    expect(withPages([pages[0], { ...pages[1], stages: ['unknown'] }, pages[2]]).ok).toBe(false);
  });
});
