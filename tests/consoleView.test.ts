import { describe, expect, it } from 'vitest';
import { CONSOLE_VIEW_LIMITS, consoleViewActionNotice, consoleViewActionUrl, parseConsoleView } from '../packages/plugin-sdk/src/console-view';
import { cellText, tableFits, TIME_24H } from '../src/platform/operatorConsole/client/src/builders/GenericConsoleView';

it('renders release references only as absolute HTTPS links without credentials', () => {
  function link(href: string) {
    return parseConsoleView({ kind: 'console-view.v1', title: 'Sources', blocks: [{ type: 'link', text: 'Release notes', href }] }, []);
  }
  expect(link('https://github.com/example/project/releases/tag/v1').ok).toBe(true);
  for (const href of ['javascript:alert(1)', '/releases', 'http://example.test', 'https://name:secret@example.test']) {
    expect(link(href).ok).toBe(false);
  }
});

const endpoints = ['state', 'terminate', 'save'];
const view = {
  kind: 'console-view.v1', title: 'Events',
  blocks: [
    { type: 'heading', text: 'Upcoming' },
    { type: 'stats', items: [{ label: 'Open', value: 3, tone: 'success' }, { label: 'Window', value: '09:00–21:00' }] },
    { type: 'table', columns: [{ key: 'title', label: 'Event' }, { key: 'members', label: 'Going' }],
      rows: [{ id: 'e1', cells: { title: 'Sintra', members: 7 }, actions: [{ label: 'End', endpoint: 'terminate', params: { eventId: 'e1' },
        confirm: { title: 'End the event?' }, tone: 'danger' }] }] },
    { type: 'form', id: 'hours', fields: [{ key: 'from', label: 'From', kind: 'text', value: '09:00', required: true },
      { key: 'on', label: 'Enabled', kind: 'switch', value: true }, { key: 'mode', label: 'Mode', kind: 'select', value: 'a', options: [{ value: 'a', label: 'A' }] }],
      submit: { label: 'Save', endpoint: 'save', tone: 'primary' } },
    { type: 'alert', tone: 'warning', title: 'Calendar disconnected' }
  ]
};

describe('console-view.v1', () => {
  it('accepts a view that only acts through the panel endpoints', () => {
    const parsed = parseConsoleView(view, endpoints);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.view.blocks.map(block => block.type)).toEqual(['heading', 'stats', 'table', 'form', 'alert']);
  });

  it('refuses an action on an endpoint the panel did not declare', () => {
    const bad = { ...view, blocks: [{ type: 'actions', items: [{ label: 'Leak', endpoint: 'elsewhere' }] }] };
    expect(parseConsoleView(bad, endpoints)).toEqual({ ok: false, reason: expect.stringContaining("not one of the panel's endpoints") });
  });

  it('refuses unknown blocks, cells outside the columns, oversized lists and markup-free gaps', () => {
    expect(parseConsoleView({ ...view, blocks: [{ type: 'html', html: '<script>' }] }, endpoints).ok).toBe(false);
    expect(parseConsoleView({ ...view, blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [{ id: 'r', cells: { b: 1 } }] }] }, endpoints).ok).toBe(false);
    expect(parseConsoleView({ ...view, blocks: Array.from({ length: CONSOLE_VIEW_LIMITS.blocks + 1 }, () => ({ type: 'heading', text: 'x' })) }, endpoints).ok).toBe(false);
    expect(parseConsoleView({ kind: 'console-view.v2', blocks: [] }, endpoints).ok).toBe(false);
    expect(parseConsoleView({ ...view, blocks: [{ type: 'form', id: 'f', fields: [{ key: 'k', label: 'K', kind: 'select' }], submit: { label: 'S', endpoint: 'save' } }] }, endpoints).ok).toBe(false);
  });

  it('fills an action URL from the console context and its own params, and refuses unfilled placeholders', () => {
    const template = '/api/v1/plugins/vendor.events/:scopeId/operations/terminate?eventId=:eventId';
    expect(consoleViewActionUrl(template, { scopeId: 'scope 1' }, { eventId: 'e/1' }))
      .toBe('/api/v1/plugins/vendor.events/scope%201/operations/terminate?eventId=e%2F1');
    expect(() => consoleViewActionUrl(template, { scopeId: 's' })).toThrow('unfilled placeholder');
  });

  it('accepts weekday lists and local times, and refuses malformed ones', () => {
    const form = (fields: unknown[]) => ({ kind: 'console-view.v1', blocks: [{ type: 'form', id: 'w', fields, submit: { label: 'Add', endpoint: 'save' } }] });
    const days = { key: 'days', label: 'Days', kind: 'multiselect', value: ['1', '5'], options: [{ value: '1', label: 'Mon' }, { value: '5', label: 'Fri' }] };
    expect(parseConsoleView(form([days, { key: 'opens', label: 'Opens', kind: 'time', value: '09:30' }]), endpoints).ok).toBe(true);
    expect(parseConsoleView(form([{ ...days, value: 'Mon' }]), endpoints).ok).toBe(false);
    expect(parseConsoleView(form([{ key: 'opens', label: 'Opens', kind: 'time', value: '25:00' }]), endpoints).ok).toBe(false);
  });

  it('limits a structured editor to declared panel operations', () => {
    const block = { type: 'structured-list', id: 'editor', item: { id: 'p' }, layout: {},
      submit: { label: 'Save draft', endpoint: 'save' }, draftCapabilities: 'preview' };
    const parse = (patch: Partial<typeof block>, keys = [...endpoints, 'preview']) =>
      parseConsoleView({ ...view, blocks: [{ ...block, ...patch }] }, keys);
    expect(parse({}).ok).toBe(true);
    expect(parse({}, endpoints).ok).toBe(false);
    expect(parse({ submit: { label: 'Save draft', endpoint: 'state' } }).ok).toBe(false);
  });

  it('accepts visual conversation routing with distinct answer and destination values', () => {
    const routing = { choices: ['Indoors', 'Outdoors'], destinations: [{ value: 'review', label: 'Review' }] };
    const parse = (patch: object) => parseConsoleView({ ...view, blocks: [{ type: 'form', id: 'routes',
      fields: [{ kind: 'workflow', key: 'program', label: 'Routes', routing, ...patch }],
      submit: { endpoint: 'save', label: 'Save routes' } }] }, endpoints);
    expect(parse({}).ok).toBe(true);
    expect(parse({ catalog: 'state' }).ok).toBe(false);
    expect(parse({ routing: { ...routing, choices: ['Indoors', 'Indoors'] } }).ok).toBe(false);
    expect(parse({ routing: { ...routing, destinations: [] } }).ok).toBe(false);
  });

  it('lets a button ask for choices in a dialog, checked like form fields, but not a form submit', () => {
    const button = (extra: object) => ({ kind: 'console-view.v1', blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }],
      rows: [{ id: 'r', cells: { a: 'x' }, actions: [{ label: 'End', endpoint: 'terminate', params: { eventId: 'r' }, ...extra }] }] }] });
    const fields = [{ key: 'calendar', label: 'Calendar', kind: 'select', required: true, options: [{ value: 'hidden', label: 'Remove' }] }];
    const parsed = parseConsoleView(button({ fields }), endpoints);
    expect(parsed.ok && parsed.view.blocks[0]).toMatchObject({ rows: [{ actions: [{ label: 'End', params: { eventId: 'r' }, fields }] }] });
    expect(parseConsoleView(button({ fields: [{ ...fields[0], options: [] }] }), endpoints).ok).toBe(false);
    expect(parseConsoleView({ kind: 'console-view.v1', blocks: [{ type: 'form', id: 'f', fields, submit: { label: 'Save', endpoint: 'save', fields } }] }, endpoints))
      .toEqual({ ok: false, reason: expect.stringContaining('only for buttons') });
  });

  it('turns a table into cards where its columns and buttons would not fit', () => {
    expect(tableFits(604, 8, true)).toBe(false);
    expect(tableFits(1200, 8, true)).toBe(true);
    expect(tableFits(604, 2, true)).toBe(true);
    expect(tableFits(604, 6, false)).toBe(false);
  });

  it('shows empty and boolean cells as text', () => {
    expect([cellText(null), cellText(undefined), cellText(true), cellText(false), cellText(3)]).toEqual(['—', '—', 'Yes', 'No', '3']);
  });

  it('accepts only 24-hour HH:MM in time fields', () => {
    expect(['00:00', '09:30', '12:00', '23:59'].every(value => TIME_24H.test(value))).toBe(true);
    expect(['9:30', '24:00', '12:60', '11:00 PM', '12h00'].some(value => TIME_24H.test(value))).toBe(false);
  });

  it('accepts workflow fields on a catalog endpoint and visibleWhen on another field (Core API 0.3.49)', () => {
    const form = (fields: unknown[]) => ({ kind: 'console-view.v1', blocks: [{ type: 'form', id: 'preset', fields, submit: { label: 'Save', endpoint: 'save' } }] });
    const kind = { key: 'kind', label: 'Closing', kind: 'select', value: 'duration', options: [{ value: 'duration', label: 'Duration' }, { value: 'manual', label: 'Manual' }] };
    const ok = parseConsoleView(form([kind, { key: 'minutes', label: 'Minutes', kind: 'number', value: 60, visibleWhen: { field: 'kind', values: ['duration'] } },
      { key: 'outcome', label: 'Result actions', kind: 'workflow', catalog: 'actions', value: { version: 1, nodes: [] } }]), [...endpoints, 'actions']);
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.view.blocks[0]?.type === 'form') expect(ok.view.blocks[0].fields.map(field => [field.key, field.visibleWhen?.field, field.catalog]))
      .toEqual([['kind', undefined, undefined], ['minutes', 'kind', undefined], ['outcome', undefined, 'actions']]);
    expect(parseConsoleView(form([{ key: 'outcome', label: 'Result actions', kind: 'workflow', catalog: 'elsewhere' }]), endpoints))
      .toEqual({ ok: false, reason: expect.stringContaining("catalog must be one of the panel's endpoints") });
    expect(parseConsoleView(form([{ key: 'outcome', label: 'Result actions', kind: 'workflow', catalog: 'save', value: 'text' }]), endpoints).ok).toBe(false);
    expect(parseConsoleView(form([{ ...kind, catalog: 'save' }]), endpoints)).toEqual({ ok: false, reason: expect.stringContaining('only for workflow fields') });
    expect(parseConsoleView(form([kind, { key: 'minutes', label: 'Minutes', kind: 'number', visibleWhen: { field: 'missing', values: ['x'] } }]), endpoints))
      .toEqual({ ok: false, reason: expect.stringContaining('must be another field of this form') });
  });

  it('accepts searchable selects with declared lookups and earlier dependencies', () => {
    const form = (fields: unknown[]) => ({ kind: 'console-view.v1', blocks: [{ type: 'form', id: 'adoption', fields,
      submit: { label: 'Save', endpoint: 'save' } }] });
    const country = { key: 'country', label: 'Country', kind: 'select', lookup: { endpoint: 'choices', params: { question: 'country' } } };
    const region = { key: 'region', label: 'Region', kind: 'select', lookup: { endpoint: 'choices', dependsOn: ['country'] } };
    const declared = [...endpoints, 'choices'];
    const parsed = parseConsoleView(form([country, region]), declared);
    expect(parsed.ok && parsed.view.blocks[0]).toMatchObject({ fields: [country, region] });
    expect(parseConsoleView(form([region, country]), declared).ok).toBe(false);
    expect(parseConsoleView(form([country, region]), endpoints).ok).toBe(false);
    expect(parseConsoleView(form([{ ...country, kind: 'text' }]), declared).ok).toBe(false);
  });

  it('accepts calendar dates and reads action notices (Core API 0.3.50)', () => {
    const form = (value: unknown) => ({ kind: 'console-view.v1', blocks: [{ type: 'form', id: 'replay',
      fields: [{ key: 'since', label: 'Since', kind: 'date', ...(value === undefined ? {} : { value }) }], submit: { label: 'Fetch', endpoint: 'save' } }] });
    expect(parseConsoleView(form('2026-12-01'), endpoints).ok).toBe(true);
    expect(parseConsoleView(form(undefined), endpoints).ok).toBe(true);
    expect(parseConsoleView(form('01/12/2026'), endpoints)).toEqual({ ok: false, reason: expect.stringContaining('YYYY-MM-DD') });
    expect(parseConsoleView(form('2026-13-01'), endpoints).ok).toBe(false);
    expect(consoleViewActionNotice({ notice: 'Text 120 KB, HTML 300 KB' })).toEqual({ text: 'Text 120 KB, HTML 300 KB', tone: 'success' });
    expect(consoleViewActionNotice({ notice: { text: 'Too large for WhatsApp', tone: 'warning' } })).toEqual({ text: 'Too large for WhatsApp', tone: 'warning' });
    expect(consoleViewActionNotice({ notice: { text: 'x', tone: 'error' } })).toEqual({ text: 'x', tone: 'success' });
    for (const none of [undefined, null, [], { changed: true }, { notice: '' }, { notice: 'x'.repeat(CONSOLE_VIEW_LIMITS.text + 1) }]) {
      expect(consoleViewActionNotice(none)).toBeUndefined();
    }
  });
});
