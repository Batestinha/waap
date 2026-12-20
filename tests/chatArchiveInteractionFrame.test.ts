import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT } from '../src/platform/chatArchive/chatArchiveHtmlEnhancement';
import { CHAT_ARCHIVE_INTERACTION_FRAME_SCRIPT } from '../src/platform/chatArchive/chatArchiveInteractionFrame';

class Element {
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  className = '';
  classList = { toggle: vi.fn() };
  children: Element[] = [];
  handlers = new Map<string, (event: unknown) => void>();
  inert = false;
  top = 0;
  row?: Element;
  parent?: Element;
  constructor(readonly kind: string) {}
  append(node: Element) { node.parent = this; this.children.push(node); }
  prepend(node: Element) { node.parent = this; this.children.unshift(node); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  hasAttribute(name: string) { return name === 'data-archive-deleted' && this.dataset.archiveDeleted !== undefined; }
  addEventListener(name: string, callback: (event: unknown) => void) { this.handlers.set(name, callback); }
  querySelector(selector: string): Element | undefined {
    return this.children.find(child => selector.includes(child.kind) || selector === '.' + child.className
      || (selector === '[data-archive-poll-closed="false"]' && child.dataset.archivePollClosed === 'false'))
      ?? this.children.map(child => child.querySelector(selector)).find(Boolean);
  }
  querySelectorAll(_selector?: string): Element[] { return []; }
  get firstElementChild() { return this.children[0]; }
  dispatchEvent(event: Event) { this.handlers.get(event.type)?.(event); }
  closest(selector: string) {
    if (selector === '.archive-timeline-entry') return this.row;
    if (selector === '.message-row') return this.row?.querySelector(selector);
    return undefined;
  }
  focus = vi.fn();
  matches() { return this.kind === '.archive-timeline-entry'; }
  get isConnected() { return true; }
  getBoundingClientRect() { return { top: this.top }; }
}

function row(id: string, kind = 'chat', own = false) {
  const entry = new Element('.archive-timeline-entry');
  const messageRow = new Element('.message-row');
  const bubble = new Element('.message');
  entry.dataset = { archiveMessageId: id, archiveMessageKind: 'message', archiveMessageType: kind,
    archiveSpeaker: own ? 'own' : 'alice' };
  entry.row = entry;
  entry.append(messageRow);
  messageRow.append(bubble);
  return entry;
}

function fixture(entries: Element[], embedded = true) {
  const root = new Element('html');
  const body = new Element('body');
  const window = new Element('window');
  const postMessage = vi.fn();
  const document = Object.assign(new Element('document'), {
    createElement: (kind: string) => new Element(kind), body, activeElement: undefined
  });
  const click = (entry: Element, shiftKey = false) => document.handlers.get('click')?.({
    target: entry, shiftKey, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn()
  });
  const key = (symbol: string, target?: Element) => document.handlers.get('keydown')?.({
    key: symbol, target, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn()
  });
  const context = {
    root, document, embedded, entries, Element, Event, window: Object.assign(window, { parent: { postMessage } }),
    pageRoot: { querySelectorAll: () => entries }, mediaPanel: new Element('section'),
    archiveChannel: 'topomare.archive', initialPositionPending: false, openingScroll: false, innerHeight: 700,
    state: { view: 'messages', start: 'oldest' },
    requestAnimationFrame: (callback: () => void) => callback()
  };
  const interaction = runInNewContext(CHAT_ARCHIVE_INTERACTION_FRAME_SCRIPT + '\ninteraction;', context);
  const pointer = (kind: 'pointerdown' | 'pointerup', entry: Element) => (kind === 'pointerdown' ? document : window)
    .handlers.get(kind)?.({ target: entry, pointerId: 1 });
  return { interaction, postMessage, click, key, pointer, scroll: () => window.handlers.get('scroll')?.({}) };
}

describe('archive interaction frame', () => {
  it('parses as a CSP-hashed script and avoids HTML injection sinks', () => {
    expect(() => new Function(CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT)).not.toThrow();
    expect(CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|<\/(?:script|body)/iu);
  });

  it('requires a capability and validates command types before entering selection', () => {
    const entry = row('a');
    const { interaction, postMessage, click, key } = fixture([entry]);
    interaction.configure({});
    interaction.receive({ type: 'set-selection', active: true, messageId: 'a' });
    const refresh = vi.fn();
    for (const type of ['operator-reaction', 'operator-refresh-row', 'operator-message-deleted', 'operator-poll-accepted', 'operator-jump-message']) {
      expect(interaction.receive({ type, messageId: 'a', emoji: '👍', optionIds: ['a'], html: '<div />' }, refresh)).toBe(false);
    }
    expect(refresh).not.toHaveBeenCalled();
    expect(entry.dataset.archiveDeleted).toBeUndefined();
    click(entry);
    key('Escape');
    expect(entry.querySelector('.archive-select-message')).toBeUndefined();
    expect(postMessage).not.toHaveBeenCalled();
    interaction.configure({ selection: true });
    expect(interaction.receive({ type: 'set-selection', active: 'true', messageId: 'a' })).toBe(false);
    expect(interaction.receive({ type: 'set-selection', active: true, messageId: '../a' })).toBe(false);
    expect(interaction.receive({ type: 'poll-vote-result', messageId: 'a' })).toBe(false);
  });

  it('retains selection by id through inserts and replacements, then drops a deleted message', () => {
    const entries = [row('a'), row('b', 'image', true), row('c')];
    const { interaction, postMessage, click, key } = fixture(entries);
    interaction.configure({ selection: true });
    interaction.receive({ type: 'set-selection', active: true, messageId: 'a' });
    click(entries[2]!, true);
    expect(postMessage).toHaveBeenLastCalledWith({
      channel: 'topomare.archive', version: 1, type: 'selection-change', active: true,
      items: [{ messageId: 'a', kind: 'chat', own: false }, { messageId: 'b', kind: 'image', own: true },
        { messageId: 'c', kind: 'chat', own: false }]
    }, '*');
    entries[1] = row('b', 'image', true);
    const earlier = row('earlier');
    entries.unshift(earlier);
    interaction.enhance(entries[2]);
    interaction.enhance(earlier);
    interaction.reconcileSelection();
    expect(entries[2]!.querySelector('.archive-select-message')?.attributes.get('aria-pressed')).toBe('true');
    const deletion = row('notice', 'message_deleted');
    deletion.dataset.archiveDeletedMessage = 'b';
    entries.push(deletion);
    interaction.reconcileSelection();
    expect(postMessage.mock.lastCall?.[0].items.map((item: { messageId: string }) => item.messageId)).toEqual(['a', 'c']);
    key(' ', earlier);
    expect(postMessage.mock.lastCall?.[0].items.map((item: { messageId: string }) => item.messageId)).toEqual(['earlier', 'a', 'c']);
    key('Escape');
    expect(postMessage.mock.lastCall?.[0]).toMatchObject({ active: false, items: [] });
  });

  it('sends an open poll choice once and restores the current vote on a failed result', () => {
    const entry = row('poll', 'poll');
    const card = new Element('.object-card');
    card.dataset.archivePollMax = '1';
    card.dataset.archivePollClosed = 'false';
    const options = ['one', 'two'].map((id, index) => {
      const option = new Element('.object-option');
      option.dataset.archivePollOptionKey = id;
      option.dataset.archivePollSelected = String(index === 0);
      option.append(new Element('span'));
      card.append(option);
      return option;
    });
    card.querySelectorAll = () => options;
    entry.querySelector('.message')!.append(card);
    const { interaction, postMessage } = fixture([entry]);
    interaction.configure({});
    expect(card.querySelector('.archive-poll-submit')).toBeUndefined();
    interaction.configure({ poll: true });
    const first = options[0]!.querySelector('input') as Element & { checked: boolean; type: string };
    const second = options[1]!.querySelector('input') as typeof first;
    const submit = card.querySelector('.archive-poll-submit') as Element & { hidden: boolean; disabled: boolean; textContent: string };
    expect(first.type).toBe('radio');
    expect(first.checked).toBe(true);
    expect(submit.hidden).toBe(true);
    first.checked = false;
    second.checked = true;
    card.handlers.get('change')?.({});
    expect(submit.textContent).toBe('Change vote');
    submit.handlers.get('click')?.({});
    submit.handlers.get('click')?.({});
    expect(submit.disabled).toBe(true);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: 'topomare.archive', version: 1, type: 'vote-poll', messageId: 'poll', optionIds: ['two']
    }, '*');
    expect(interaction.receive({ type: 'poll-vote-result', messageId: 'other' })).toBe(false);
    expect(interaction.receive({ type: 'poll-vote-result', messageId: 'poll' })).toBe(true);
    expect(first.checked).toBe(true);
    expect(second.checked).toBe(false);
    expect(submit.hidden).toBe(true);
  });

  it('caps the range at 100 and only sends one earlier request per enabled period', () => {
    const entries = Array.from({ length: 102 }, (_, index) => row(String(index)));
    const { interaction, postMessage, click, pointer, scroll } = fixture(entries);
    interaction.configure({ selection: true });
    interaction.receive({ type: 'set-selection', active: true, messageId: '0' });
    click(entries.at(-1)!, true);
    expect(postMessage.mock.lastCall?.[0].items).toHaveLength(100);
    scroll();
    expect(postMessage).toHaveBeenCalledTimes(2);
    interaction.receive({ type: 'earlier-availability', enabled: true });
    pointer('pointerdown', entries[0]!);
    scroll();
    expect(postMessage).toHaveBeenCalledTimes(2);
    pointer('pointerup', entries[0]!);
    scroll();
    scroll();
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(postMessage.mock.lastCall?.[0]).toMatchObject({ type: 'near-earlier' });
  });
});
