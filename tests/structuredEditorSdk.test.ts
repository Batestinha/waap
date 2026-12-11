import { describe, expect, it } from 'vitest';
import {
  parseTemplatePredicate, serializeTemplatePredicate, simplifyTemplatePredicateForMissingToken, simplifyTemplatePredicateForRemovedValue,
  simplifyTemplatePredicateSource, simplifyValueTemplateForRemoval, templatePredicateUsesValue, validateTemplatePredicateIssues, validateValueTemplate,
  valueTemplateUsesRemoval, type TemplateConditionVariable
} from '../packages/plugin-sdk/src/templates';
import { localizedTextIssuePath, localizedTextIssueTarget } from '../packages/plugin-sdk/src/configured-text';
import {
  parseStructuredListLayout, structuredLayoutFields, structuredPrune, structuredSequence, structuredSequenceEntries, structuredSequenceInsertRow,
  structuredSequenceMove, structuredSequenceRemoveRow, structuredSequenceRowSlots, structuredSlug, type StructuredStepBuiltIns,
  structuredBranches, structuredBranchArmCondition, structuredBranchStep, structuredBranchArmSlot, structuredRowBranchCondition, structuredBranchTree, type StructuredBranch
} from '../packages/plugin-sdk/src/structured-list';
import { evaluateTemplatePredicate } from '../packages/plugin-sdk/src/template-predicates';

// 12-09: T&M removed the choice "Viagem" (id Travel) while its poll and group titles still said {{#if style == "Travel"}}.
const style: TemplateConditionVariable = { token: 'style', label: 'What type of event?', valueType: 'enum',
  options: [{ value: 'Boulder', label: 'Boulder' }, { value: 'Sport', label: 'Ropes' }, { value: 'Hike', label: 'Hike' }] };
const fields: TemplateConditionVariable[] = [style, { token: 'place', label: 'Where?', optional: true }, { token: 'isMultiDay', label: 'Multi-day', valueType: 'boolean' }];
const pollTitle = '{style} {{#if style == "Travel"}}a{{else}}em{{/if}} \'{place}\': {{#if isMultiDay == true}}de {weekday}{{else}}{weekday}{{/if}}';

describe('condition issues say what is wrong (12-09)', () => {
  it('names the removed choice, the question and the choices left', () => {
    expect(validateTemplatePredicateIssues(parseTemplatePredicate('style == "Travel"'), fields)).toEqual([{
      code: 'unknown-choice', token: 'style', value: 'Travel',
      message: '"Travel" is not a choice of "What type of event?" any more (choices: Boulder, Ropes, Hike).'
    }]);
    expect(validateTemplatePredicateIssues(parseTemplatePredicate('style in ["Hike", "Travel"]'), fields).map((issue) => issue.value)).toEqual(['Travel']);
    expect(validateTemplatePredicateIssues(parseTemplatePredicate('nope == "x"'), fields)).toEqual([{ code: 'unknown-field', token: 'nope', message: 'Unknown condition field {nope}.' }]);
  });

  it('passes the code, field and value through template validation', () => {
    const issues = validateValueTemplate(pollTitle, { variables: [...fields, { token: 'weekday', label: 'Weekday' }], activation: 'always' });
    expect(issues).toEqual([expect.objectContaining({ code: 'unknown-choice', token: 'style', value: 'Travel' })]);
  });
});

describe('removing a choice or a field from conditions', () => {
  const fold = (source: string, value: string) => {
    const result = simplifyTemplatePredicateForRemovedValue(parseTemplatePredicate(source), 'style', value);
    return typeof result === 'boolean' ? result : serializeTemplatePredicate(result);
  };

  it('keeps every comparison true exactly where it was for the answers still possible', () => {
    expect(fold('style == "Travel"', 'Travel')).toBe(false);
    expect(fold('style == "Hike"', 'Travel')).toBe('style == "Hike"');
    expect(fold('style != "Travel"', 'Travel')).toBe('available(style)');
    expect(fold('style in ["Hike", "Travel"]', 'Travel')).toBe('style in ["Hike"]');
    expect(fold('style in ["Travel"]', 'Travel')).toBe(false);
    expect(fold('style notIn ["Travel"]', 'Travel')).toBe('available(style)');
    expect(fold('style == "Travel" || isMultiDay == true', 'Travel')).toBe('isMultiDay == true');
    expect(fold('style == "Travel" && isMultiDay == true', 'Travel')).toBe(false);
    expect(fold('(style != "Travel" || place == "x") && isMultiDay == true', 'Travel')).toBe('((available(style) || place == "x") && isMultiDay == true)');
  });

  it('tells whether a condition reads a value, or a field at all', () => {
    const predicate = parseTemplatePredicate('style in ["Hike", "Travel"] || available(place)');
    expect(templatePredicateUsesValue(predicate, 'style', 'Travel')).toBe(true);
    expect(templatePredicateUsesValue(predicate, 'style', 'Boulder')).toBe(false);
    expect(templatePredicateUsesValue(predicate, 'place')).toBe(true);
    expect(templatePredicateUsesValue(predicate, 'place', 'x')).toBe(false);
    expect(templatePredicateUsesValue(predicate, 'date')).toBe(false);
  });

  it('reads a removed field as never available', () => {
    const missing = (source: string) => {
      const result = simplifyTemplatePredicateForMissingToken(parseTemplatePredicate(source), 'place');
      return typeof result === 'boolean' ? result : serializeTemplatePredicate(result);
    };
    expect(missing('available(place)')).toBe(false);
    expect(missing('unavailable(place)')).toBe(true);
    expect(missing('place != "x"')).toBe(false);
    expect(missing('place == "x" || style == "Hike"')).toBe('style == "Hike"');
  });

  it('rewrites a template so it reads the same for every answer still possible', () => {
    expect(valueTemplateUsesRemoval(pollTitle, { token: 'style', value: 'Travel' })).toBe(true);
    expect(valueTemplateUsesRemoval(pollTitle, { token: 'style', value: 'Hike' })).toBe(false);
    expect(simplifyValueTemplateForRemoval(pollTitle, { token: 'style', value: 'Travel' })).toEqual({
      changed: true, source: '{style} em \'{place}\': {{#if isMultiDay == true}}de {weekday}{{else}}{weekday}{{/if}}'
    });
    expect(simplifyValueTemplateForRemoval('{{#if style != "Travel"}}Go{{/if}}!', { token: 'style', value: 'Travel' }).source)
      .toBe('{{#if available(style)}}Go{{/if}}!');
    expect(simplifyValueTemplateForRemoval('{{#if style == "Travel"}}Trip{{/if}}', { token: 'style', value: 'Travel' }).source).toBe('');
  });

  it('removes a field from texts and leaves text that does not use it byte for byte', () => {
    expect(simplifyValueTemplateForRemoval('At {place}{{#if available(place)}}!{{else}}?{{/if}}', { token: 'place' }).source).toBe('At ?');
    const untouched = '{{#if (isMultiDay == true)}}x{{/if}}';
    expect(simplifyValueTemplateForRemoval(untouched, { token: 'style', value: 'Travel' })).toEqual({ source: untouched, changed: false });
    expect(simplifyValueTemplateForRemoval('broken {', { token: 'style' })).toEqual({ source: 'broken {', changed: false });
  });

  it('simplifies a stand-alone condition and reports when it no longer depends on anything', () => {
    expect(simplifyTemplatePredicateSource('style == "Travel" || style == "Hike"', { token: 'style', value: 'Travel' }))
      .toEqual({ source: 'style == "Hike"', changed: true });
    expect(simplifyTemplatePredicateSource('style != "Travel"', { token: 'style', value: 'Travel' })).toEqual({ source: 'available(style)', changed: true });
    expect(simplifyTemplatePredicateSource('unavailable(place)', { token: 'place' })).toEqual({ source: '', changed: true, constant: true });
    expect(simplifyTemplatePredicateSource('style == "Travel"', { token: 'style', value: 'Travel' })).toEqual({ source: 'style == "Travel"', changed: false, constant: false });
    expect(simplifyTemplatePredicateSource('', { token: 'style', value: 'Travel' })).toEqual({ source: '', changed: false });
  });
});

describe('issues about one language of a saved text', () => {
  it('end with $text and the language', () => {
    const issuePath = localizedTextIssuePath(['eventProfiles', 0, 'poll', 'titleTemplate'], 'en');
    expect(issuePath).toEqual(['eventProfiles', 0, 'poll', 'titleTemplate', '$text', 'en']);
    expect(localizedTextIssueTarget(issuePath)).toEqual({ fieldPath: ['eventProfiles', 0, 'poll', 'titleTemplate'], locale: 'en' });
    expect(localizedTextIssueTarget(['eventProfiles', 0, 'poll', 'titleTemplate'])).toBeUndefined();
    expect(localizedTextIssueTarget(['x', '$text', 'Not a locale'])).toBeUndefined();
  });
});

const question = { idPath: 'key', labelPath: 'prompt', noun: 'Question', orderable: true, newItem: { key: '', prompt: 'New question', type: 'text' },
  provides: { variable: 'key' }, idFrom: 'prompt',
  summary: [{ path: 'type', labels: { choice: 'Choice', date: 'Date' } }, { path: 'required', label: 'Optional', when: [false] }, { path: 'askWhen' }],
  fields: [
    { path: 'prompt', label: 'Prompt', kind: 'template' },
    { path: 'type', label: 'Answer type', kind: 'select', options: [{ value: 'text', label: 'Text' }, { value: 'choice', label: 'Choice' }] },
    { path: 'askWhen', label: 'Ask only when', kind: 'condition' },
    { path: 'choices', label: 'Choices', kind: 'list', visibleWhen: { path: 'type', values: ['choice'] },
      item: { idPath: 'id', labelPath: 'label', noun: 'Choice', newItem: { id: '', label: '' }, provides: { option: 'id' }, idFrom: 'label', display: 'inline',
        fields: [{ path: 'label', label: 'Label', kind: 'text' }] } }
  ] };
const timeline = {
  kind: 'structured-list.v2',
  item: { idPath: 'id', labelPath: 'label', noun: 'Event profile', newItem: { id: '', label: 'Event', questions: [] }, idFrom: 'label' },
  view: { kind: 'timeline', stages: [
    { id: 'asks', title: 'The bot asks', icon: 'question', fields: [
      { path: 'questions', label: 'Questions', kind: 'list', item: question },
      { path: 'startsAtDateQuestionKey', label: 'Date question', kind: 'select', optionsFrom: { list: 'questions', value: 'key', label: 'prompt', where: { path: 'type', values: ['date'] } },
        rowRole: { label: "Gives the event's date" } }],
    steps: { list: 'questions', insertable: true, preview: [{ kind: 'message', text: 'prompt', from: 'bot' }, { kind: 'reply' }] } },
    { id: 'poll', title: 'Attendance poll', icon: 'poll', fields: [{ path: 'poll.titleTemplate', label: 'Poll title', kind: 'template' }],
      preview: [{ kind: 'poll', question: 'poll.titleTemplate', options: { list: 'poll.options', label: 'label' }, multiple: 'poll.allowMultipleAnswers' }] },
    { id: 'card', title: 'Event card', icon: 'card', enabledPath: 'eventCard.enabled', fields: [
      { path: 'eventCard.extrasTemplate', label: 'Reply below the card', kind: 'template', keepWhenHidden: true, visibleWhen: { path: 'eventCard.enabled', values: [true] } }],
    preview: [{ kind: 'card', title: 'group.titleTemplate', reply: 'eventCard.extrasTemplate' }, { kind: 'note', text: 'Shown in the announcement group.' }] }
  ] }
};

describe('structured-list.v2 layouts (Core API 0.3.75)', () => {
  it('parses a timeline with steps, previews, roles and row metadata', () => {
    const parsed = parseStructuredListLayout(timeline, ['layout']);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.layout.kind).toBe('structured-list.v2');
    expect(parsed.layout.sections).toEqual([]);
    if (parsed.layout.view.kind !== 'timeline') throw new Error('timeline expected');
    const [asks, poll, card] = parsed.layout.view.stages;
    expect(asks!.steps).toEqual({ list: 'questions', insertable: true, preview: [{ kind: 'message', text: 'prompt', from: 'bot' }, { kind: 'reply' }] });
    expect(asks!.fields[0]!.item).toMatchObject({ provides: { variable: 'key' }, idFrom: 'prompt', summary: expect.arrayContaining([{ path: 'askWhen' }]) });
    expect(asks!.fields[0]!.item!.fields[3]!.item).toMatchObject({ provides: { option: 'id' }, display: 'inline' });
    expect(asks!.fields[1]).toMatchObject({ rowRole: { label: "Gives the event's date" }, optionsFrom: { where: { path: 'type', values: ['date'] } } });
    expect(poll!.preview![0]).toMatchObject({ kind: 'poll', multiple: 'poll.allowMultipleAnswers' });
    expect(card).toMatchObject({ enabledPath: 'eventCard.enabled', icon: 'card' });
    expect(structuredLayoutFields(parsed.layout).map((field) => field.path)).toEqual(['questions', 'startsAtDateQuestionKey', 'poll.titleTemplate', 'eventCard.extrasTemplate']);
  });

  it('refuses what a timeline cannot draw', () => {
    const stages = (patch: (copy: typeof timeline.view.stages) => unknown) => {
      const copy = structuredClone(timeline.view.stages);
      patch(copy);
      return parseStructuredListLayout({ ...timeline, view: { kind: 'timeline', stages: copy } }, ['layout']);
    };
    expect(stages((copy) => { copy[0]!.steps!.list = 'poll'; })).toEqual({ ok: false, reason: expect.stringContaining('list field of the stage') });
    expect(stages((copy) => { copy[1]!.id = 'asks'; })).toEqual({ ok: false, reason: expect.stringContaining('used twice') });
    expect(stages((copy) => { (copy[1] as Record<string, unknown>).icon = 'rocket'; }).ok).toBe(false);
    expect(stages((copy) => { (copy[1]!.preview as unknown[]).push({ kind: 'html', text: 'x' }); }).ok).toBe(false);
    expect(stages((copy) => { (copy[0]!.fields[1] as Record<string, unknown>).kind = 'text'; })).toEqual({ ok: false, reason: expect.stringContaining('rowRole needs a select') });
    expect(stages((copy) => { ((copy[0]!.fields[0] as { item: { provides: Record<string, unknown> } }).item.provides).option = 'x'; })).toEqual({ ok: false, reason: expect.stringContaining('exactly one') });
  });

  it('a layout with stages reads as one untitled timeline and no settings (Core API 0.3.76)', () => {
    const parsed = parseStructuredListLayout(timeline, ['layout']);
    if (!parsed.ok || parsed.layout.view.kind !== 'timeline') throw new Error('timeline expected');
    expect(parsed.layout.view.settings).toEqual([]);
    expect(parsed.layout.view.timelines).toEqual([{ id: 'timeline', title: '', stages: parsed.layout.view.stages }]);
  });

  it('separates settings from timelines, and the conversation from what happens later (Core API 0.3.76)', () => {
    const [asks, poll, card] = structuredClone(timeline.view.stages);
    const split = { ...timeline, view: { kind: 'timeline',
      settings: [{ title: 'Profile', fields: [{ path: 'label', label: 'Profile name', kind: 'text' }] }],
      timelines: [
        { id: 'conversation', title: 'The conversation', help: 'In a private chat with the member.', stages: [
          asks, { id: 'confirm', title: 'Summary to confirm', help: 'The bot shows the answers.' }] },
        { id: 'lifecycle', title: 'After the event is created', stages: [
          { ...poll, when: 'When the event is created' },
          { ...card, when: 'When the poll closes, {poll.closeOffsetHoursBeforeStart} h before the start', visibleWhen: { path: 'eventCard.enabled', values: [true] } }] }
      ] } };
    const parsed = parseStructuredListLayout(split, ['layout']);
    if (!parsed.ok) throw new Error(parsed.reason);
    if (parsed.layout.view.kind !== 'timeline') throw new Error('timeline expected');
    const view = parsed.layout.view;
    expect(view.timelines!.map((entry) => [entry.id, entry.title, entry.stages.map((stage) => stage.id)])).toEqual([
      ['conversation', 'The conversation', ['asks', 'confirm']], ['lifecycle', 'After the event is created', ['poll', 'card']]]);
    expect(view.stages.map((stage) => stage.id)).toEqual(['asks', 'confirm', 'poll', 'card']);
    expect(view.stages[1]).toEqual({ id: 'confirm', title: 'Summary to confirm', help: 'The bot shows the answers.', fields: [] });
    expect(view.stages[3]).toMatchObject({ when: 'When the poll closes, {poll.closeOffsetHoursBeforeStart} h before the start',
      visibleWhen: { path: 'eventCard.enabled', values: [true] } });
    // Settings fields are the item's fields too: saving keeps them, and issues find them.
    expect(structuredLayoutFields(parsed.layout).map((field) => field.path)).toEqual(['label', 'questions', 'startsAtDateQuestionKey', 'poll.titleTemplate', 'eventCard.extrasTemplate']);

    const refused = (view: Record<string, unknown>) => parseStructuredListLayout({ ...split, view: { ...split.view, ...view } }, ['layout']);
    expect(refused({ stages: [asks] })).toEqual({ ok: false, reason: expect.stringContaining('stages or timelines, not both') });
    expect(refused({ timelines: [{ id: 'conversation', title: 'A', stages: [asks] }, { id: 'asks', title: 'B', stages: [] }] }))
      .toEqual({ ok: false, reason: expect.stringContaining('used twice') });
    expect(refused({ timelines: Array.from({ length: 5 }, (_, index) => ({ id: `t${index}`, title: 'T', stages: [] })) }).ok).toBe(false);
    expect(refused({ timelines: [{ id: 'big', title: 'Big', stages: Array.from({ length: 21 }, (_, index) => ({ id: `s${index}`, title: 'S' })) }] }).ok).toBe(false);
    expect(refused({ timelines: [{ id: 'a', title: 'A', stages: [{ id: 's', title: 'S', when: '' }] }] }).ok).toBe(false);
    expect(refused({ settings: [{ title: 'x', fields: [{ path: 'a', label: 'A', kind: 'rocket' }] }] }).ok).toBe(false);
  });

  it('takes a plugin rule on a row role, and up to 40 stages over its timelines (Core API 0.3.76)', () => {
    const roles = (condition: unknown) => {
      const copy = structuredClone(timeline.view.stages);
      (copy[0]!.fields[1] as Record<string, unknown>).rowRole = { label: 'Gives the start time', condition };
      return parseStructuredListLayout({ ...timeline, view: { kind: 'timeline', stages: copy } }, ['layout']);
    };
    const parsed = roles('spanKind == "day_trip"');
    if (!parsed.ok) throw new Error(parsed.reason);
    if (parsed.layout.view.kind !== 'timeline') throw new Error('a timeline view');
    expect(parsed.layout.view.stages[0]!.fields[1]!.rowRole).toEqual({ label: 'Gives the start time', condition: 'spanKind == "day_trip"' });
    expect(roles('spanKind ==')).toEqual({ ok: false, reason: expect.stringContaining('rowRole.condition') });
    expect(roles('').ok).toBe(false);
    const many = (count: number, per: number) => parseStructuredListLayout({ ...timeline, view: { kind: 'timeline', timelines: Array.from({ length: count }, (_, t) => ({
      id: `t${t}`, title: 'T', stages: Array.from({ length: per }, (_, s) => ({ id: `s${t}-${s}`, title: 'S' })) })) } }, ['layout']);
    expect(many(2, 20).ok).toBe(true);
    expect(many(3, 14)).toEqual({ ok: false, reason: expect.stringContaining('more than 40 stages') });
  });

  it('keeps v1 meaning exactly: v2 words in a v1 layout are refused, and a v1 layout is a form', () => {
    const v1 = { kind: 'structured-list.v1', item: { idPath: 'id', labelPath: 'label', noun: 'Calendar', newItem: {} },
      sections: [{ title: 'Calendar', fields: [{ path: 'label', label: 'Name', kind: 'text' }] }] };
    const parsed = parseStructuredListLayout(v1, ['layout']);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.layout.view).toEqual({ kind: 'form', sections: parsed.layout.sections });
    expect(parseStructuredListLayout({ ...v1, sections: [{ title: 'x', fields: [{ path: 'a', label: 'A', kind: 'condition' }] }] }, ['layout']).ok).toBe(false);
    expect(parseStructuredListLayout({ ...v1, item: { ...v1.item, idFrom: 'label' } }, ['layout'])).toEqual({ ok: false, reason: expect.stringContaining('needs a structured-list.v2 layout') });
    expect(parseStructuredListLayout({ ...v1, sections: [{ title: 'x', fields: [{ path: 'a', label: 'A', kind: 'text', keepWhenHidden: true }] }] }, ['layout']).ok).toBe(false);
  });

  it('keeps hidden wording when the field asks for it', () => {
    const parsed = parseStructuredListLayout(timeline, ['layout']);
    if (!parsed.ok) throw new Error(parsed.reason);
    const item = { eventCard: { enabled: false, extrasTemplate: 'Join!' } };
    expect(structuredPrune(item, structuredLayoutFields(parsed.layout))).toEqual(item);
  });

  it('makes ids from labels: plain letters, lower case, unique', () => {
    expect(structuredSlug('Caminhada', [])).toBe('caminhada');
    expect(structuredSlug('Viagem à Serra!', ['viagem-a-serra'])).toBe('viagem-a-serra-2');
    expect(structuredSlug('2 dias', [])).toBe('item-2-dias');
    expect(structuredSlug('???', [], 'choice')).toBe('choice');
  });
});

describe('built-in steps and operators\' variables (Core API 0.3.80)', () => {
  const variable = { idPath: 'name', labelPath: 'name', noun: 'Variable', newItem: { name: '', kind: 'text', template: '' }, provides: { variable: 'name' },
    fields: [{ path: 'name', label: 'Name', kind: 'text', fixedOnceSaved: true }, { path: 'template', label: 'Value', kind: 'template' },
      { path: 'source', label: 'From the answer to', kind: 'variable', variableTypes: ['enum', 'boolean'] },
      { path: 'values', label: 'Value for each answer', kind: 'option-values', variablePath: 'source' }] };
  const layout = (patch: { item?: Record<string, unknown>; settings?: unknown[]; stages?: unknown[] } = {}) => ({ kind: 'structured-list.v2',
    item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {}, variables: { list: 'variables', name: 'name', template: 'template' }, ...patch.item },
    view: { kind: 'timeline', settings: patch.settings ?? [{ title: 'Variables', fields: [{ path: 'variables', label: 'Variables', kind: 'list', item: variable }] }],
      timelines: [{ id: 'conversation', title: 'Creating an event', stages: patch.stages ?? [
        { id: 'type', title: 'What type of event?', provides: ['profileLabel', 'profileId'],
          fields: [{ path: 'eventTypeQuestion.prompt', label: 'Question', kind: 'template', shared: true }], preview: [{ kind: 'message', text: 'eventTypeQuestion.prompt' }] },
        { id: 'length', title: 'Day trip or several days', provides: ['spanKind', 'isMultiDay'],
          fields: [{ path: 'span.mode', label: 'Ask', kind: 'select', options: [{ value: 'ask', label: 'Ask' }, { value: 'day_trip', label: 'Always a day trip' }] }] },
        { id: 'summary', title: 'Summary', provides: ['spanKind'] }] }] } });

  it('reads shared fields, variable pickers, a text for each answer, what a stage gives and the variables list', () => {
    const parsed = parseStructuredListLayout(layout(), ['layout']);
    if (!parsed.ok) throw new Error(parsed.reason);
    const fields = structuredLayoutFields(parsed.layout);
    expect(fields.find((field) => field.path === 'eventTypeQuestion.prompt')).toMatchObject({ shared: true, kind: 'template' });
    const row = fields.find((field) => field.path === 'variables')!.item!.fields;
    expect(row.find((field) => field.kind === 'variable')).toMatchObject({ variableTypes: ['enum', 'boolean'] });
    expect(row.find((field) => field.kind === 'option-values')).toMatchObject({ variablePath: 'source' });
    expect(parsed.layout.item.variables).toEqual({ list: 'variables', name: 'name', template: 'template' });
    if (parsed.layout.view.kind !== 'timeline') throw new Error('a timeline view');
    expect(parsed.layout.view.stages.map((stage) => stage.provides)).toEqual([['profileLabel', 'profileId'], ['spanKind', 'isMultiDay'], ['spanKind']]);
  });

  it('refuses what it cannot draw or save', () => {
    const refused = (value: unknown, words: string) => expect(parseStructuredListLayout(value, ['layout'])).toEqual({ ok: false, reason: expect.stringContaining(words) });
    // A shared value in a list's rows would be one value for every row.
    refused(layout({ settings: [{ title: 'Variables', fields: [{ path: 'variables', label: 'Variables', kind: 'list',
      item: { ...variable, fields: [...variable.fields, { path: 'x.y', label: 'X', kind: 'text', shared: true }] } }] }] }), 'only for a field of a section or stage');
    refused(layout({ stages: [{ id: 's', title: 'S', fields: [{ path: 'a.b', label: 'A', kind: 'list', shared: true, item: variable }] }] }), 'shared is not for a list field');
    refused(layout({ stages: [{ id: 's', title: 'S', fields: [{ path: 'a.b', label: 'A', kind: 'text', shared: true, visibleWhen: { path: 'x', values: [1] } }] }] }), 'cannot be combined');
    refused(layout({ stages: [{ id: 's', title: 'S', fields: [{ path: 'a', label: 'A', kind: 'text', variableTypes: ['enum'] }] }] }), 'only for a variable field');
    refused(layout({ stages: [{ id: 's', title: 'S', fields: [{ path: 'a', label: 'A', kind: 'variable', variableTypes: ['date'] }] }] }), 'is not a variable type');
    refused(layout({ stages: [{ id: 's', title: 'S', fields: [{ path: 'a', label: 'A', kind: 'option-values' }] }] }), 'variablePath must be a dot path');
    refused(layout({ stages: [{ id: 's', title: 'S', provides: ['two words'] }] }), 'must be a variable name');
    // The variables list must be one of the item's lists, whose rows provide that variable.
    refused(layout({ item: { variables: { list: 'nothing', name: 'name' } } }), 'must name a list field whose rows provide the variable');
    refused(layout({ item: { variables: { list: 'variables', name: 'template' } } }), 'must name a list field whose rows provide the variable');
    // v1 means what it did.
    const v1 = { kind: 'structured-list.v1', item: { idPath: 'id', labelPath: 'label', noun: 'Calendar', newItem: {} },
      sections: [{ title: 'Calendar', fields: [{ path: 'label', label: 'Name', kind: 'text', shared: true }] }] };
    refused(v1, 'needs a structured-list.v2 layout');
    refused({ ...v1, sections: [{ title: 'x', fields: [{ path: 'a', label: 'A', kind: 'variable' }] }] }, 'is not a known field');
  });
});

describe('built-in steps among the rows (Core API 0.3.82)', () => {
  const question = { idPath: 'key', labelPath: 'prompt', noun: 'Question', newItem: { key: '', prompt: '' }, orderable: true,
    fields: [{ path: 'prompt', label: 'Prompt', kind: 'template' }] };
  const builtIns = { orderPath: 'conversationOrder', entries: [
    { id: 'length', stage: 'length', condition: 'spanKind != "fixed"' }, { id: 'end', stage: 'end' },
    { id: 'summary', stage: 'summary', fixed: true }, { id: 'publication', stage: 'publication', passesFixed: true }] };
  const layout = (steps: Record<string, unknown> = { list: 'questions', insertable: true, builtIns }, extra: unknown[] = []) => ({ kind: 'structured-list.v2',
    item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
    view: { kind: 'timeline', timelines: [{ id: 'conversation', title: 'Creating an event', stages: [
      { id: 'asks', title: 'The bot asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list', item: question }], steps },
      { id: 'length', title: 'Day trip or several days', fields: [{ path: 'span.mode', label: 'Ask', kind: 'text' }], provides: ['spanKind'] },
      { id: 'end', title: 'Last day', fields: [{ path: 'end.datePrompt', label: 'Question', kind: 'template' }] },
      { id: 'summary', title: 'Summary', fields: [{ path: 'confirm.template', label: 'Summary', kind: 'template' }] },
      { id: 'publication', title: 'Poll or group now', fields: [{ path: 'publication.pollPrompt', label: 'Question', kind: 'template' }] }, ...extra] }] } });

  it('reads where the built-in steps sit and what each may do', () => {
    const parsed = parseStructuredListLayout(layout(), ['layout']);
    if (!parsed.ok) throw new Error(parsed.reason);
    if (parsed.layout.view.kind !== 'timeline') throw new Error('a timeline view');
    expect(parsed.layout.view.stages[0]!.steps).toEqual({ list: 'questions', insertable: true, builtIns });
  });

  it('refuses built-ins it could not place', () => {
    const refused = (value: unknown, words: string) => expect(parseStructuredListLayout(value, ['layout'])).toEqual({ ok: false, reason: expect.stringContaining(words) });
    const withEntries = (entries: unknown[]) => layout({ list: 'questions', builtIns: { orderPath: 'conversationOrder', entries } });
    refused(withEntries([{ id: 'x', stage: 'nowhere' }]), 'must name another stage of the same timeline');
    refused(withEntries([{ id: 'x', stage: 'asks' }]), 'must name another stage of the same timeline');
    refused(withEntries([{ id: 'a', stage: 'end' }, { id: 'b', stage: 'end' }]), 'is placed twice');
    refused(withEntries([{ id: 'a', stage: 'end' }, { id: 'a', stage: 'summary' }]), 'is used twice');
    refused(withEntries([{ id: 'two words', stage: 'end' }]), 'must be a name');
    refused(withEntries([{ id: 'a', stage: 'end', fixed: true, passesFixed: true }]), 'cannot pass others');
    refused(withEntries([{ id: 'a', stage: 'end', condition: 'spanKind ==' }]), 'condition cannot be read');
    refused(withEntries(Array.from({ length: 9 }, (_v, index) => ({ id: `b${index}`, stage: 'end' }))), 'a list of at most 8');
    refused(layout({ list: 'questions', builtIns: { entries: [] } }), 'orderPath must be a dot path');
    refused(layout(undefined, [{ id: 'other', title: 'Other', fields: [{ path: 'others', label: 'Others', kind: 'list', item: question }],
      steps: { list: 'others', builtIns: { orderPath: 'otherOrder', entries: [{ id: 'end', stage: 'end' }] } } }]), 'is placed twice');
  });

  const rules = builtIns as StructuredStepBuiltIns;
  it('makes an order list whole for the rows it has', () => {
    // No order list yet: the built-ins in the plugin's order, the rows just before the first fixed one (a plugin sends its own default).
    expect(structuredSequence(undefined, 2, rules)).toEqual(['length', 'end', '*', '*', 'summary', 'publication']);
    expect(structuredSequence(['length', '*', '*', 'end', 'summary', 'publication'], 3, rules)).toEqual(['length', '*', '*', '*', 'end', 'summary', 'publication']);
    expect(structuredSequence(['length', '*', 'end', '*', '*', 'summary', 'publication'], 1, rules)).toEqual(['length', '*', 'end', 'summary', 'publication']);
    expect(structuredSequence(['nope', 'end', '*', 'end', 7, 'summary'], 1, rules)).toEqual(['end', '*', 'length', 'summary', 'publication']);
    expect(structuredSequence([], 0, rules)).toEqual(['length', 'end', 'summary', 'publication']);
    expect(structuredSequenceEntries(['length', '*', 'end', '*'], rules).map((entry) => entry.kind === 'row' ? entry.index : entry.id)).toEqual(['length', 0, 'end', 1]);
  });

  it('moves rows past rows and built-ins, never a row past a fixed one', () => {
    const order = ['length', '*', '*', 'end', 'summary', 'publication'];
    expect(structuredSequenceMove(order, 1, 1, rules)).toEqual({ order, swapRows: [0, 1] });
    expect(structuredSequenceMove(order, 2, 1, rules)).toEqual({ order: ['length', '*', 'end', '*', 'summary', 'publication'] });
    expect(structuredSequenceMove(order, 1, -1, rules)).toEqual({ order: ['*', 'length', '*', 'end', 'summary', 'publication'] });
    expect(structuredSequenceMove(order, 0, -1, rules)).toBeUndefined();
    // The summary stays; the end may not pass it; the poll question may (asked after the summary, as before).
    expect(structuredSequenceMove(order, 4, -1, rules)).toBeUndefined();
    expect(structuredSequenceMove(order, 3, 1, rules)).toBeUndefined();
    expect(structuredSequenceMove(order, 5, -1, rules)).toEqual({ order: ['length', '*', '*', 'end', 'publication', 'summary'] });
    expect(structuredSequenceMove(['length', '*', 'summary'], 1, 1, rules)).toBeUndefined();
  });

  it('adds and removes rows where rows may be', () => {
    const order = ['length', '*', '*', 'end', 'summary', 'publication'];
    expect(structuredSequenceRowSlots(order, rules)).toEqual({ first: 0, last: 4 });
    expect(structuredSequenceRowSlots(['summary', 'length'], rules)).toEqual({ first: 0, last: 0 });
    expect(structuredSequenceInsertRow(order, 3)).toEqual({ order: ['length', '*', '*', '*', 'end', 'summary', 'publication'], rowIndex: 2 });
    expect(structuredSequenceInsertRow(order, 0)).toEqual({ order: ['*', 'length', '*', '*', 'end', 'summary', 'publication'], rowIndex: 0 });
    expect(structuredSequenceRemoveRow(['length', '*', 'end', '*'], 1)).toEqual(['length', '*', 'end']);
    expect(structuredSequenceRemoveRow(['length', '*', 'end', '*'], 0)).toEqual(['length', 'end', '*']);
  });
});

// USER 12-11: "can't we get real branches?" — a branch follows one answer; its rows stay together, arm by arm.
describe('branches among the rows (Core API 0.3.87)', () => {
  const length: StructuredBranch = { id: 'length', on: 'days', arms: [{ id: 'one', values: ['one'] }, { id: 'many', values: ['many'] }] };
  const surface: StructuredBranch = { id: 'surface', on: 'place', in: 'one', arms: [{ id: 'rock', values: ['rocha'] }], otherwise: { id: 'gym' } };
  const branches = [length, surface];
  const holds = (condition: string | undefined, values: Record<string, string | boolean | undefined>) =>
    condition === '' || (condition !== undefined && evaluateTemplatePredicate(parseTemplatePredicate(condition), values));

  it('reads stored branches leniently', () => {
    expect(structuredBranches([{ id: 'b', on: 'x', arms: [{ id: 'a', values: ['v', 3, true, null, {}] }], otherwise: { id: 'o' } }, 'junk', { on: 'no id' }]))
      .toEqual([{ id: 'b', on: 'x', arms: [{ id: 'a', values: ['v', 3, true] }], otherwise: { id: 'o' } }]);
  });

  it('gives each arm its condition, nested arms joined, otherwise for every other value or none', () => {
    expect(structuredBranchArmCondition(length, 'many')).toBe('days == "many"');
    expect(structuredBranchArmCondition({ ...length, arms: [{ id: 'one', values: ['a', 'b'] }] }, 'one')).toBe('days in ["a","b"]');
    expect(structuredBranchArmCondition({ ...length, on: '' }, 'one')).toBeUndefined();
    expect(structuredBranchArmCondition({ ...length, arms: [{ id: 'one', values: [] }] }, 'one')).toBeUndefined();
    const gym = structuredRowBranchCondition(branches, 'gym');
    expect(holds(gym, { days: 'one', place: 'plastico' })).toBe(true);
    expect(holds(gym, { days: 'one' })).toBe(true);
    expect(holds(gym, { days: 'one', place: 'rocha' })).toBe(false);
    expect(holds(gym, { days: 'many', place: 'plastico' })).toBe(false);
    expect(structuredRowBranchCondition(branches, undefined)).toBe('');
    expect(structuredRowBranchCondition(branches, 'unknown')).toBe('');
  });

  const rows = (...arms: Array<string | undefined>) => ({ entries: arms.map((_arm, index) => ({ kind: 'row' as const, index })), arm: (index: number) => arms[index] });

  it('draws the rows as nested blocks, arms in the branch order, empty arms kept', () => {
    const { entries, arm } = rows(undefined, 'one', 'rock', 'gym', 'many', undefined);
    const { nodes, issues } = structuredBranchTree(entries, arm, branches);
    expect(issues).toEqual([]);
    expect(nodes.map(node => node.kind)).toEqual(['entry', 'branch', 'entry']);
    const block = nodes[1] as Extract<typeof nodes[number], { kind: 'branch' }>;
    expect(block.arms.map(a => [a.id, a.nodes.map(n => n.kind)])).toEqual([['one', ['entry', 'branch']], ['many', ['entry']]]);
    const inner = block.arms[0]!.nodes[1] as Extract<typeof nodes[number], { kind: 'branch' }>;
    expect(inner.arms.map(a => [a.id, a.otherwise, a.nodes.length])).toEqual([['rock', false, 1], ['gym', true, 1]]);
  });

  it('says what is wrong: rows apart (a built-in between them too), arms out of order, an unknown arm', () => {
    expect(structuredBranchTree(rows('one', undefined, 'many').entries, rows('one', undefined, 'many').arm, [length]).issues)
      .toEqual(['The rows of a branch are apart (length).']);
    expect(structuredBranchTree(rows('many', 'one').entries, rows('many', 'one').arm, [length]).issues)
      .toEqual(['The paths of a branch are out of order (length).']);
    const withBuiltIn = [{ kind: 'row' as const, index: 0 }, { kind: 'builtIn' as const, id: 'end', builtIn: { id: 'end', stage: 'end' } }, { kind: 'row' as const, index: 1 }];
    expect(structuredBranchTree(withBuiltIn, index => ['one', 'one'][index], [length]).issues).toEqual(['The rows of a branch are apart (length).']);
    // A built-in step right after a branch closes it: nothing is wrong (12-11: the summary after a path was reported).
    const after = [{ kind: 'row' as const, index: 0 }, { kind: 'builtIn' as const, id: 'summary', builtIn: { id: 'summary', stage: 'summary' } }];
    const closed = structuredBranchTree(after, () => 'one', [length]);
    expect(closed.issues).toEqual([]);
    expect(closed.nodes.map(node => node.kind)).toEqual(['branch', 'entry']);
    expect(structuredBranchTree(rows('nope').entries, rows('nope').arm, [length]).issues).toEqual(['Row 1 names a path that does not exist.']);
  });

  it('draws a branch with no rows yet inside its arm', () => {
    const { nodes } = structuredBranchTree(rows('one').entries, rows('one').arm, branches);
    const block = nodes[0] as Extract<typeof nodes[number], { kind: 'branch' }>;
    expect(block.arms[0]!.nodes.map(node => node.kind)).toEqual(['entry', 'branch']);
  });

  it('reads steps.branches in a layout', () => {
    const parsed = parseStructuredListLayout({ kind: 'structured-list.v2', item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
      view: { kind: 'timeline', stages: [{ id: 'q', title: 'Asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list',
        item: { idPath: 'key', labelPath: 'prompt', noun: 'Question', newItem: {}, fields: [{ path: 'prompt', label: 'Prompt', kind: 'text' }] } }],
        steps: { list: 'questions', branches: { path: 'branches', rowPath: 'branch' } } }] } }, []);
    expect(parsed.ok && parsed.layout.view.kind === 'timeline' && parsed.layout.view.stages[0]!.steps?.branches).toEqual({ path: 'branches', rowPath: 'branch' });
  });

  it('moves a row across the edges of its path, into a branch beside it, and a built-in step over a whole branch', () => {
    // 0 root, 1 one, 2 rock, 3 gym, 4 many, 5 summary (built-in), 6 root
    const arms = [undefined, 'one', 'rock', 'gym', 'many', undefined];
    const entries = [{ kind: 'row' as const, index: 0 }, { kind: 'row' as const, index: 1 }, { kind: 'row' as const, index: 2 }, { kind: 'row' as const, index: 3 },
      { kind: 'row' as const, index: 4 }, { kind: 'builtIn' as const, id: 'summary', builtIn: { id: 'summary', stage: 'summary' } }, { kind: 'row' as const, index: 5 }];
    const arm = (index: number) => arms[index];
    expect(structuredBranchStep(entries, arm, branches, 0, 1)).toEqual({ kind: 'arm', arm: 'one' });
    expect(structuredBranchStep(entries, arm, branches, 1, -1)).toEqual({ kind: 'arm', arm: undefined });
    expect(structuredBranchStep(entries, arm, branches, 1, 1)).toEqual({ kind: 'arm', arm: 'rock' });
    expect(structuredBranchStep(entries, arm, branches, 2, 1)).toEqual({ kind: 'arm', arm: 'gym' });
    expect(structuredBranchStep(entries, arm, branches, 3, 1)).toEqual({ kind: 'arm', arm: 'one' });
    expect(structuredBranchStep(entries, arm, branches, 4, -1)).toEqual({ kind: 'arm', arm: 'one' });
    expect(structuredBranchStep(entries, arm, branches, 4, 1)).toEqual({ kind: 'arm', arm: undefined });
    expect(structuredBranchStep(entries, arm, branches, 5, -1)).toEqual({ kind: 'jump', steps: 4 });
    expect(structuredBranchStep(entries, arm, branches, 5, 1)).toEqual({ kind: 'swap' });
    expect(structuredBranchStep(entries, arm, branches, 6, -1)).toEqual({ kind: 'swap' });
    expect(structuredBranchArmSlot(entries, arm, branches, 'one')).toBe(4);
    expect(structuredBranchArmSlot(entries, arm, branches, 'many')).toBe(5);
    expect(structuredBranchArmSlot(entries, arm, branches, 'gym')).toBe(4);
    expect(structuredBranchArmSlot(entries, arm, branches, undefined, 2)).toBe(5);
    // An empty path goes after the paths before it; an empty branch where its own path ends.
    const empty = [length, surface, { id: 'third', on: 'x', in: 'many', arms: [{ id: 'x1', values: ['a'] }] }];
    expect(structuredBranchArmSlot(entries, arm, empty, 'x1')).toBe(5);
    expect(structuredBranchArmSlot(entries, (index) => index === 4 ? undefined : arms[index], branches, 'many')).toBe(4);
  });
});

