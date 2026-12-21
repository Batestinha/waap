import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseStructuredListLayout, type StructuredStepBuiltIns } from '../../../../../../../packages/plugin-sdk/src/structured-list';
import { ApiError } from '../../api/client';
import { ValueTemplateBuilder, TemplateSampleContext } from '../../components/ValueTemplateBuilder';
import { StructuredListSaveStrip, refusedIssues } from './StructuredListEditor';
import { capabilityKey, sampleVariableLabeler, type Capabilities, type Item } from './model';
import { PreviewBlocks } from './previews';
import { applyPlan, planRemoval, rowListPath } from './safeDelete';
import { ConditionField, rowFieldSections, StructuredEditorContext, type StructuredEditorContextValue } from './fields';
import { preserveRowAnchor, rowScrollPositions } from './rowPage';
import { duplicateTimelineRow, unchangedTimelineAnswers, sampleQuestions, inspectorGroups, TimelineView, moveSequenceEntry, previewSource, selectedStage } from './timeline';

it('shows sampled question wording on earlier-answer chips while keeping the insertion token', () => {
  const prompt = '{{#if length == "day_trip"}}Em que dia?{{else}}Em que dia é a viagem?{{/if}}';
  const start = { token: 'startDate', label: prompt, group: 'Earlier answers', sampleValue: '2026-07-18' };
  const length = { token: 'length', label: 'É um evento de:', options: [
    { value: 'day_trip', label: 'Um dia' }, { value: 'multi_day', label: 'Mais que um dia' }
  ], valueType: 'enum' as const };
  const fields = [length, start];
  const singleDay = sampleVariableLabeler(fields, {});
  expect(singleDay(start)).toEqual({ ...start, label: 'Em que dia?' });
  const multiDay = sampleVariableLabeler(fields, { length: { value: 'multi_day', available: true } });
  const html = renderToStaticMarkup(<ValueTemplateBuilder label="Prompt" value="Em que dia acaba a viagem?"
    variables={[multiDay(start)]} onChange={() => {}} />);
  expect(html).toMatch(/Em que dia é a viagem\?[\s\S]*\{startDate\}/u);
  expect(html).not.toContain('{{#if');
  expect(multiDay({ token: 'notes', label: '{{#if', sampleValue: '{{#if' })).toMatchObject({ label: 'notes', sampleValue: 'notes' });
});

it('restores a phone question through its scrollable panel and document, skipping overflowing visible wrappers', () => {
  const doc = { scrollingElement: null as HTMLElement | null, defaultView: { getComputedStyle: (node: { overflowY: string }) => node } };
  const element = (parentElement: HTMLElement | null, overflowY: string, scrollTop: number) =>
    ({ ownerDocument: doc, parentElement, overflowY, scrollTop, scrollHeight: 1400, clientHeight: 800 }) as unknown as HTMLElement;
  const html = element(null, 'visible', 620);
  doc.scrollingElement = html;
  const root = element(element(html, 'visible', 0), 'visible', 0);
  const inner = element(root, 'auto', 83);
  expect(rowScrollPositions(element(root, 'visible', 0))).toEqual([[html, 620]]);
  expect(rowScrollPositions(element(inner, 'visible', 0))).toEqual([[inner, 83], [html, 620]]);
});

it('keeps the card in place for a late preview, then releases it on user scroll', () => {
  vi.useFakeTimers();
  let top = 224;
  let onResize: (() => void) | undefined;
  const view = Object.assign(new EventTarget(), {
    AbortController, setTimeout, clearTimeout,
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 16), cancelAnimationFrame: clearTimeout,
    ResizeObserver: class {
      constructor(callback: () => void) { onResize = callback; }
      observe() {}
      disconnect() { onResize = undefined; }
    }
  });
  const list = { ownerDocument: { defaultView: view } } as unknown as HTMLElement;
  const card = { isConnected: true, getBoundingClientRect: () => ({ top }) } as unknown as HTMLElement;
  const scroller = { scrollBy: (options: ScrollToOptions) => { top -= options.top ?? 0; } } as unknown as HTMLElement;
  const release = preserveRowAnchor(list, card, top, [[scroller, 4397]]);
  try {
    vi.advanceTimersByTime(1800);
    top += 98;
    onResize?.();
    expect(top).toBe(224);
    top -= 320;
    view.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(20);
    expect(top).toBe(224);
    view.dispatchEvent(new Event('wheel'));
    top -= 180;
    view.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(20);
    expect(top).toBe(44);
    expect(onResize).toBeUndefined();
  } finally { release?.(); vi.useRealTimers(); }
});

const question = { idPath: 'key', labelPath: 'prompt', noun: 'Question', newItem: { key: '', prompt: '' }, provides: { variable: 'key' },
  fields: [{ path: 'prompt', label: 'Prompt', kind: 'template' }, { path: 'askWhen', label: 'Ask only when', kind: 'condition' },
    { path: 'choices', label: 'Choices', kind: 'list', item: { idPath: 'id', labelPath: 'label', noun: 'Choice', newItem: { id: '', label: '' }, provides: { option: 'id' },
      fields: [{ path: 'label', label: 'Label', kind: 'text' }] } },
    { path: 'key', label: 'Key', kind: 'text', advanced: true, fixedOnceSaved: true, help: 'Texts use it as {key}.' }] };
const parsed = parseStructuredListLayout({ kind: 'structured-list.v2', item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
  view: { kind: 'timeline', stages: [
    { id: 'asks', title: 'The bot asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list', item: question },
      { path: 'dateKey', label: 'Date', kind: 'select', optionsFrom: { list: 'questions', value: 'key' } }], steps: { list: 'questions' } },
    { id: 'poll', title: 'Poll', fields: [{ path: 'title', label: 'Title', kind: 'template' }] }] } }, ['layout']);
if (!parsed.ok) throw new Error(parsed.reason);
const layout = parsed.layout;
const profile = (): Item => ({ id: 'p', label: 'P', dateKey: 'date', title: '{style} {{#if style == "Travel"}}a{{else}}em{{/if}} {place}', questions: [
  { key: 'style', prompt: 'Tipo?', askWhen: '', choices: [{ id: 'Hike', label: 'Caminhada' }, { id: 'Travel', label: 'Viagem' }] },
  { key: 'date', prompt: 'Quando?', askWhen: '' },
  { key: 'place', prompt: 'Onde?', askWhen: 'style == "Travel"' },
  { key: 'bus', prompt: 'Autocarro em {place}?', askWhen: 'available(place)' }] });
const questions = (item: Item) => item.questions as Item[];

beforeAll(() => vi.stubGlobal('React', React));
afterAll(() => vi.unstubAllGlobals());

it('shows only questions reached by the sample, in conversation order', () => {
  if (layout.view.kind !== 'timeline') throw Error('Expected timeline');
  const variables = [
    { token: 'style', label: 'Type', valueType: 'enum' as const, options: [{ value: 'Hike', label: 'Hike' }, { value: 'Travel', label: 'Travel' }] },
    { token: 'place', label: 'Place' }, { token: 'providerFlag', label: 'Provider flag', valueType: 'boolean' as const }
  ];
  const { stages } = layout.view;
  const tokens = (style: string) => [...sampleQuestions(stages, profile(), variables, { style: { value: style, available: true } })];
  expect(tokens('Hike')).toEqual(['style', 'date']);
  expect(tokens('Travel')).toEqual(['style', 'date', 'place', 'bus']);
});

describe('removing a choice or a question (12-09 safe delete)', () => {
  it('rewrites the texts, then applies the operator\'s choice for a condition that could never hold', () => {
    const item = profile();
    const request = { listPath: ['questions', 0, 'choices'], index: 1, row: (questions(item)[0]!.choices as Item[])[1]!, item: question.fields[2]!.item as never,
      parentRow: questions(item)[0]!, parentItem: question as never };
    const plan = planRemoval(request, layout, item, 0, 'list', 'pt-PT', undefined);
    expect(plan.uses.map((use) => [use.site.field.path, use.alwaysFalse ?? false])).toEqual([['askWhen', true], ['title', false]]);
    const key = capabilityKey(plan.uses[0]!.site.dataPath);
    const kept = applyPlan(item, plan, new Map([[key, 'always']]), layout, 0, 'list');
    expect(kept.title).toBe('{style} em {place}');
    expect(questions(kept).map((row) => [row.key, row.askWhen])).toEqual([['style', ''], ['date', ''], ['place', ''], ['bus', 'available(place)']]);
    expect(questions(kept)[0]!.choices).toEqual([{ id: 'Hike', label: 'Caminhada' }]);
    const dropped = applyPlan(item, plan, new Map([[key, 'remove-row']]), layout, 0, 'list');
    expect(questions(dropped).map((row) => row.key)).toEqual(['style', 'date', 'bus']);
    expect(questions(dropped)[0]!.choices).toEqual([{ id: 'Hike', label: 'Caminhada' }]);
  });

  it('takes a removed question out of texts and conditions, and holds while a select points at it', () => {
    const item = profile();
    const place = planRemoval({ listPath: ['questions'], index: 2, row: questions(item)[2]!, item: question as never, parentRow: item, listName: 'questions' },
      layout, item, 0, 'list', 'pt-PT', undefined);
    expect(place.uses.map((use) => [use.kind, use.site.dataPath.slice(2).join('.')])).toEqual([
      ['text', 'questions.3.prompt'], ['condition', 'questions.3.askWhen'], ['text', 'title']]);
    const next = applyPlan(item, place, new Map(), layout, 0, 'list');
    expect(questions(next).map((row) => row.key)).toEqual(['style', 'date', 'bus']);
    expect(questions(next)[2]).toMatchObject({ prompt: 'Autocarro em ?' });
    expect(next.title).toBe('{style} {{#if style == "Travel"}}a{{else}}em{{/if}} ');
    const date = planRemoval({ listPath: ['questions'], index: 1, row: questions(item)[1]!, item: question as never, parentRow: item, listName: 'questions' },
      layout, item, 0, 'list', 'pt-PT', undefined);
    expect(date.uses.map((use) => use.kind)).toEqual(['select']);
  });

  it('names nested lists by their path from the item', () => {
    const sites = planRemoval({ listPath: ['questions'], index: 0, row: questions(profile())[0]!, item: question as never, parentRow: profile(), listName: 'questions' },
      layout, profile(), 0, 'list', 'pt-PT', undefined).uses;
    expect(rowListPath(sites[0]!.site.rows)).toEqual(['questions']);
  });
});

describe('refused saves read as issues', () => {
  it('uses the server issues, and unwraps an older server\'s JSON message', () => {
    expect(refusedIssues(new ApiError('x', 400, { error: 'x', issues: [{ path: ['a', 0], message: 'Bad' }] }))).toEqual([{ path: ['a', 0], message: 'Bad' }]);
    const wrapped = JSON.stringify([{ path: [], message: JSON.stringify([{ path: ['list', 0, 'title'], message: '"Travel" is not a choice' }]) }]);
    expect(refusedIssues(new ApiError(wrapped, 400, { error: wrapped }))).toEqual([{ path: ['list', 0, 'title'], message: '"Travel" is not a choice' }]);
    expect(refusedIssues(new Error('Plugin is busy'))).toEqual([]);
  });
});

describe('the persistent structured-list save strip', () => {
  it.each([
    { dirty: false, saving: false, failed: false, blocked: false, status: 'All changes saved', disabled: [true, true] },
    { dirty: true, saving: false, failed: false, blocked: false, status: 'Unsaved changes', disabled: [false, false] },
    { dirty: true, saving: true, failed: false, blocked: false, status: 'Saving…', disabled: [true, true] },
    { dirty: true, saving: false, failed: true, blocked: false, status: 'Save failed', disabled: [false, false] },
    { dirty: true, saving: false, failed: false, blocked: true, status: 'Needs attention', disabled: [true, false] }
  ])('keeps status and both actions mounted for $status', ({ status, disabled, ...state }) => {
    const markup = renderToStaticMarkup(<StructuredListSaveStrip {...state} onSave={() => undefined} onDiscard={() => undefined} />);
    const buttons = [...markup.matchAll(/<button\b[^>]*>.*?<\/button>/gu)].map(match => match[0]);
    expect(markup).toContain('class="structured-list-savebar"');
    expect(markup).toMatch(new RegExp(`role="status"[^>]*>${status}<`, 'u'));
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toContain(state.failed ? 'Try again' : 'Save');
    expect(buttons[1]).toContain('Discard changes');
    expect(buttons.map(button => /\bdisabled=""/u.test(button))).toEqual(disabled);
  });
});

describe('previews with the sample event', () => {
  const variables = [{ token: 'style', label: 'Tipo?', valueType: 'enum' as const, options: [{ value: 'Hike', label: 'Caminhada' }, { value: 'Travel', label: 'Viagem' }] },
    { token: 'place', label: 'Onde?', sampleValue: 'Sintra', optional: true }];
  const caps: Capabilities = new Map([[capabilityKey(['list', 0, 'title', '$text']), { path: [], variables, dialect: 'conditional-values-v2' }]]);
  it('renders a poll, a group and a member reply as WhatsApp would show them', () => {
    const item = { ...profile(), options: [{ label: 'Vou' }, { label: 'Não vou' }], multi: true };
    const html = renderToStaticMarkup(<PreviewBlocks source={previewSource(item, ['list', 0], caps, variables, { style: { value: 'Travel', available: true } })}
      blocks={[{ kind: 'poll', question: 'title', options: { list: 'options', label: 'label' }, multiple: 'multi' }, { kind: 'group', name: 'title' }, { kind: 'note', text: 'Profile {label}, date from {dateKey}, {missing}' }]} />);
    expect(html).toContain('Viagem a Sintra');
    expect(html).toContain('Select one or more');
    expect(html).toContain('Não vou');
    expect(html).toContain('15 / 255 characters · WhatsApp poll question');
    expect(html).toContain('15 / 100 characters · WhatsApp group name');
    expect(html).toContain('Profile P, date from date, …');
    const step = renderToStaticMarkup(<PreviewBlocks source={previewSource(questions(item)[0]!, ['list', 0, 'questions', 0], caps, variables, { style: { value: 'Hike', available: true } }, 'style')}
      blocks={[{ kind: 'message', text: 'prompt' }, { kind: 'reply' }]} />);
    expect(step).toContain('Tipo?');
    expect(step).toMatch(/is-member[^>]*>Caminhada/u);
  });

  it('marks a text that cannot be shown instead of hiding it', () => {
    const narrow: Capabilities = new Map([[capabilityKey(['list', 0, 'title', '$text']), { path: [], variables: [{ ...variables[0]!, options: [{ value: 'Hike', label: 'Caminhada' }] }, variables[1]!], dialect: 'conditional-values-v2' }]]);
    const html = renderToStaticMarkup(<PreviewBlocks source={previewSource(profile(), ['list', 0], narrow, variables, {})} blocks={[{ kind: 'group', name: 'title' }]} />);
    expect(html).toContain('structured-preview-invalid');
  });

  it('lets text fields follow the shared sample event', () => {
    const html = renderToStaticMarkup(<TemplateSampleContext.Provider value={{ style: { value: 'Travel', available: true } }}>
      <ValueTemplateBuilder label="Title" value={'{{#if style == "Travel"}}Trip{{else}}Day out{{/if}}'} variables={variables} onChange={() => undefined} />
    </TemplateSampleContext.Provider>);
    expect(html).toContain('>Trip<');
  });
});

describe('settings above, then the conversation and what follows (Core API 0.3.76)', () => {
  const split = parseStructuredListLayout({ kind: 'structured-list.v2', item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
    view: { kind: 'timeline',
      settings: [{ title: 'Profile', fields: [{ path: 'label', label: 'Profile name', kind: 'text' }] }],
      timelines: [
        { id: 'conversation', title: 'The conversation', help: 'In a private chat.', stages: [
          { id: 'asks', title: 'The bot asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list', item: question }], steps: { list: 'questions' } },
          { id: 'summary', title: 'Summary to confirm', help: 'The bot lists the answers.' }] },
        { id: 'lifecycle', title: 'After the event is created', stages: [
          { id: 'poll', title: 'Poll', when: 'When the event is created', fields: [{ path: 'title', label: 'Title', kind: 'template' }] },
          { id: 'card', title: 'Event card', when: 'When the poll closes, {closeHours} h before', visibleWhen: { path: 'cardOn', values: [true] },
            fields: [{ path: 'cardOn', label: 'Card', kind: 'switch' }] }] }] } }, ['layout']);
  if (!split.ok) throw new Error(split.reason);
  const splitLayout = split.layout as typeof split.layout & { view: { kind: 'timeline'; stages: never[] } };
  const context = { builder: {}, endpoints: {}, capabilities: new Map(), issues: new Map(), removeRow: () => undefined, describeCondition: () => undefined } as unknown as StructuredEditorContextValue;
  const draw = (item: Item, stage = 'poll') => renderToStaticMarkup(<StructuredEditorContext.Provider value={context}>
    <TimelineView layout={splitLayout} item={item} itemIndex={0} configPath="list" saved savedItem={item} capabilities={new Map()} variables={[]} sample={{}}
      onSample={() => undefined} issues={[]} selection={{ stage }} onSelect={() => undefined} onChange={() => undefined} onBeforeApply={() => Promise.resolve(true)}
      removeRow={() => undefined} describeCondition={() => undefined} panel={() => null} />
  </StructuredEditorContext.Provider>);

  it('draws settings in place, titled timelines, what starts a stage, and fixed steps that cannot be selected', () => {
    const html = draw({ ...profile(), closeHours: 48, cardOn: false });
    expect(html).toMatch(/structured-settings[\s\S]*Profile name[\s\S]*The conversation[\s\S]*In a private chat[\s\S]*After the event is created/u);
    expect(html).toContain('When the event is created');
    expect(html).toMatch(/is-fixed[\s\S]*Summary to confirm[\s\S]*Built in/u);
    // Its help is all a built-in step says, and it cannot be selected: the help shows without selecting it.
    expect(html).toContain('The bot lists the answers.');
    expect(html).not.toMatch(/<button[^>]*structured-stage-header[^>]*>(?:(?!<\/button>)[\s\S])*Summary to confirm/u);
    // A stage drawn only while its switch is on.
    expect(html).not.toContain('Event card');
    expect(draw({ ...profile(), closeHours: 48, cardOn: true })).toContain('When the poll closes, 48 h before');
  });

  it('edits the first editable stage the operator can see', () => {
    const item = { ...profile(), cardOn: false };
    expect(selectedStage(splitLayout, item, { stage: 'summary' })?.id).toBe('asks');
    expect(selectedStage(splitLayout, item, { stage: 'card' })?.id).toBe('asks');
    expect(selectedStage(splitLayout, { ...item, cardOn: true }, { stage: 'card' })?.id).toBe('card');
  });

  it('shows a value the plugin has no example for as a stand-in, and counts the text without the marks', () => {
    const variables = [{ token: 'creator', label: 'Event creator' }, { token: 'place', label: 'Onde?', sampleValue: 'Sintra' }];
    const caps: Capabilities = new Map([[capabilityKey(['list', 0, 'title', '$text']), { path: [], variables, dialect: 'conditional-values-v2' }]]);
    const html = renderToStaticMarkup(<PreviewBlocks source={previewSource({ title: 'Por {creator} em {place}' }, ['list', 0], caps, variables, {})}
      blocks={[{ kind: 'group', name: 'title' }]} />);
    expect(html).toMatch(/<span>Por <\/span><span[^>]*preview-stand-in[^>]*>Event creator<\/span><span> em Sintra<\/span>/u);
    expect(html).toContain('27 / 100 characters');
    // A value chosen in the sample bar is the operator's, not a stand-in.
    const chosen = renderToStaticMarkup(<PreviewBlocks source={previewSource({ title: 'Por {creator}' }, ['list', 0], caps, variables, { creator: { value: 'Ana', available: true } })}
      blocks={[{ kind: 'group', name: 'title' }]} />);
    expect(chosen).not.toContain('preview-stand-in');
    expect(chosen).toContain('Por Ana');
    const field = renderToStaticMarkup(<ValueTemplateBuilder label="Title" value="Por {creator}" variables={variables} onChange={() => undefined} />);
    expect(field).toMatch(/preview-stand-in[^>]*>Event creator</u);
  });
});

describe('configurable built-in steps and operators\' variables (Core API 0.3.80)', async () => {
  const variableItem = { idPath: 'name', labelPath: 'name', noun: 'Variable', newItem: { name: '', template: '' }, provides: { variable: 'name' },
    fields: [{ path: 'name', label: 'Name', kind: 'text' }, { path: 'source', label: 'From the answer to', kind: 'variable', variableTypes: ['enum'] },
      { path: 'values', label: 'Value for each answer', kind: 'option-values', variablePath: 'source' }] };
  const built = parseStructuredListLayout({ kind: 'structured-list.v2',
    item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {}, variables: { list: 'variables', name: 'name' } },
    view: { kind: 'timeline', settings: [{ title: 'Variables', fields: [{ path: 'variables', label: 'Variables', kind: 'list', item: variableItem }] }],
      timelines: [{ id: 'conversation', title: 'Creating an event', stages: [
        { id: 'type', title: 'What type of event?', provides: ['profileLabel'],
          fields: [{ path: 'eventTypeQuestion.prompt', label: 'Question', kind: 'template', shared: true }], preview: [{ kind: 'message', text: 'eventTypeQuestion.prompt' }] },
        { id: 'summary', title: 'Summary', provides: ['spanKind'] }] }] } }, ['layout']);
  if (!built.ok) throw new Error(built.reason);
  const builtLayout = built.layout as typeof built.layout & { view: { kind: 'timeline'; stages: never[] } };
  const style = { token: 'style', label: 'Activity', valueType: 'enum' as const, options: [{ value: 'Hike', label: 'Caminhada' }, { value: 'Climb', label: 'Escalada' }] };
  const offered = [style, { token: 'profileLabel', label: 'Event type' }, { token: 'spanKind', label: 'Duration type' }];
  const item: Item = { id: 'p', label: 'P', variables: [{ name: 'emoji', source: 'style', values: [{ option: 'Hike', template: '🥾' }] }] };
  const caps: Capabilities = new Map([
    [capabilityKey(['eventTypeQuestion', 'prompt', '$text']), { path: [], variables: [], dialect: 'conditional-values-v2' }],
    [capabilityKey(['list', 0, 'variables', 0, 'source']), { path: [], variables: offered }],
    [capabilityKey(['list', 0, 'variables', 0, 'values']), { path: [], variables: offered }],
    [capabilityKey(['list', 0, 'variables', 0, 'values', 0, 'template', '$text']), { path: [], variables: offered, dialect: 'conditional-values-v2' }]]);
  const draw = (selection: { stage: string }) => renderToStaticMarkup(
    <StructuredEditorContext.Provider value={{ builder: {}, endpoints: {}, capabilities: caps, issues: new Map(), removeRow: () => undefined, describeCondition: () => undefined,
      shared: { values: { eventTypeQuestion: { prompt: 'Que tipo de evento?' } }, noun: 'Profile', owner: () => 'eventTypeQuestion', set: () => undefined } } as unknown as StructuredEditorContextValue}>
        <TimelineView layout={builtLayout} item={item} itemIndex={0} configPath="list" saved savedItem={item} capabilities={caps} variables={offered} sample={{}}
          onSample={() => undefined} issues={[]} selection={selection} onSelect={() => undefined} onChange={() => undefined} onBeforeApply={() => Promise.resolve(true)}
          removeRow={() => undefined} describeCondition={() => undefined} panel={() => null} />
    </StructuredEditorContext.Provider>);

  it('draws a shared question from the settings root, marked shared, and what each built-in step gives', () => {
    const html = draw({ stage: 'type' });
    expect(html).toContain('Shared by all profiles');
    expect(html).toMatch(/structured-stage-body[\s\S]*Que tipo de evento\?/u);
    expect(html).toMatch(/structured-provides[\s\S]*Gives[\s\S]*Event type[\s\S]*\{profileLabel\}/u);
    expect(html).toMatch(/Summary[\s\S]*Built in[\s\S]*Duration type[\s\S]*\{spanKind\}/u);
  });

  it('picks a variable by its label and writes a text for each of its answers', () => {
    const html = draw({ stage: 'type' });
    expect(html).toContain('Activity {style}');
    expect(html).toContain('When Activity is Caminhada');
    expect(html).toContain('When Activity is Escalada');
  });

  it('offers no way to make a variable in a text (USER 12-10: "remove variable creation and edition")', () => {
    expect(draw({ stage: 'type' })).not.toMatch(/New (profile )?variable/u);
  });
});

describe('grouped question inspector', () => {
  it('uses the declared group order, interleaves ordinary fields and drops empty groups', () => {
    const fields = ['outside', 'key', 'ordinary', 'prompt', 'tail'].map(path => ({ path, label: path, kind: 'text' as const }));
    const groups = [{ id: 'question', title: 'Question', fieldPaths: ['prompt'] },
      { id: 'choices', title: 'Choices', fieldPaths: ['choices'] },
      { id: 'advanced', title: 'Advanced', fieldPaths: ['key'], collapsed: true }];
    expect(rowFieldSections(fields, groups).map(s => [s.group?.id, s.fields.map(f => f.path)])).toEqual([
      [undefined, ['outside']], ['question', ['prompt']], [undefined, ['ordinary']], ['advanced', ['key']], [undefined, ['tail']]
    ]);
  });

  it('keeps visible fields reachable, hides choices for text questions and leaves IDs accessible', () => {
    const list = { idPath: 'key', labelPath: 'prompt', noun: 'Question', newItem: {},
      fields: [
        { path: 'prompt', label: 'Prompt', kind: 'template' as const },
        { path: 'source', label: 'Catalog', kind: 'variable' as const, visibleWhen: { path: 'type', values: ['choice'] } },
        { path: 'when', label: 'Ask only when', kind: 'condition' as const },
        { path: 'key', label: 'Answer variable', kind: 'text' as const, advanced: true },
        { path: 'newField', label: 'New field', kind: 'text' as const }
      ],
      editorGroups: [{ label: 'Question', fields: ['prompt'] }, { label: 'Answers', fields: ['source'] },
        { label: 'Rules', fields: ['when'] }, { label: 'Advanced', fields: ['key'] }]
    };
    expect(inspectorGroups(list, { type: 'choice' }).map(g => g.fields.map(f => f.path)))
      .toEqual([['prompt'], ['source'], ['when'], ['key'], ['newField']]);
    expect(inspectorGroups(list, { type: 'text' }).map(g => g.label)).toEqual(['Question', 'Rules', 'Advanced', 'More settings']);
  });
});

describe('built-in steps among the questions (Core API 0.3.82)', async () => {
  const { removeItemRow, fieldSites, locateIssues, sequenceStates } = await import('./model');
  const { structuredSequenceEntries } = await import('../../../../../../../packages/plugin-sdk/src/structured-list');
  const placed = parseStructuredListLayout({ kind: 'structured-list.v2', item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
    view: { kind: 'timeline', timelines: [{ id: 'conversation', title: 'The conversation', stages: [
      { id: 'asks', title: 'The bot asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list', item: { ...question, orderable: true } }],
        steps: { list: 'questions', insertable: true, builtIns: { orderPath: 'order', entries: [
          { id: 'length', stage: 'length' }, { id: 'end', stage: 'end', condition: 'isMultiDay == true' },
          { id: 'summary', stage: 'summary', fixed: true }, { id: 'publication', stage: 'publication', passesFixed: true }] } } },
      { id: 'length', title: 'Day trip or several days', provides: ['isMultiDay'], fields: [{ path: 'span.prompt', label: 'Question', kind: 'template' }] },
      { id: 'end', title: 'Last day and end time', fields: [{ path: 'end.datePrompt', label: 'Question', kind: 'template' }] },
      { id: 'summary', title: 'Summary to confirm', fields: [{ path: 'confirm.template', label: 'Summary', kind: 'template' }] },
      { id: 'publication', title: 'Poll or group now', fields: [{ path: 'publication.pollPrompt', label: 'Question', kind: 'template' }] }] }] } }, ['layout']);
  if (!placed.ok) throw new Error(placed.reason);
  const placedLayout = placed.layout as typeof placed.layout & { view: { kind: 'timeline'; stages: never[] } };
  const context = { builder: {}, endpoints: {}, capabilities: new Map(), issues: new Map(), removeRow: () => undefined, describeCondition: () => undefined } as unknown as StructuredEditorContextValue;
  const item = (): Item => ({ ...profile(), order: ['*', 'length', '*', '*', 'end', '*', 'summary', 'publication'] });
  const draw = (value: Item, selection: { stage: string; step?: number }, sample = {}) => renderToStaticMarkup(<StructuredEditorContext.Provider value={context}>
    <TimelineView layout={placedLayout} item={value} itemIndex={0} configPath="list" saved savedItem={value} capabilities={new Map()}
      variables={[{ token: 'isMultiDay', label: 'Several days', valueType: 'boolean' }]} sample={sample}
      onSample={() => undefined} issues={[]} selection={selection} onSelect={() => undefined} onChange={() => undefined} onBeforeApply={() => Promise.resolve(true)}
      removeRow={() => undefined} describeCondition={() => undefined} panel={() => null} />
  </StructuredEditorContext.Provider>);
  const titles = (html: string) => [...html.matchAll(/structured-stage-title">([^<]*)<|structured-step-number">(\d+)</gu)].map((match) => match[1] ?? `#${match[2]}`);

  it('copies a question immediately before the next built-in with its own key and independent choices', () => {
    const original = item();
    const stage = placedLayout.view.stages[0]!;
    const duplicate = duplicateTimelineRow(stage, original, 0, ['style-copy'])!;
    const [source, copy] = questions(duplicate.item);
    expect(duplicate.rowIndex).toBe(1);
    expect(copy).toEqual({ ...source, key: 'style-copy-2' });
    expect(copy!.choices).not.toBe(source!.choices);
    expect(duplicate.item.order).toEqual(['*', '*', 'length', '*', '*', 'end', '*', 'summary', 'publication']);
    expect(duplicateTimelineRow(stage, original, 1, [])).toBeUndefined();
    const cards = draw(original, { stage: 'asks' });
    expect(cards.match(/aria-label="Copy question \d+"/gu)).toHaveLength(4);
    expect(cards.match(/aria-label="Delete question \d+"/gu)).toHaveLength(4);
    expect(cards).not.toContain('Delete Summary to confirm');
  });

  it('keeps earlier choices during a draft refresh and drops records downstream of a changed answer', () => {
    const original = item();
    const edited = structuredClone(original);
    questions(edited)[3]!.askWhen = 'available(place)';
    const expected = questions(original).slice(0, 3).map(row => row.key);
    // Removing a later row changes its order slot, never the scope of the earlier questions.
    const shortened = removeItemRow(edited, placedLayout, ['questions'], 3);
    expect([...unchangedTimelineAnswers(placedLayout, original, shortened, {}, {})]).toEqual(expected);
    expect([...unchangedTimelineAnswers(placedLayout, original, original, { style:'rock' }, { style:'gym' })]).toEqual(['style']);
    const rule = renderToStaticMarkup(<ConditionField label="Ask only when" value={'region == "nuts:PT11"'}
      pendingAnswers={[{ token:'region', label:'Which subdivision?', valueType:'enum', options:[{value:'nuts:PT11',label:'Norte'}] }]} onChange={() => {}} />);
    expect(rule).toContain('Norte');
    expect(rule).toContain('Condition field');
    expect(rule).not.toContain('<textarea');
    expect(renderToStaticMarkup(<ConditionField label="Ask only when" value={'region == "nuts:PT11"'} pendingAnswers={[]} onChange={() => {}} />))
      .toContain('Loading rule fields');
  });

  it('draws each built-in step where the order puts it, once, among the questions', () => {
    const html = draw(item(), { stage: 'asks' });
    expect(titles(html)).toEqual(['The bot asks', '#1', 'Day trip or several days', '#2', '#3', 'Last day and end time', '#4', 'Summary to confirm', 'Poll or group now']);
    expect(html).toMatch(/is-placed[\s\S]*Built in/u);
    // The plugin's rule for a built-in step, and the sample event skipping it.
    expect(html).toMatch(/is-placed[\s\S]*Last day and end time[\s\S]*is-built-in[^>]*>[\s\S]*Only when Several days is true/u);
    expect(draw(item(), { stage: 'asks' }, { isMultiDay: { value: false, available: true } })).toMatch(/is-placed is-skipped[\s\S]*Last day and end time/u);
    // "Add question" sits after the last question; "here" wherever else a question may go, never after the summary.
    expect(html.match(/Add question here/gu)).toHaveLength(6);
    expect(html.match(/>Add question</gu)).toHaveLength(1);
    expect(html).toMatch(/Add question<\/button>[\s\S]*Summary to confirm/u);
  });

  it('moves steps with arrows on their cards in the list (USER 12-10), not in the editing panel', () => {
    const html = draw(item(), { stage: 'asks', step: 1 });
    // Every question and every movable built-in step has its arrows; the fixed summary has none.
    for (const label of ['question 1', 'question 2', 'question 3', 'question 4', 'Day trip or several days', 'Last day and end time', 'Poll or group now']) {
      expect(html).toContain(`aria-label="Move ${label} up"`);
      expect(html).toContain(`aria-label="Move ${label} down"`);
    }
    expect(html).not.toContain('aria-label="Move Summary to confirm');
    // The arrows sit in the list; the editing panel has none.
    const panel = html.slice(html.indexOf('structured-timeline-editor'));
    expect(panel).not.toContain('aria-label="Move');
    const lengthSelected = draw(item(), { stage: 'length' });
    expect(lengthSelected.slice(lengthSelected.indexOf('structured-timeline-editor'))).not.toContain('aria-label="Move');
    // The first entry can't go up; a question just above the summary can't go below it.
    // One button tag, whatever the order of its attributes.
    const disabledButton = (label: string) => new RegExp(`<button(?=[^>]*aria-label="${label}")(?=[^>]*\\sdisabled="")[^>]*>`, 'u');
    expect(html).toMatch(disabledButton('Move question 1 up'));
    expect(html).toMatch(disabledButton('Move question 4 down'));
    expect(html).not.toMatch(disabledButton('Move question 4 up'));
  });

  it("shows a question's answer variable at the top of its editor and on its card (USER 12-10)", () => {
    const html = draw(item(), { stage: 'asks', step: 1 });
    const panel = html.slice(html.indexOf('class="structured-timeline-editor"'));
    const key = String(((item().questions as Item[])[1]!).key);
    // At the top of the editor, before the prompt, out of Advanced, once.
    expect(panel).toMatch(new RegExp(`structured-row-variable[\\s\\S]*Answer variable[\\s\\S]*value="${key}"[\\s\\S]*Prompt`, 'u'));
    expect(panel.match(/>Key</gu)).toBeNull();
    expect(panel.match(/>Answer variable</gu)).toHaveLength(1);
    // Every question card says what it gives.
    const list = html.slice(0, html.indexOf('class="structured-timeline-editor"'));
    for (const row of item().questions as Item[]) expect(list).toContain(`{${String(row.key)}}</small>`);
    expect(list).toMatch(/structured-step[\s\S]*?Gives/u);
  });

  it('moves an entry one place: rows swap, a built-in step changes the order, the summary is passed only where allowed', () => {
    const stage = (placedLayout.view.stages as never[])[0]!;
    // Question 1 down crosses the length step: only the order changes; the question stays first in its list.
    const crossed = moveSequenceEntry(stage, item(), 0, 1)!;
    expect(crossed.item.order).toEqual(['length', '*', '*', '*', 'end', '*', 'summary', 'publication']);
    expect(crossed.rowIndex).toBeUndefined();
    expect((crossed.item.questions as Item[]).map((row) => row.key)).toEqual((item().questions as Item[]).map((row) => row.key));
    // Question 2 down swaps with question 3, the order list unchanged.
    const swapped = moveSequenceEntry(stage, item(), 2, 1)!;
    expect(swapped.rowIndex).toBe(2);
    const keys = (item().questions as Item[]).map((row) => row.key);
    expect((swapped.item.questions as Item[]).map((row) => row.key)).toEqual([keys[0], keys[2], keys[1], keys[3]]);
    expect(swapped.item.order).toEqual(item().order);
    // "Poll or group now" may pass the summary; a question may not; the first entry can't go up.
    expect(moveSequenceEntry(stage, item(), 7, -1)!.item.order).toEqual(['*', 'length', '*', '*', 'end', '*', 'publication', 'summary']);
    expect(moveSequenceEntry(stage, item(), 5, 1)).toBeUndefined();
    expect(moveSequenceEntry(stage, item(), 0, -1)).toBeUndefined();
  });

  it('on a phone, opens the editor right under the selected question, with the arrows always on the cards', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) });
    try {
      const html = draw(item(), { stage: 'asks', step: 0 });
      expect(html).not.toContain('class="structured-timeline-editor"');
      // The inline editor follows question 1's card, before the next entry (the length step).
      expect(html).toMatch(/structured-step is-selected[\s\S]*?structured-timeline-inline-editor[\s\S]*Day trip or several days/u);
      expect(html.match(/structured-timeline-inline-editor/gu)).toHaveLength(1);
      expect(html).toContain('aria-label="Move question 1 down"');
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps the order whole when a question is removed, and places an order issue on the steps stage', () => {
    const next = removeItemRow(item(), placedLayout, ['questions'], 1);
    expect(next.order).toEqual(['*', 'length', '*', 'end', '*', 'summary', 'publication']);
    expect((next.questions as Item[]).map((row) => row.key)).toEqual(['style', 'place', 'bus']);
    expect(fieldSites(placedLayout, item(), 0, 'list').find((site) => site.field.path === 'order')).toMatchObject({ group: 'asks', step: undefined });
    expect(locateIssues([{ path: ['list', 0, 'order'], message: 'The end comes after the date question.' }], placedLayout, [item()], 'list')[0]?.site)
      .toMatchObject({ group: 'asks', step: undefined });
  });

  it('lets a skipped built-in step take back what it gives from the steps after it', () => {
    const value = item();
    const entries = structuredSequenceEntries(value.order as string[], (placedLayout.view.stages as Array<{ steps?: { builtIns?: StructuredStepBuiltIns } }>)[0]!.steps!.builtIns!);
    const rows = (value.questions as Item[]).map((row, index) => index === 3 ? { ...row, askWhen: 'isMultiDay == true' } : row);
    const states = sequenceStates(rows, question as never, [{ token: 'isMultiDay', label: 'Several days', valueType: 'boolean' }],
      { isMultiDay: { value: true, available: true } }, () => [],
      { entries: entries.map((entry) => entry.kind === 'builtIn' && entry.id === 'length' ? { ...entry, builtIn: { ...entry.builtIn, condition: 'false == true' } } : entry),
        provides: (id) => id === 'length' ? ['isMultiDay'] : [] });
    expect(states.builtIns.get('length')).toMatchObject({ skipped: true });
    // The length was skipped, so "several days" is unknown for the last question: its condition does not hold.
    expect(states.rows[3]).toMatchObject({ skipped: true });
  });
});

it('shows remaining answer names, a named jump and one shared destination in a walkthrough', () => {
  vi.stubGlobal('React', React);
  if(layout.view.kind!=='timeline')throw Error('Missing timeline');
  const copy=structuredClone(layout) as typeof layout & {view:{kind:'timeline'}};
  const stage=copy.view.stages[0]!;
  stage.steps={list:'questions',branches:{path:'paths',rowPath:'arm'}};
  const item=profile();
  item.flowTools={choices:'choices',choiceLabel:'label',jump:'next',routes:'routes',review:'review'};
  item.paths=[{id:'choice',on:'style',arms:[{id:'hike',values:['Caminhada']}],otherwise:{id:'rest'}}];
  Object.assign(questions(item)[1]!,{arm:'hike',next:'bus'});
  Object.assign(questions(item)[2]!,{arm:'rest'});
  const context={builder:{},endpoints:{},capabilities:new Map(),issues:new Map(),removeRow:()=>undefined,describeCondition:()=>undefined} as unknown as StructuredEditorContextValue;
  const html=renderToStaticMarkup(<StructuredEditorContext.Provider value={context}>
    <TimelineView layout={copy} item={item} itemIndex={0} configPath="list" saved savedItem={item} capabilities={new Map()} variables={[]} sample={{}}
      onSample={()=>undefined} issues={[]} selection={{stage:'poll'}} onSelect={()=>undefined} onChange={()=>undefined}
      onBeforeApply={()=>Promise.resolve(true)} removeRow={()=>undefined} describeCondition={()=>undefined} panel={()=>null}/>
  </StructuredEditorContext.Provider>);
  expect(html).toContain('Otherwise · Viagem');
  expect(html).toContain('Go to Autocarro');
  expect(html.match(/data-step-position=/g)).toHaveLength(4);
});
