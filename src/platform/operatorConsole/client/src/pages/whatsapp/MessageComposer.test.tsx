import * as React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, ApiError } from '../../api/client';
import { sessionDrafts } from '../../app/sessionDrafts';
import { ComposerEditor } from './ComposerEditor';
import { ComposerContactPicker } from './ComposerContactPicker';
import { NativeActionsPanel } from './NativeActionsPanel';
import { ComposerMediaTray } from './ComposerMediaTray';
import { MessageComposer } from './MessageComposer';
import { VoiceRecorderBar } from './VoiceRecorderBar';
import { useMessageMenu, type EditSelection, type ReplySelection } from './useMessageMenu';
import type { ComposerValue } from './composerDocument';
import type { StoredComposerDraft } from '../../../../operatorComposerDrafts';
import type { TrackSend } from './usePendingSends';

const hooks = vi.hoisted(() => ({ ref: vi.fn(), state: vi.fn(), effect: vi.fn() }));
const dialogs = vi.hoisted(() => ({ confirm: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof React>(), useRef: hooks.ref, useState: hooks.state, useEffect: hooks.effect,
  useCallback: (fn: unknown) => fn, useMemo: (create: () => unknown) => create(),
}));
vi.mock('#ui', async importOriginal => ({
  ...await importOriginal<object>(), useFeedback: () => ({ dialogs, toast }),
}));
vi.mock('../../api/client', async importOriginal => ({ ...await importOriginal<object>(), api: vi.fn() }));
vi.mock('../../app/editActivity', () => ({ useOperatorDraftActivity: () => {} }));
vi.mock('./composerPresence', () => ({ useComposerPresence: () => ({ edit: vi.fn(), stop: vi.fn(), record: vi.fn() }) }));

type Element = React.ReactElement<Record<string, unknown>>;
function elements(node: React.ReactNode): Element[] {
  return React.Children.toArray(node).flatMap(child => React.isValidElement<Record<string, unknown>>(child)
    ? [child, ...elements(child.props.children as React.ReactNode)] : []);
}

const chatId = 'group@g.us';
const runtimeBindingId = 'sender';
const original = 'Original text';
const messageId = 'provider-id';
const menu = { text: original, message: { providerMessageId: messageId }, actions: [{ id: 'edit', label: 'Edit message' }] };
const empty = (text: string): ComposerValue => ({ text, tokens: [], mentionAll: false });
const advance = () => new Promise<void>(resolve => setImmediate(resolve));

// Render the component and run its effects without requiring a browser DOM.
function mount(chat = chatId, compact = true, reply?: ReplySelection, trackSend?: TrackSend) {
  const slots: { value?: unknown; deps?: readonly unknown[]; cleanup?: void | (() => void) }[] = [];
  const effects: (() => void)[] = [];
  let index = 0;
  const slot = () => slots[index++] ??= {};
  hooks.ref.mockImplementation(initial => {
    const state = slot();
    return state.value ??= { current: initial };
  });
  hooks.state.mockImplementation(initial => {
    const state = slot();
    if (!('value' in state)) state.value = initial;
    return [state.value, (next: unknown) => {
      state.value = typeof next === 'function' ? next(state.value) : next;
    }];
  });
  hooks.effect.mockImplementation((effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const state = slot();
    if (!deps || !state.deps || deps.some((dep, i) => !Object.is(dep, state.deps?.[i]))) {
      state.deps = deps ?? [];
      effects.push(() => { state.cleanup?.(); state.cleanup = effect(); });
    }
  });

  let selection: EditSelection | null = null;
  let loadMenu: ReturnType<typeof useMessageMenu>;
  const changed = vi.fn();
  function render() {
    index = 0;
    loadMenu = useMessageMenu({ runtimeBindingId, entries: [], open: () => {}, reply: () => {}, changed,
      edit: compact ? edit => { selection = edit; } : undefined });
    const result = MessageComposer({
      chatId: chat, runtimeBindingId, compact, ...(reply ? { reply } : {}), trackSend, edit: selection, onEditDone: () => { selection = null; },
      loadLastEdit: async () => (await loadMenu(chat, undefined)).actions.find(action => action.id === 'edit')?.run,
    });
    effects.splice(0).forEach(effect => effect());
    return result;
  }
  const editor = () => elements(render()).find(node => node.type === ComposerEditor)!.props as unknown as React.ComponentProps<typeof ComposerEditor>;
  const named = (label: string) => elements(render()).find(node => node.props['aria-label'] === label);
  return {
    render, editor, named, changed,
    switchChat: (next: string) => { chat = next; render(); },
    press: (label: string) => (named(label)?.props.onClick as () => unknown)(),
    loadMenu: async () => { render(); return loadMenu(chat, 'archive-id'); },
    chooseEdit: async () => {
      render();
      await (await loadMenu(chat, 'archive-id')).actions.find(action => action.id === 'edit')?.run();
    },
    unmount: () => slots.reverse().forEach(state => state.cleanup?.()),
  };
}

function fixture(menuResponse: unknown = menu, save: (body: unknown) => Promise<unknown> = vi.fn(async () => ({}))) {
  vi.stubGlobal('React', React);
  vi.stubGlobal('navigator', { language: 'en' });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('addEventListener', vi.fn());
  vi.stubGlobal('removeEventListener', vi.fn());
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  const request = vi.mocked(api);
  request.mockImplementation(async (path, options) => {
    if (path.includes('/message-menu')) {
      if (menuResponse instanceof Error) throw menuResponse;
      return menuResponse as never;
    }
    if (path === '/api/v1/whatsapp/chat-actions') return await save(options?.bodyJson) as never;
    if (path === '/api/v1/whatsapp/messages') return { status: 'queued', outboxId: 'outbox' } as never;
    if (path === '/api/v1/whatsapp/link-preview') return { preview: { title: 'Trail map', description: 'Route and stops' } } as never;
    if (path.includes('/api/v1/whatsapp/composer-draft')) return { stored: null } as never;
    if (path.includes('/capabilities')) return {
      canSend: true, refreshIntervalMs: 0, messageKinds: ['text', 'media', 'sticker'],
      attachmentControls: [{ key: 'sticker', label: 'New sticker' }],
    } as never;
    return (path.includes('/archive/messages') ? { items: [] } : []) as never;
  });
  return { request, save };
}

afterEach(() => {
  vi.useRealTimers();
  sessionDrafts.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('tells the operator a timed-out message menu can be reopened', async () => {
  fixture(new ApiError('Could not load message actions.', 503, null));
  const composer = mount();
  try {
    await expect(composer.loadMenu()).rejects.toMatchObject({ status: 503 });
    expect(toast.error).toHaveBeenCalledWith('Could not load message actions. Open the menu again to retry.');
  } finally {
    composer.unmount();
  }
});

it('reports accepted actions with unknown state as success and refreshes the conversation', async () => {
  const save = vi.fn(async () => ({ completed: true, state: 'unknown' }));
  fixture({ ...menu, actions: [{ id: 'star', label: 'Star', expectedState: null }] }, save);
  const composer = mount();
  try {
    const { actions } = await composer.loadMenu();
    await expect(actions[0]!.run()).resolves.toBeUndefined();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      operation: { kind: 'message', action: 'star', messageId, expectedState: null }
    }));
    expect(toast.info).toHaveBeenCalledWith('WhatsApp accepted the change. The new state is unavailable.');
    expect(toast.error).not.toHaveBeenCalled();
    expect(composer.changed).toHaveBeenCalledOnce();
  } finally {
    composer.unmount();
  }
});

it('shares the selected contact as a reply with its WhatsApp number', async () => {
  const { request } = fixture();
  const box = mount(chatId, true, { messageId, sourceChatId: chatId, targetChatId: chatId, author: 'Rita', text: original });
  box.render();
  await advance();
  const tools = elements(box.render()).find(node => node.type === NativeActionsPanel);
  const attachments = tools?.props.attachments as { choose(kind: string): void };
  attachments.choose('contacts');
  const picker = elements(box.render()).find(node => node.type === ComposerContactPicker);
  const { onPreview } = picker!.props as unknown as React.ComponentProps<typeof ComposerContactPicker>;
  onPreview([{ id: '351910000201', phone: '351910000201', name: 'João Alves' }]);

  expect(box.named('Reply preview')).toBeDefined();
  expect(box.named('Contact preview')).toBeDefined();
  box.press('Send');
  await advance();
  expect(request).toHaveBeenCalledWith('/api/v1/whatsapp/messages', expect.objectContaining({
    bodyJson: expect.objectContaining({ content: {
      kind: 'contacts', quotedMessageId: messageId,
      vcards: [expect.stringContaining('TEL;TYPE=CELL;waid=351910000201:+351910000201')],
    } }),
  }));
  box.unmount();
});

it.each([false, true])('shows a debounced preview and sends only the card still shown (dismissed: %s)', async dismissed => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { request } = fixture();
  const box = mount();
  const url = 'https://example.test/guide';
  const path = '/api/v1/whatsapp/link-preview';
  box.editor().onChange(empty(url), true);
  box.render();
  await vi.advanceTimersByTimeAsync(500);
  box.editor().onChange(empty(`See ${url}, then https://other.test`), true);
  box.render();
  await vi.advanceTimersByTimeAsync(599);
  expect(request.mock.calls.some(([target]) => target === path)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledWith(path, expect.objectContaining({ bodyJson: { url } }));
  const card = box.named('Link preview');
  expect(card).toBeDefined();
  expect(elements(card?.props.children as React.ReactNode).map(item => item.props.children)).toEqual(expect.arrayContaining([
    'Trail map', 'Route and stops', 'example.test'
  ]));
  if (dismissed) {
    box.press('Dismiss link preview');
    expect(box.named('Link preview')).toBeUndefined();
    box.editor().onChange(empty('Edited lead-in'), true);
    box.render();
    box.editor().onChange(empty(`New lead-in ${url}`), true);
    box.render();
    await vi.advanceTimersByTimeAsync(600);
    expect(box.named('Link preview')).toBeUndefined();
    expect(request.mock.calls.filter(([target]) => target === path)).toHaveLength(1);
  }
  box.press('Send');
  await advance();
  const send = request.mock.calls.find(([target]) => target === '/api/v1/whatsapp/messages')?.[1]?.bodyJson;
  expect(send).toEqual(expect.objectContaining({ content: expect.objectContaining({ kind: 'text' }) }));
  const content = (send as { content: { urlPreview?: unknown } }).content;
  expect(content.urlPreview).toEqual(dismissed ? undefined : { url, title: 'Trail map', description: 'Route and stops' });
  box.unmount();
});

it('sends immediately while a preview is pending and clears the stored draft version', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { request } = fixture();
  const box = mount();
  box.render();
  await advance();
  const text = 'https://example.test/guide';
  box.editor().onChange(empty(text), true);
  box.press('Send');
  await advance();
  expect(request).toHaveBeenCalledWith('/api/v1/whatsapp/messages', expect.objectContaining({
    bodyJson: expect.objectContaining({ draftUpdatedAt: expect.any(Number), content: { kind: 'text', text, mentionedWids: [], mentionAll: false } })
  }));
  expect(box.editor().value.text).toBe('');
  await vi.advanceTimersByTimeAsync(2000);
  expect(request.mock.calls.some(([path]) => path.endsWith('link-preview'))).toBe(false);
  expect(request.mock.calls.filter(([path]) => path.endsWith('composer-draft'))).toEqual([
    ['/api/v1/whatsapp/composer-draft', expect.objectContaining({ method: 'PUT',
      bodyJson: expect.objectContaining({ draft: expect.objectContaining({ text, sendRequest: { id: expect.any(String) } }) }) })]
  ]);
  box.unmount();
});

it('retries the sent draft deletion once so the stored text stays cleared on reload', async () => {
  const { request } = fixture();
  const text = 'Saved draft';
  const updatedAt = Date.now() - 15000;
  const sendPath = '/api/v1/whatsapp/messages';
  const draftPath = '/api/v1/whatsapp/composer-draft';
  let stored: StoredComposerDraft = { updatedAt, draft: { text, mentions: [], mentionAll: false, reply: null } };
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (path, options) => {
    if (path === sendPath) return { status: 'queued', outboxId: 'outbox', draftCleanupFailed: true } as never;
    if (path === draftPath && options?.method === 'PUT') {
      const { updatedAt, draft } = options.bodyJson as StoredComposerDraft;
      stored = { updatedAt, draft };
      return { accepted: true } as never;
    }
    if (path.startsWith(draftPath + '?')) return { stored } as never;
    return original(path, options);
  });
  const box = mount();
  box.render();
  await advance();
  expect(box.editor().value.text).toBe(text);
  box.press('Send');
  await advance();
  expect(box.editor().value.text).toBe('');
  box.unmount();
  sessionDrafts.clear();

  const reloaded = mount();
  reloaded.render();
  await advance();
  expect(reloaded.editor().value.text).toBe('');
  expect(request.mock.calls.filter(([path]) => path === sendPath)).toHaveLength(1);
  const writes = request.mock.calls.filter(([path]) => path === draftPath);
  expect(writes).toHaveLength(2);
  const version = (writes[0]?.[1]?.bodyJson as StoredComposerDraft).updatedAt;
  expect(writes[1]).toEqual([draftPath, {
    method: 'PUT', keepalive: true, bodyJson: { runtimeBindingId, chatId, updatedAt: version, draft: null }
  }]);
  reloaded.unmount();
});

it.each(['reload', 'newer edit', 'dismiss'] as const)('preserves the unconfirmed text draft through %s', async scenario => {
  const { request } = fixture();
  const sendPath = '/api/v1/whatsapp/messages';
  const draftPath = '/api/v1/whatsapp/composer-draft';
  const text = 'Meet by the station';
  const newer = 'Bring a map too';
  let stored: StoredComposerDraft | null = null;
  const sends: Array<{ requestId: string; draftUpdatedAt: number }> = [];
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (path, options) => {
    if (path === sendPath) {
      const body = options!.bodyJson as typeof sends[number];
      sends.push(body);
      if (sends.length === 1) throw new Error('Queue unavailable');
      if (stored?.updatedAt === body.draftUpdatedAt) stored = { updatedAt: body.draftUpdatedAt, draft: null };
      return { status: 'queued', outboxId: 'outbox' } as never;
    }
    if (path === draftPath && options?.method === 'PUT') {
      const { updatedAt, draft } = options.bodyJson as StoredComposerDraft;
      if (!stored || updatedAt > stored.updatedAt || updatedAt === stored.updatedAt && !draft) stored = { updatedAt, draft };
      return { accepted: true } as never;
    }
    if (path.startsWith(draftPath + '?')) return { stored } as never;
    return original(path, options);
  });
  const failed = vi.fn();
  let consume: (() => void) | undefined;
  let retry: (() => Promise<void>) | undefined;
  const track: TrackSend = (_id, _content, resend, _quote, clear) => {
    retry = resend;
    consume = clear;
    return { queued: vi.fn(), failed };
  };
  const box = mount(chatId, true, undefined, track);
  box.render();
  await advance();
  box.editor().onChange(empty(text), true);
  box.press('Send');
  await advance();
  expect(failed).toHaveBeenCalledOnce();
  expect(stored).toMatchObject({ draft: { text, sendRequest: { id: sends[0]?.requestId } } });
  expect(box.editor().value.text).toBe(text);

  if (scenario === 'newer edit') {
    box.editor().onChange(empty(newer), true);
    box.render();
    await retry!();
    expect(sends[1]).toEqual(sends[0]);
    expect(box.editor().value.text).toBe(newer);
  } else if (scenario === 'dismiss') {
    consume!();
    expect(box.editor().value.text).toBe('');
  }
  box.unmount();
  sessionDrafts.clear();

  const reloaded = mount(chatId, true, undefined, track);
  reloaded.render();
  await advance();
  expect(reloaded.editor().value.text).toBe(scenario === 'newer edit' ? newer : scenario === 'dismiss' ? '' : text);
  if (scenario === 'reload') {
    reloaded.press('Send');
    await advance();
    expect(sends[1]).toEqual(sends[0]);
    expect(reloaded.editor().value.text).toBe('');
  }
  reloaded.unmount();
});

it('restores text, mention tokens and reply, and saves after two seconds, on clear, and on leaving', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { request } = fixture();
  const token = { offset: 3, value: '123@lid', label: 'Rita' };
  const restored = { text: 'Hi @123', mentions: [token.value], mentionTokens: [token], mentionAll: true,
    reply: { messageId: 'message', sourceChatId: chatId, author: 'Rita', text: 'Quoted text' } };
  const updatedAt = Date.now() - 15000;
  const original = request.getMockImplementation()!;
  request.mockImplementation((path, options) => path.startsWith('/api/v1/whatsapp/composer-draft?')
    ? Promise.resolve({ stored: { updatedAt, draft: restored } } as never) : original(path, options));
  const saves = () => request.mock.calls.filter(([path, options]) => path.endsWith('composer-draft') && options?.method === 'PUT');
  const box = mount();
  box.render();
  await advance();
  expect(box.editor().value).toEqual({ text: restored.text, tokens: [token], mentionAll: true });
  expect(box.named('Reply preview')).toBeDefined();
  expect(saves()).toHaveLength(0);
  box.editor().onChange({ ...box.editor().value, text: 'Hi @123 again' }, true);
  box.render();
  await vi.advanceTimersByTimeAsync(1999);
  expect(saves()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(saves()[0]?.[1]?.bodyJson).toEqual({ runtimeBindingId, chatId, updatedAt: expect.any(Number),
    draft: { ...restored, text: 'Hi @123 again' } });

  box.press('Cancel reply');
  box.editor().onChange(empty(''), true);
  box.render();
  expect(saves()[1]?.[1]?.bodyJson).toMatchObject({ draft: null });
  box.editor().onChange(empty('Next draft'), true);
  box.render();
  box.unmount();
  expect(saves()[2]?.[1]?.bodyJson).toMatchObject({ draft: { text: 'Next draft' } });
});

it.each(['Enter', 'Send', 'Escape', 'Cancel edit'])('%s leaves edit mode and restores the caption, mention, attachment and reply', async action => {
  const { save } = fixture();
  const token = { offset: 3, value: '123@lid', label: 'Rita' };
  const replyContext = { messageId: 'original-quote', sourceChatId: chatId, targetChatId: chatId, author: 'Rita', text: 'Quoted text' };
  sessionDrafts.save(`${runtimeBindingId}:${chatId}`, {
    kind: 'media', text: 'Hi @123', mentionTokens: [token], mentionAll: true, mentions: [token.value],
    attachment: { id: 'attachment', filename: 'trail.jpg', mimeType: 'image/jpeg', sizeBytes: 7 }, replyTo: replyContext.messageId, replyContext,
    packAttachments: [], options: [],
  }, sessionDrafts.generation());
  const box = mount();
  await box.chooseEdit();
  expect(box.editor().value.text).toBe(original);
  expect(box.named('Edit message')).toBeDefined();
  expect(box.named('Reply preview')).toBeUndefined();
  expect(elements(box.render()).some(node => node.type === 'input' && node.props.type === 'file')).toBe(false);
  box.editor().onChange(empty('Changed text'), true);

  if (action === 'Enter') box.editor().onSend();
  else if (action === 'Escape') {
    const { onKeyDown } = box.render().props as { onKeyDown(event: unknown): void };
    onKeyDown({
      key: 'Escape', nativeEvent: {}, preventDefault: vi.fn(), stopPropagation: vi.fn()
    });
  } else box.press(action);
  await advance();
  if (action === 'Enter' || action === 'Send') {
    expect(save).toHaveBeenCalledExactlyOnceWith({ runtimeBindingId, chatId, confirm: false,
      requestId: expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u),
      operation: { kind: 'message', action: 'edit', messageId, text: 'Changed text' } });
    expect(box.changed).toHaveBeenCalledOnce();
  } else expect(save).not.toHaveBeenCalled();
  expect(box.named('Edit message')).toBeUndefined();
  expect(box.editor().value).toEqual({ text: 'Hi @123', tokens: [token], mentionAll: true });
  expect(box.named('Reply preview')).toBeDefined();
  expect(elements(box.render()).some(node => node.props.children === 'trail.jpg')).toBe(true);
  box.unmount();
});

it('queues the caption with its selected mentions and quote from the compact composer', async () => {
  const { request } = fixture();
  const token = { offset: 3, value: '123@lid', label: 'Rita' };
  sessionDrafts.save(`${runtimeBindingId}:${chatId}`, {
    kind: 'media', text: 'Hi @123', mentionTokens: [token], mentionAll: true, mentions: [token.value],
    attachment: { id: 'attachment', filename: 'trail.jpg', mimeType: 'image/jpeg', sizeBytes: 7 },
    replyTo: 'quote', packAttachments: [], options: [], voice: false, viewOnce: false, gif: false,
  }, sessionDrafts.generation());
  const box = mount();
  box.render();
  await advance();
  expect(box.editor().members).toBeDefined();
  box.press('Send');
  await advance();
  expect(request).toHaveBeenCalledWith('/api/v1/whatsapp/messages', expect.objectContaining({
    method: 'POST', bodyJson: expect.objectContaining({ content: expect.objectContaining({
      kind: 'media', attachmentId: 'attachment', caption: 'Hi @123', mentionedWids: ['123@lid'],
      mentionAll: true, quotedMessageId: 'quote'
    }) })
  }));
  box.unmount();
});

it('keeps a failed edit in the box and preserves the drafts across a chat switch', async () => {
  const { save } = fixture(menu, vi.fn(async () => { throw new Error('Edit failed'); }));
  const firstKey = `${runtimeBindingId}:${chatId}`;
  const secondChat = 'another@g.us';
  sessionDrafts.set(firstKey, 'Draft in first chat');
  sessionDrafts.set(`${runtimeBindingId}:${secondChat}`, 'Draft in second chat');
  const first = mount();
  await first.chooseEdit();
  first.editor().onChange(empty('Changed text'), true);
  first.editor().onSend();
  await advance();
  expect(save).toHaveBeenCalledOnce();
  expect(first.editor().value.text).toBe('Changed text');
  expect(elements(first.render()).some(node => node.props.title === 'Edit failed')).toBe(true);
  first.unmount();
  const second = mount(secondChat);
  second.render();
  expect(second.named('Edit message')).toBeUndefined();
  expect(second.editor().value.text).toBe('Draft in second chat');
  expect(sessionDrafts.read<ComposerValue>(firstKey)?.text).toBe('Draft in first chat');
  expect(sessionDrafts.get(firstKey)).toBe('Draft in first chat');
  second.unmount();
});

it('keeps an empty edit open and exits an unchanged edit without sending', async () => {
  const { save } = fixture();
  const box = mount();
  await box.chooseEdit();
  box.editor().onChange(empty('  '), true);
  expect(box.named('Send')?.props.disabled).toBe(true);
  box.editor().onSend();
  expect(box.named('Edit message')).toBeDefined();
  box.editor().onChange(empty(original), true);
  box.editor().onSend();
  expect(box.named('Edit message')).toBeUndefined();
  expect(save).not.toHaveBeenCalled();
  box.unmount();
});

it.each(['editable', 'no permission', 'no message'])('Arrow Up uses the latest own message menu when it is %s', async mode => {
  const { request } = fixture(mode === 'editable' ? menu : mode === 'no permission' ? { ...menu, actions: [] } :
    new ApiError('Archived message was not found.', 404, {}));
  const box = mount();
  expect(box.editor().onEditLast?.()).toBe(true);
  await advance();
  expect(request.mock.calls.some(([path]) => path.includes('/message-menu') && path.includes('latestOwn=true'))).toBe(true);
  expect(Boolean(box.named('Edit message'))).toBe(mode === 'editable');
  box.unmount();
});

it('passes the observed state and does not report a declined message action as complete', async () => {
  const { save } = fixture({ ...menu, actions: [{ id: 'unstar', label: 'Unstar', expectedState: 'star-revision' }] },
    vi.fn(async () => ({ completed: false })));
  const box = mount();
  const { actions } = await box.loadMenu();
  await expect(actions[0]!.run()).rejects.toThrow('WhatsApp declined the change.');
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    operation: { kind: 'message', action: 'unstar', messageId, expectedState: 'star-revision' }
  }));
  expect(box.changed).not.toHaveBeenCalled();
  box.unmount();
});

it('keeps the edit dialog on a surface without the compact composer', async () => {
  fixture();
  const box = mount(chatId, false);
  await box.chooseEdit();
  expect(dialogs.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Edit message' }));
  box.unmount();
});

it('stops microphone capture when the composer switches chat', async () => {
  fixture();
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] };
  vi.stubGlobal('navigator', { language: 'en', mediaDevices: { getUserMedia: vi.fn(async () => stream) } });
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported = () => true;
    state: RecordingState = 'inactive';
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; }
  });
  const composer = mount();
  composer.render();
  await advance();
  composer.press('Record voice message');
  await advance();
  const bar = elements(composer.render()).find(node => node.type === VoiceRecorderBar);
  expect(bar?.props.state).toMatchObject({ phase: 'recording' });
  composer.switchChat('next@g.us');
  expect(track.stop).toHaveBeenCalledOnce();
  expect(elements(composer.render()).find(node => node.type === VoiceRecorderBar)).toBeUndefined();
  composer.unmount();
});


it('routes a multi-file picker to the tray and returns the original caption and reply across chats', async () => {
  fixture();
  const box = mount();
  sessionDrafts.save(`${runtimeBindingId}:${chatId}`, {
    kind: 'text', text: 'Original caption', mentionTokens: [], mentions: [],
    replyTo: 'first-message', replyContext: { messageId: 'first-message', sourceChatId: chatId, targetChatId: chatId,
      author: 'Rita', text: 'Original message' },
    packAttachments: [], options: []
  }, sessionDrafts.generation());
  box.render();
  await advance();
  const fileInput = elements(box.render()).find(node => node.type === 'input' && node.props.type === 'file')!;
  const files = [new File(['photo'], 'trail.jpg', { type: 'image/jpeg' }), new File(['other'], 'map.pdf', { type: 'application/pdf' })];
  (fileInput.props.onChange as (event: unknown) => void)({ currentTarget: { files, value: 'files' } });

  const tray = () => elements(box.render()).find(node => node.type === ComposerMediaTray)?.props as
    React.ComponentProps<typeof ComposerMediaTray> | undefined;
  expect(tray()?.draft.items.map(item => item.file)).toEqual(files);
  expect(tray()?.draft.items[0]?.caption.text).toBe('Original caption');
  expect(tray()?.quote).toEqual({ quotedMessageId: 'first-message' });
  box.switchChat('other@g.us');
  expect(tray()).toBeUndefined();
  expect(box.editor().value.text).toBe('');
  box.switchChat(chatId);
  expect(tray()?.draft.items.map(item => item.file)).toEqual(files);
  expect(tray()?.quote).toEqual({ quotedMessageId: 'first-message' });
  tray()?.onClose(true);
  expect(tray()).toBeUndefined();
  expect(box.editor().value.text).toBe('Original caption');
  expect(box.named('Reply preview')).toBeDefined();
  box.unmount();
});

it('opens the sticker editor before uploading a photo chosen from the paperclip menu', async () => {
  const { request } = fixture();
  const box = mount();
  box.render();
  await advance();
  const nodes = elements(box.render());
  const fileInput = nodes.find(node => node.type === 'input' && node.props.type === 'file')!;
  const photo = new File(['photo'], 'trail.jpg', { type: 'image/jpeg' });
  const input = { files: [photo], value: photo.name, accept: '', multiple: true, removeAttribute: vi.fn(), click: vi.fn() };
  (fileInput.props.ref as React.RefObject<typeof input>).current = input;

  const { attachments } = nodes.find(node => node.type === NativeActionsPanel)!.props as React.ComponentProps<typeof NativeActionsPanel>;
  const choice = attachments?.items.find(item => item.label === 'New sticker');
  expect(choice?.key).toBe('sticker');
  attachments!.choose(choice!.key);
  expect(input.click).toHaveBeenCalledOnce();
  expect(input).toMatchObject({ accept: 'image/*', multiple: false });
  (fileInput.props.onChange as (event: unknown) => void)({ currentTarget: input });

  const editor = elements(box.render()).find(node => node.props.sticker === true && node.props.file === photo);
  expect(editor?.props.onDone).toEqual(expect.any(Function));
  expect(request.mock.calls.some(([url]) => url.startsWith('/api/v1/whatsapp/attachments'))).toBe(false);
  box.unmount();
});
