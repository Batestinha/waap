import { describe, expect, it } from 'vitest';
import { parseStructuredListLayout, structuredLayoutFields, type StructuredListLayout } from '../../../../../../../packages/plugin-sdk/src/structured-list';
import {
  applyRemoval, capabilityKey, draftIssues, fieldSites, findUses, followIdFrom, listPermissions, locateIssues, newRow, prepareListForSave, removalFor,
  roleConditions, rowRoleEligible, rowRoleFields, rowRoleHeld, sampleContext, setRowRole, siteLabel, stepStates, structureSignature, summaryBadges,
  type Capabilities, type Item, type VariableSetOffer, preserveSourceTextTree
} from './model';

const choice = { idPath: 'id', labelPath: 'label', noun: 'Choice', newItem: { id: '', label: '' }, provides: { option: 'id' }, idFrom: 'label', display: 'inline',
  fields: [{ path: 'label', label: 'Label', kind: 'text' }, { path: 'id', label: 'ID', kind: 'text', advanced: true, fixedOnceSaved: true }] };
const question = { idPath: 'key', labelPath: 'prompt', noun: 'Question', orderable: true, newItem: { key: '', prompt: 'New question', type: 'text', required: true, askWhen: '' },
  provides: { variable: 'key' }, idFrom: 'prompt',
  summary: [{ path: 'type', labels: { choice: 'Choice', date: 'Date', text: 'Text', time: 'Time' } }, { path: 'required', label: 'Optional', when: [false] }, { path: 'askWhen' }],
  fields: [
    { path: 'prompt', label: 'Prompt', kind: 'template' },
    { path: 'type', label: 'Answer type', kind: 'select', options: [{ value: 'text', label: 'Text' }, { value: 'choice', label: 'Choice' }, { value: 'date', label: 'Date' }, { value: 'time', label: 'Time' }] },
    { path: 'required', label: 'Required', kind: 'switch' },
    { path: 'askWhen', label: 'Ask only when', kind: 'condition' },
    { path: 'choices', label: 'Choices', kind: 'list', visibleWhen: { path: 'type', values: ['choice'] }, item: choice },
    { path: 'key', label: 'Key', kind: 'text', advanced: true, fixedOnceSaved: true }
  ] };
const parsed = parseStructuredListLayout({
  kind: 'structured-list.v2',
  item: { idPath: 'id', labelPath: 'label', noun: 'Event profile', newItem: { id: '', label: 'Events', questions: [] }, idFrom: 'label' },
  view: { kind: 'timeline', stages: [
    { id: 'who', title: 'Who can create', icon: 'people', fields: [{ path: 'label', label: 'Name', kind: 'text' },
      { path: 'permissionSuffix', label: 'Who may create', kind: 'permission', action: 'events.create.{permissionSuffix|id}' }] },
    { id: 'asks', title: 'The bot asks', icon: 'question', fields: [
      { path: 'questions', label: 'Questions', kind: 'list', item: question },
      { path: 'startsAtDateQuestionKey', label: 'Date question', kind: 'select', optionsFrom: { list: 'questions', value: 'key', label: 'prompt', where: { path: 'type', values: ['date'] } }, rowRole: { label: "Gives the event's date" } }],
    steps: { list: 'questions', insertable: true, preview: [{ kind: 'message', text: 'prompt' }, { kind: 'reply' }] } },
    { id: 'poll', title: 'Attendance poll', icon: 'poll', fields: [{ path: 'poll.titleTemplate', label: 'Poll title', kind: 'template' }] },
    { id: 'group', title: 'Event group', icon: 'group', fields: [{ path: 'group.titleTemplate', label: 'Group name', kind: 'template' }] }
  ] }
}, ['layout', 'capabilities', 'draftCapabilities']);
if (!parsed.ok) throw new Error(parsed.reason);
const layout: StructuredListLayout = parsed.layout;

const titleWithTravel = '{style} {{#if style == "Travel"}}a{{else}}em{{/if}} \'{place}\'';
const profile = (): Item => ({
  id: 'topomareevents', label: 'T&M', permissionSuffix: 'tm',
  questions: [
    { key: 'style', prompt: 'Que tipo de evento?', type: 'choice', required: true, askWhen: '',
      choices: [{ id: 'Boulder', label: 'Boulder' }, { id: 'Hike', label: 'Caminhada' }, { id: 'Travel', label: 'Viagem' }] },
    { key: 'date', prompt: 'Quando?', type: 'date', required: true, askWhen: '' },
    { key: 'place', prompt: 'Onde?', type: 'text', required: false, askWhen: 'style == "Hike" || style == "Travel"' },
    { key: 'meet', prompt: 'Ponto de encontro em {place}?', type: 'text', required: false, askWhen: 'available(place)' }
  ],
  startsAtDateQuestionKey: 'date',
  poll: { titleTemplate: titleWithTravel },
  group: { titleTemplate: `{{#if style != "Travel"}}{style}{{/if}} {date}` }
});
const style = (options = ['Boulder', 'Hike', 'Travel']) => ({ token: 'style', label: 'Que tipo de evento?', valueType: 'enum' as const,
  options: options.map((value) => ({ value, label: value === 'Hike' ? 'Caminhada' : value === 'Travel' ? 'Viagem' : value })) });
const variables = (options?: string[]) => [style(options), { token: 'date', label: 'Quando?' }, { token: 'place', label: 'Onde?', optional: true }, { token: 'meet', label: 'Ponto', optional: true }];
function capabilities(options?: string[]): Capabilities {
  const map: Capabilities = new Map();
  const text = (path: Array<string | number>) => map.set(capabilityKey(path), { path, variables: variables(options), dialect: 'conditional-values-v2' });
  text(['eventProfiles', 0, 'poll', 'titleTemplate', '$text']);
  text(['eventProfiles', 0, 'group', 'titleTemplate', '$text']);
  for (const index of [0, 1, 2, 3]) {
    const earlier = variables(options).slice(0, index);
    map.set(capabilityKey(['eventProfiles', 0, 'questions', index, 'askWhen']), { path: ['eventProfiles', 0, 'questions', index, 'askWhen'], variables: earlier });
    map.set(capabilityKey(['eventProfiles', 0, 'questions', index, 'prompt', '$text']), { path: [], variables: earlier, dialect: 'conditional-values-v2' });
  }
  return map;
}

describe('saving one profile in a structured list', () => {
  it('carries untouched stored profiles through reordering and prunes edited or new profiles', () => {
    const historical = { key: 'venue', type: 'text', choices: [{ id: 'legacy', label: 'Stored choice' }] };
    const first = { id: 'old', label: 'Climbing', questions: [historical] };
    const savedFirst = { ...first, label: { defaultLocale: 'en', $text: { en: 'Climbing', pt: 'Escalada' } } };
    const second = { id: 'pilot', label: 'Pilot', questions: [{ ...historical, type: 'choice' }] };
    const edited = { ...second, questions: [{ ...historical, type: 'text' }] };
    const fresh = { id: 'new', questions: [historical] };
    const result = prepareListForSave([edited, fresh, structuredClone(first)], [first, second], [savedFirst, second], 'id', structuredLayoutFields(layout));
    expect(result[0]?.questions).toEqual([{ key: 'venue', type: 'text' }]);
    expect(result[1]?.questions).toEqual([{ key: 'venue', type: 'text' }]);
    expect(result[2]).toBe(savedFirst);
  });
});

describe('where each field of a draft sits', () => {
  it('gives every field its configuration path, stage and step', () => {
    const sites = fieldSites(layout, profile(), 0, 'eventProfiles');
    const site = (path: string) => sites.find((candidate) => candidate.dataPath.join('.') === path)!;
    expect(site('eventProfiles.0.poll.titleTemplate')).toMatchObject({ group: 'poll', step: undefined, visible: true });
    expect(site('eventProfiles.0.questions.2.askWhen')).toMatchObject({ group: 'asks', step: 2 });
    expect(site('eventProfiles.0.questions.0.choices.2.label')).toMatchObject({ step: 0, visible: true });
    expect(site('eventProfiles.0.questions.1.choices')).toMatchObject({ visible: false });
    expect(siteLabel(site('eventProfiles.0.questions.0.choices.2.label'), layout)).toBe('The bot asks · Que tipo de evento? · Viagem · Label');
  });

  it('lists permissions from a timeline as from a form', () => {
    expect(listPermissions(layout, [profile()]).map((row) => row.action)).toEqual(['events.create.tm']);
  });
});

describe('issues land on their field (12-09)', () => {
  it('places server issues, with the language they are about', () => {
    const items = [profile()];
    const [title, askWhen, whole, other] = locateIssues([
      { path: ['eventProfiles', 0, 'poll', 'titleTemplate', '$text', 'en'], message: 'English' },
      { path: ['eventProfiles', 0, 'questions', 2, 'askWhen'], message: 'Condition' },
      { path: ['eventProfiles', 0], message: 'Profile' },
      { path: ['calendars'], message: 'Elsewhere' }
    ], layout, items, 'eventProfiles');
    expect(title).toMatchObject({ itemIndex: 0, locale: 'en', site: { group: 'poll' } });
    expect(askWhen?.site?.dataPath).toEqual(['eventProfiles', 0, 'questions', 2, 'askWhen']);
    expect(askWhen?.site?.step).toBe(2);
    expect(whole).toEqual({ message: 'Profile', itemIndex: 0, origin: 'server' });
    expect(other).toEqual({ message: 'Elsewhere', origin: 'server' });
  });

  it('finds a removed choice in texts and conditions before saving', () => {
    const issues = draftIssues(fieldSites(layout, profile(), 0, 'eventProfiles'), capabilities(['Boulder', 'Hike']), 0);
    expect(issues.map((issue) => [issue.site!.dataPath.slice(2).join('.'), issue.message])).toEqual([
      ['questions.2.askWhen', '"Travel" is not a choice of "Que tipo de evento?" any more (choices: Boulder, Caminhada).'],
      ['poll.titleTemplate', expect.stringContaining('"Travel" is not a choice')],
      ['group.titleTemplate', expect.stringContaining('"Travel" is not a choice')]
    ]);
    expect(draftIssues(fieldSites(layout, profile(), 0, 'eventProfiles'), capabilities(), 0)).toEqual([]);
  });

  it('knows other plugins\' variables a text may use, and leaves texts whose set it is not offered to the plugin', () => {
    // 12-09 replay on T&M: the group description uses Weather's forecast (integrationSets); the check must not hold the save.
    const item = { ...profile(), group: { titleTemplate: '{style}{{#if available(weatherSummary)}} {weatherSummary}{{/if}}' } };
    const caps = capabilities();
    const key = capabilityKey(['eventProfiles', 0, 'group', 'titleTemplate', '$text']);
    caps.set(key, { ...caps.get(key)!, integrationSets: ['official.weather.forecast'] });
    const sites = fieldSites(layout, item, 0, 'eventProfiles');
    const at = (sets: VariableSetOffer[]) => draftIssues(sites, caps, 0, sets).map((issue) => issue.site!.dataPath.slice(2).join('.'));
    expect(at([])).toEqual([]);
    expect(at([{ id: 'official.weather.forecast', variables: [{ token: 'weatherSummary', label: 'Forecast' }] }])).toEqual([]);
    expect(at([{ id: 'official.weather.forecast', variables: [{ token: 'weatherDate', label: 'Day' }] }])).toEqual(['group.titleTemplate']);
  });
});

describe('the sample event and branches', () => {
  it('skips the steps whose condition does not hold, and what depends on their answers', () => {
    const steps = (value: string) => stepStates(profile().questions as Item[], layout.view.kind === 'timeline' ? layout.view.stages[1]!.fields[0]!.item : undefined,
      variables(), { style: { value, available: true } });
    expect(steps('Boulder').map((step) => step.skipped)).toEqual([false, false, true, true]);
    expect(steps('Hike').map((step) => step.skipped)).toEqual([false, false, false, false]);
    expect(steps('Boulder')[2]!.description).toBe('Que tipo de evento? is Caminhada OR Que tipo de evento? is Viagem');
  });

  it('applies the plugin\'s own rule to the row holding a role, and to no other row (Core API 0.3.76)', () => {
    const fields = [{ path: 'startsAtDateQuestionKey', label: 'Date question', kind: 'select' as const,
      optionsFrom: { list: 'questions', value: 'key', label: 'prompt', where: { path: 'type', values: ['date'] } },
      rowRole: { label: "Gives the event's date", condition: 'spanKind == "day_trip"' } }];
    const item = profile();
    const rows = item.questions as Item[];
    expect(rows.map((row) => roleConditions(fields, 'questions', item, row).length)).toEqual([0, 1, 0, 0]);
    const span = { token: 'spanKind', label: 'Event length', valueType: 'enum' as const, options: [{ value: 'day_trip', label: 'Day trip' }, { value: 'multi_day', label: 'Several days' }] };
    const questionItem = layout.view.kind === 'timeline' ? layout.view.stages[1]!.fields[0]!.item : undefined;
    const steps = (value: string) => stepStates(rows, questionItem, [...variables(), span], { style: { value: 'Hike', available: true }, spanKind: { value, available: true } },
      (row) => roleConditions(fields, 'questions', item, row));
    expect(steps('day_trip').map((step) => step.skipped)).toEqual([false, false, false, false]);
    expect(steps('multi_day').map((step) => step.skipped)).toEqual([false, true, false, false]);
    expect(steps('multi_day')[1]!.builtIn).toEqual([{ label: "Gives the event's date", condition: 'spanKind == "day_trip"', holds: false }]);
    expect(steps('multi_day')[1]!.condition).toBe('');
  });

  it('shows choices by label and leaves unavailable answers empty', () => {
    expect(sampleContext(variables(), { style: { value: 'Hike', available: true }, place: { value: 'x', available: false } })).toMatchObject({
      displayValues: { style: 'Caminhada', place: undefined }, conditionValues: { style: 'Hike', place: undefined }
    });
  });

  it('draws badges for type, optional and conditions', () => {
    const item = layout.view.kind === 'timeline' ? layout.view.stages[1]!.fields[0]!.item! : undefined!;
    expect(summaryBadges(item, (profile().questions as Item[])[2]!, () => 'Tipo is Caminhada')).toEqual(['Text', 'Optional', 'Only when Tipo is Caminhada']);
  });
});

describe('ids and roles', () => {
  it('retains the legacy holder when enabling another eligible row and honors explicit false', () => {
    const role = { path: 'place.key', label: 'Place', kind: 'select' as const, visibleWhen: { path: 'place.source', values: ['answer'] },
      optionsFrom: { list: 'questions', value: 'key', where: { path: 'type', values: ['text', 'choice'] } },
      rowRole: { label: 'Gives the place', flagPath: 'givesPlace' } };
    const first = { key: 'outdoor', type: 'text' }, second = { key: 'indoor', type: 'choice' }, date = { key: 'date', type: 'date' };
    const legacy = { place: { key: 'outdoor', source: 'answer' }, questions: [first, second, date] };
    expect(rowRoleHeld(legacy, role, first)).toBe(true);
    expect(setRowRole(legacy, role, date, true)).toBe(legacy);
    const fixed = { ...legacy, place: { ...legacy.place, source: 'fixed' } };
    expect(setRowRole(fixed, role, second, true)).toBe(fixed);
    const both = setRowRole(legacy, role, second, true);
    const rows = both.questions as Item[];
    expect(rows.map(r => rowRoleHeld(both, role, r))).toEqual([true, true, false]);
    const one = setRowRole(both, role, rows[0]!, false);
    expect((one.questions as Item[]).map(r => rowRoleHeld(one, role, r))).toEqual([false, true, false]);
    expect(legacy.questions).toEqual([first, second, date]);
  });
  const item = layout.view.kind === 'timeline' ? layout.view.stages[1]!.fields[0]!.item! : undefined!;
  it('makes a new row id from its label and keeps following it until changed by hand or saved', () => {
    const rows = profile().questions as Item[];
    const row = newRow(item, rows);
    expect(row).toMatchObject({ key: 'new-question', prompt: 'New question' });
    const typed = followIdFrom(row, { ...row, prompt: 'Quem conduz?' }, item, rows, false);
    expect(typed.key).toBe('quem-conduz');
    expect(followIdFrom(typed, { ...typed, key: 'driver', prompt: 'Quem conduz?' }, item, rows, false).key).toBe('driver');
    expect(followIdFrom({ ...typed, key: 'driver' }, { ...typed, key: 'driver', prompt: 'Quem guia?' }, item, rows, false).key).toBe('driver');
    expect(followIdFrom(typed, { ...typed, prompt: 'Outra' }, item, rows, true).key).toBe('quem-conduz');
    expect(newRow(item, [...rows, row]).key).toBe('new-question-2');
  });

  it('moves a row role between eligible rows, one holder at a time', () => {
    const stageFields = layout.view.kind === 'timeline' ? layout.view.stages[1]!.fields : [];
    const [date] = rowRoleFields(stageFields, 'questions');
    const rows = profile().questions as Item[];
    expect(rows.map((row) => rowRoleEligible(date!, row))).toEqual([false, true, false, false]);
    expect(setRowRole(profile(), date!, rows[1]!, false).startsAtDateQuestionKey).toBe('');
    expect(setRowRole(profile(), date!, rows[0]!, false).startsAtDateQuestionKey).toBe('date');
  });
});

describe('safe delete', () => {
  const asks = layout.view.kind === 'timeline' ? layout.view.stages[1]!.fields[0]! : undefined!;
  const stored = (): Item => {
    const item = profile();
    const localized = (pt: string, en: string) => ({ $text: { 'pt-PT': pt, en }, defaultLocale: 'pt-PT' });
    return { ...item, poll: { titleTemplate: localized(titleWithTravel, '{style} {{#if style == "Travel"}}to{{else}}in{{/if}} \'{place}\'') },
      group: { titleTemplate: localized(String((item.group as Item).titleTemplate), '{style} {date}') } };
  };

  it('lists every use of a choice: source wording, other languages and conditions', () => {
    const item = profile();
    const style0 = (item.questions as Item[])[0]!;
    const target = removalFor(asks.item!.fields[4]!.item!, (style0.choices as Item[])[2]!, style0, asks.item)!;
    expect(target).toEqual({ kind: 'option', token: 'style', value: 'Travel', label: 'Viagem' });
    const uses = findUses(fieldSites(layout, item, 0, 'eventProfiles'), target, { sourceLocale: 'pt-PT', storedItem: stored() });
    expect(uses.map((use) => [use.site.dataPath.slice(2).join('.'), use.kind, use.locales, use.alwaysFalse ?? false])).toEqual([
      ['questions.2.askWhen', 'condition', [], false],
      ['poll.titleTemplate', 'text', ['pt-PT', 'en'], false],
      ['group.titleTemplate', 'text', ['pt-PT'], false]
    ]);
  });

  it('rewrites the source wording so it reads the same for every answer still possible', () => {
    const item = profile();
    const sites = fieldSites(layout, item, 0, 'eventProfiles');
    const fixed = applyRemoval(item, sites, { kind: 'option', token: 'style', value: 'Travel', label: 'Viagem' });
    expect((fixed.poll as Item).titleTemplate).toBe('{style} em \'{place}\'');
    expect((fixed.group as Item).titleTemplate).toBe('{{#if available(style)}}{style}{{/if}} {date}');
    expect((fixed.questions as Item[])[2]!.askWhen).toBe('style == "Hike"');
    expect(item.poll).toEqual({ titleTemplate: titleWithTravel });
  });

  it('flags a condition that could never hold, and a select pointing at a removed question', () => {
    const item = profile();
    (item.questions as Item[])[2]!.askWhen = 'style == "Travel"';
    const target = { kind: 'option' as const, token: 'style', value: 'Travel', label: 'Viagem' };
    const sites = fieldSites(layout, item, 0, 'eventProfiles');
    expect(findUses(sites, target, { sourceLocale: 'pt-PT' }).find((use) => use.kind === 'condition')?.alwaysFalse).toBe(true);
    expect((applyRemoval(item, sites, target).questions as Item[])[2]!.askWhen).toBe('style == "Travel"');
    const date = removalFor(asks.item!, (item.questions as Item[])[1]!, undefined, undefined)!;
    expect(findUses(sites, date, { sourceLocale: 'pt-PT', rowList: 'questions', rowValue: 'date' }).map((use) => [use.kind, use.site.field.path]))
      .toEqual([['select', 'startsAtDateQuestionKey'], ['text', 'group.titleTemplate']]);
  });

  it('asks the plugin again only when the structure changes, not the wording', () => {
    const item = profile();
    const sites = fieldSites(layout, item, 0, 'eventProfiles');
    const signature = structureSignature(item, sites);
    expect(structureSignature({ ...item, poll: { titleTemplate: 'x' } }, sites)).toBe(signature);
    const picker = { ...item, questions: [{ key: 'region', prompt: 'Where?', type: 'choice', choices: [] },
      { key: 'gym', prompt: 'Which gym?', type: 'choice', choiceParent: 'region' }] };
    const renamed = { ...picker, questions: picker.questions.map(row => row.key === 'region' ? { ...row, prompt: 'Which subdivision?' } : row) };
    const signatureOf = (draft: Item) => structureSignature(draft, fieldSites(layout, draft, 0, 'eventProfiles'));
    expect(signatureOf(renamed)).not.toBe(signatureOf(picker));
    expect(renamed.questions[0]?.key).toBe('region');
    const scopeOf = (draft: Item) => structureSignature(draft, fieldSites(layout, draft, 0, 'eventProfiles'), false);
    expect(scopeOf(renamed)).toBe(scopeOf(picker));
    expect(scopeOf({ ...renamed, questions: [{ ...renamed.questions[0], choiceSource: 'parks' }, renamed.questions[1]] })).not.toBe(scopeOf(renamed));
    expect(renamed.questions[1]?.choiceParent).toBe('region');
    expect(signatureOf({ ...renamed, poll: { titleTemplate: 'New poll wording' } })).toBe(signatureOf(renamed));
    const more = profile(); ((more.questions as Item[])[0]!.choices as Item[]).push({ id: 'Run', label: 'Corrida' });
    expect(structureSignature(more, fieldSites(layout, more, 0, 'eventProfiles'))).not.toBe(signature);
  });
});

describe('shared fields, a text for each answer and operators\' variables (Core API 0.3.80)', async () => {
  const { rebaseShared, sharedValues, variableAnswers, variableChoices } = await import('./model');
  const variable = { idPath: 'name', labelPath: 'name', noun: 'Variable', newItem: { name: '', template: '' }, provides: { variable: 'name' },
    fields: [{ path: 'name', label: 'Name', kind: 'text' }, { path: 'template', label: 'Value', kind: 'template' },
      { path: 'source', label: 'From the answer to', kind: 'variable', variableTypes: ['enum'] },
      { path: 'values', label: 'Value for each answer', kind: 'option-values', variablePath: 'source' }] };
  const parsed = parseStructuredListLayout({ kind: 'structured-list.v2',
    item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {}, variables: { list: 'variables', name: 'name', template: 'template' } },
    view: { kind: 'timeline', settings: [{ title: 'Variables', fields: [{ path: 'variables', label: 'Variables', kind: 'list', item: variable }] }],
      timelines: [{ id: 'conversation', title: 'Creating', stages: [
        { id: 'type', title: 'Type', fields: [{ path: 'eventTypeQuestion.prompt', label: 'Question', kind: 'template', shared: true }] },
        { id: 'summary', title: 'Summary', fields: [{ path: 'confirm.template', label: 'Summary', kind: 'template' }] }] }] } }, ['layout']);
  if (!parsed.ok) throw new Error(parsed.reason);
  const layout = parsed.layout;
  const item: Item = { id: 'p', label: 'P', confirm: { template: 'Criar {emoji}?' }, variables: [
    { name: 'emoji', template: '', source: 'style', values: [{ option: 'Hike', template: '🥾' }, { option: 'Gone', template: '?' }] }] };
  const shared: Item = { eventTypeQuestion: { prompt: 'Que tipo de evento?' } };

  it('places shared fields at the configuration root and each answer\'s text as its own template', () => {
    const sites = fieldSites(layout, item, 0, 'eventProfiles', shared);
    const type = sites.find((site) => site.field.path === 'eventTypeQuestion.prompt')!;
    expect(type).toMatchObject({ shared: true, dataPath: ['eventTypeQuestion', 'prompt'], owner: shared, group: 'type' });
    expect(sites.filter((site) => site.rows.at(-1)?.list === 'values').map((site) => [site.dataPath.join('.'), site.field.kind]))
      .toEqual([['eventProfiles.0.variables.0.values.0.template', 'template'], ['eventProfiles.0.variables.0.values.1.template', 'template']]);
    // The structure leaves wording out, the answers' texts and the shared ones too; the variable's source is structure.
    const bare = JSON.parse(structureSignature(item, sites)) as Item;
    expect(bare.variables).toEqual([{ name: 'emoji', template: null, source: 'style', values: [{ option: 'Hike', template: null }, { option: 'Gone', template: null }] }]);
  });

  it('puts a refused shared text on its field, for whichever item is open', () => {
    const [issue] = locateIssues([{ path: ['eventTypeQuestion', 'prompt', '$text', 'en'], message: 'Too long' }], layout, [item], 'eventProfiles', shared);
    expect(issue).toMatchObject({ message: 'Too long', locale: 'en', site: { shared: true, dataPath: ['eventTypeQuestion', 'prompt'] } });
    expect(issue!.itemIndex).toBeUndefined();
    const [own] = locateIssues([{ path: ['eventProfiles', 0, 'variables', 0, 'values', 1, 'template'], message: 'Unknown {x}' }], layout, [item], 'eventProfiles', shared);
    expect(own).toMatchObject({ itemIndex: 0, site: { dataPath: ['eventProfiles', 0, 'variables', 0, 'values', 1, 'template'] } });
  });

  it('checks a picked variable against the ones offered, by type', () => {
    const offered = [{ token: 'style', label: 'Activity', valueType: 'enum' as const, options: [{ value: 'Hike', label: 'Caminhada' }] },
      { token: 'isMultiDay', label: 'Several days', valueType: 'boolean' as const }, { token: 'place', label: 'Place' }];
    expect(variableChoices({ variableTypes: ['enum', 'boolean'] }, offered).map((entry) => entry.token)).toEqual(['style', 'isMultiDay']);
    expect(variableAnswers(offered[0])).toEqual([{ value: 'Hike', label: 'Caminhada' }]);
    expect(variableAnswers(offered[1])).toEqual([{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]);
    const sites = fieldSites(layout, { ...item, variables: [{ name: 'emoji', source: 'place', values: [] }] }, 0, 'eventProfiles', shared);
    const source = sites.find((site) => site.field.kind === 'variable')!;
    const capabilities: Capabilities = new Map([[capabilityKey(source.dataPath), { path: source.dataPath, variables: offered }]]);
    expect(draftIssues(sites, capabilities, 0).map((issue) => issue.message)).toEqual(['{place} is not a variable this can use.']);
  });

  it('keeps a shared value edited here when the settings change elsewhere, ', () => {
    const fields = [{ path: 'eventTypeQuestion.prompt', label: 'Q', kind: 'template' as const, shared: true }, { path: 'other.flag', label: 'F', kind: 'switch' as const, shared: true }];
    const before = sharedValues({ eventTypeQuestion: { prompt: 'A' }, other: { flag: false }, unrelated: 1 }, fields);
    expect(before).toEqual({ eventTypeQuestion: { prompt: 'A' }, other: { flag: false } });
    const after = { eventTypeQuestion: { prompt: 'B' }, other: { flag: true } };
    expect(rebaseShared({ eventTypeQuestion: { prompt: 'Mine' }, other: { flag: false } }, before, after, fields))
      .toEqual({ eventTypeQuestion: { prompt: 'Mine' }, other: { flag: true } });
  });
});

describe('typed wording reaches its original (USER 12-11: "the text is deleted")', () => {
  const prompt = { $text: { en: 'Is this a day trip?', 'pt-PT': 'É uma saída de um dia?' }, defaultLocale: 'en' };
  const stored = { profiles: [{ id: 'p', questions: [{ key: 'length', prompt }] }] };
  it('saves wording that equals a stored translation as the new original', () => {
    const next = preserveSourceTextTree({ profiles: [{ id: 'p', questions: [{ key: 'length', prompt: 'É uma saída de um dia?' }] }] }, stored) as typeof stored;
    expect(next.profiles[0]!.questions[0]!.prompt).toEqual({ $text: { en: 'É uma saída de um dia?', 'pt-PT': 'É uma saída de um dia?' }, defaultLocale: 'en' });
  });
  it('keeps the stored text, translations included, when the original is unchanged', () => {
    const next = preserveSourceTextTree({ profiles: [{ id: 'p', questions: [{ key: 'length', prompt: 'Is this a day trip?' }] }] }, stored) as typeof stored;
    expect(next.profiles[0]!.questions[0]!.prompt).toBe(prompt);
  });
  it('follows rows by key through reorders', () => {
    const other = { $text: { en: 'When?', 'pt-PT': 'Quando?' }, defaultLocale: 'pt-PT' };
    const both = { questions: [{ key: 'length', prompt }, { key: 'when', prompt: other }] };
    const next = preserveSourceTextTree({ questions: [{ key: 'when', prompt: 'Em que dia?' }, { key: 'length', prompt: 'Is this a day trip?' }] }, both) as typeof both;
    expect(next.questions).toEqual([{ key: 'when', prompt: { ...other, $text: { ...other.$text, 'pt-PT': 'Em que dia?' } } }, { key: 'length', prompt }]);
  });
});
