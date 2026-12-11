import { describe, expect, it } from 'vitest';
import { parseStructuredListLayout } from '../packages/plugin-sdk/src/structured-list';

const fields = [{ path: 'prompt', label: 'Prompt', kind: 'template' }, { path: 'key', label: 'Variable', kind: 'text' }];
const item = { idPath: 'key', labelPath: 'prompt', noun: 'Question', newItem: {} };
function parse(groups: unknown, samples?: true) {
  return parseStructuredListLayout({
    kind: 'structured-list.v2', draftSamples: samples, item,
    view: { kind: 'form', sections: [{ title: 'Flow', fields: [{ kind: 'list', path: 'questions', label: 'Questions',
      item: { ...item, fields, editorGroups: groups } }] }] }
  }, []);
}

describe('plugin-declared row editors', () => {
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
