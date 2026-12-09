import { describe, expect, it } from 'vitest';
import { parseStructuredListLayout, structuredGet, structuredPrune, structuredSet, structuredTemplate } from '../packages/plugin-sdk/src/structured-list';
import { keepListDraft, keptListDraft, rebaseItems, splitAdvanced, unsavedEntries } from '../src/platform/operatorConsole/client/src/builders/StructuredListEditor';

const layout = {
  kind: 'structured-list.v1',
  item: { idPath: 'id', labelPath: 'label', noun: 'Event profile', newItem: { id: '', label: 'Event', questions: [] } },
  sections: [
    { title: 'Identity', fields: [
      { path: 'id', label: 'Profile ID', kind: 'text', fixedOnceSaved: true },
      { path: 'label', label: 'Label', kind: 'template' },
      { path: 'permissionSuffix', label: 'Permission suffix', kind: 'text' },
      { path: 'access', label: 'Who may create', kind: 'permission', action: 'events.create.{permissionSuffix}', memberAccessPath: 'allowScopeMemberCreation' }] },
    { title: 'Questions', fields: [
      { path: 'questions', label: 'Questions', kind: 'list', item: { idPath: 'key', labelPath: 'prompt', noun: 'Question', orderable: true, newItem: { key: '', type: 'text' },
        fields: [{ path: 'key', label: 'Key', kind: 'text', fixedOnceSaved: true, rename: 'renameQuestion' },
          { path: 'type', label: 'Type', kind: 'select', options: [{ value: 'text', label: 'Text' }, { value: 'choice', label: 'Choice' }] },
          { path: 'choices', label: 'Choices', kind: 'list', visibleWhen: { path: 'type', values: ['choice'] },
            item: { idPath: 'id', labelPath: 'label', noun: 'Choice', newItem: { id: '', label: '' }, fields: [{ path: 'label', label: 'Label', kind: 'text' }] } }] } },
      { path: 'startsAtDateQuestionKey', label: 'Date question', kind: 'select', optionsFrom: { list: 'questions', value: 'key', label: 'prompt' } }] },
    { title: 'Calendar', fields: [], panel: { endpoint: 'calendarPanel', params: { calendarId: '{calendar.calendarId}' } } }
  ]
};

describe('structured-list.v1 layouts (Core API 0.3.52)', () => {
  it('accepts a layout that only uses the control endpoints', () => {
    const parsed = parseStructuredListLayout(layout, ['layout', 'capabilities', 'renameQuestion', 'calendarPanel']);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.layout.sections[1]!.fields[0]!.item!.fields[2]!.item!.noun).toBe('Choice');
      expect(parsed.layout.sections[0]!.fields[3]).toMatchObject({ kind: 'permission', memberAccessPath: 'allowScopeMemberCreation' });
    }
  });

  it('refuses unknown endpoints, kinds, unsourced selects and too deep nesting', () => {
    expect(parseStructuredListLayout(layout, ['layout'])).toEqual({ ok: false, reason: expect.stringContaining("control's endpoints") });
    const bad = (field: unknown) => parseStructuredListLayout({ ...layout, sections: [{ title: 'x', fields: [field] }] }, ['layout']);
    expect(bad({ path: 'a', label: 'A', kind: 'html' }).ok).toBe(false);
    expect(bad({ path: 'a', label: 'A', kind: 'select' })).toEqual({ ok: false, reason: expect.stringContaining('needs options') });
    expect(bad({ path: 'a..b', label: 'A', kind: 'text' }).ok).toBe(false);
    const nest = (depth: number): unknown => depth === 0 ? { path: 'v', label: 'V', kind: 'text' }
      : { path: 'l', label: 'L', kind: 'list', item: { idPath: 'id', labelPath: 'id', noun: 'N', newItem: {}, fields: [nest(depth - 1)] } };
    expect(bad(nest(2)).ok).toBe(true);
    expect(bad(nest(3))).toEqual({ ok: false, reason: expect.stringContaining('too deeply') });
  });

  it('keeps collapsed sections and advanced fields, and groups only the advanced fields that apply now', () => {
    const parsed = parseStructuredListLayout({ ...layout, sections: [{ title: 'x', collapsed: true, fields: [
      { path: 'label', label: 'Label', kind: 'text' }, { path: 'id', label: 'ID', kind: 'text', advanced: true },
      { path: 'lat', label: 'Latitude', kind: 'number', advanced: true, visibleWhen: { path: 'source', values: ['fixed'] } }] }] }, ['layout']);
    if (!parsed.ok) throw new Error(parsed.reason);
    const section = parsed.layout.sections[0]!;
    expect(section.collapsed).toBe(true);
    const split = splitAdvanced(section.fields, { source: 'question' });
    expect([split.everyday, split.advanced].map((group) => group.map((field) => field.path))).toEqual([['label'], ['id']]);
    expect(splitAdvanced(section.fields, { source: 'fixed' }).advanced).toHaveLength(2);
  });

  it('reads and writes dot paths and fills action templates from the item', () => {
    const item = { poll: { closeOffsetHours: 2 }, permissionSuffix: 'climbing' };
    expect(structuredGet(item, 'poll.closeOffsetHours')).toBe(2);
    expect(structuredSet(item, 'poll.closeOffsetHours', 4)).toEqual({ poll: { closeOffsetHours: 4 }, permissionSuffix: 'climbing' });
    expect(structuredSet({}, 'a.b.c', true)).toEqual({ a: { b: { c: true } } });
    expect(structuredTemplate('events.create.{permissionSuffix}', item)).toBe('events.create.climbing');
    expect(structuredTemplate('events.create.{permissionSuffix}', { permissionSuffix: ' ' })).toBeUndefined();
    expect(structuredTemplate('events.create.{permissionSuffix|id}', { permissionSuffix: '', id: 'climb' })).toBe('events.create.climb');
    expect(structuredTemplate('events.create.{permissionSuffix|id}', {})).toBeUndefined();
  });

  it('leaves out the values of hidden fields when saving, in nested lists too', () => {
    const parsed = parseStructuredListLayout(layout, ['layout', 'capabilities', 'renameQuestion', 'calendarPanel']);
    if (!parsed.ok) throw new Error(parsed.reason);
    const fields = parsed.layout.sections.flatMap((section) => section.fields);
    const item = { id: 'climb', questions: [{ key: 'a', type: 'text', choices: [{ id: 'x', label: 'X' }] }, { key: 'b', type: 'choice', choices: [{ id: 'y', label: 'Y' }] }] };
    expect(structuredPrune(item, fields)).toEqual({ id: 'climb', questions: [{ key: 'a', type: 'text' }, { key: 'b', type: 'choice', choices: [{ id: 'y', label: 'Y' }] }] });
  });
});

// 12-09: the editor saves field edits on its own; new entries wait for Save, and a draft outlives leaving the page.
describe('structured lists save on their own', () => {
  const parsed = parseStructuredListLayout(layout, ['layout', 'capabilities', 'renameQuestion', 'calendarPanel']);
  if (!parsed.ok) throw new Error(parsed.reason);
  const item = { idPath: parsed.layout.item.idPath, fields: parsed.layout.sections.flatMap((section) => section.fields) };
  const saved = [{ id: 'walk', label: 'Walk', group: { descriptionTemplate: 'Old', titleTemplate: 'Walk {date}' },
    questions: [{ key: 'date', type: 'choice', choices: [{ id: 'sat', label: 'Saturday' }] }] }];

  it('counts only new entries, at any depth, as waiting for Save', () => {
    const edited = structuredClone(saved); edited[0]!.group.descriptionTemplate = 'New';
    expect(unsavedEntries(edited, saved, item)).toBe(0);
    expect(unsavedEntries([...saved, { id: 'climb', label: 'Climb', questions: [] }], saved, item)).toBe(1);
    const question = structuredClone(saved); question[0]!.questions.push({ key: 'place', type: 'text', choices: [] });
    expect(unsavedEntries(question, saved, item)).toBe(1);
    const choice = structuredClone(saved); choice[0]!.questions[0]!.choices.push({ id: 'sun', label: 'Sunday' });
    expect(unsavedEntries(choice, saved, item)).toBe(1);
  });

  it('keeps text typed while a save was running, and takes the saved value for the rest', () => {
    const sent = structuredClone(saved); sent[0]!.group.descriptionTemplate = 'New';
    const typing = structuredClone(sent); typing[0]!.label = 'Walks';
    const after = structuredClone(sent); after[0]!.questions[0]!.choices[0]!.label = 'Sábado';
    const next = rebaseItems(typing, sent, after, 'id');
    expect(next[0]!.label).toBe('Walks');
    expect(next[0]!.group).toEqual({ descriptionTemplate: 'New', titleTemplate: 'Walk {date}' });
    expect(next[0]!.questions).toEqual(after[0]!.questions);
    expect(rebaseItems(sent, sent, after, 'id')).toEqual(after);
  });

  it('keeps a draft that has not saved when the editor closes, rebased on what was saved since', () => {
    const key = 'bot:scope:control';
    const draft = structuredClone(saved); draft[0]!.group.descriptionTemplate = 'Draft';
    keepListDraft(key, draft, saved);
    const newer = structuredClone(saved); newer[0]!.group.titleTemplate = 'Hike {date}';
    expect(keptListDraft(key, newer, 'id')[0]!.group).toEqual({ descriptionTemplate: 'Draft', titleTemplate: 'Walk {date}' });
    expect(keptListDraft(key, newer, 'id')[0]!.label).toBe('Walk');
    keepListDraft(key, newer, newer);
    expect(keptListDraft(key, newer, 'id')).toBe(newer);
    expect(keptListDraft('bot:other:control', saved, 'id')).toBe(saved);
  });
});
