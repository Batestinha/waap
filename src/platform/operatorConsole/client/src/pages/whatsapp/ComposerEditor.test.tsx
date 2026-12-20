import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { registerPlainText } from '@lexical/plain-text';
import {
  $getRoot, $getSelection, $isRangeSelection, createEditor, COMMAND_PRIORITY_HIGH, DELETE_CHARACTER_COMMAND, HISTORY_PUSH_TAG,
  KEY_ARROW_UP_COMMAND, KEY_ENTER_COMMAND, KEY_ESCAPE_COMMAND, KEY_TAB_COMMAND, PASTE_COMMAND, REDO_COMMAND, RootNode, UNDO_COMMAND,
} from 'lexical';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionDrafts } from '../../app/sessionDrafts';
import { ComposerEditor } from './ComposerEditor';
import {
  $composerOffset, $deleteComposerMention, $formatComposer, $insertComposerText, $readComposer, $selectComposer, $styleComposer, $writeComposer,
  ComposerMentionNode, mentionedWids, restoreMentionTokens, type ComposerValue,
} from './composerDocument';
import { composerFile, composerFileKind, enableComposerFileBridge, useComposerFiles } from './composerFiles';
import {
  $chooseComposerMention, $composerMentionQuery, composerMentionQuery, matchComposerMembers, registerComposerEnter, registerComposerPaste,
} from './composerInteractions';
import { composerPreview } from './composerPreview';
import { matchQuickReplies, quickReplyQuery, type QuickReply } from './quickReplies';
import { loadEmojiCatalog } from './emoji/emojiCatalog';

const rita = { value: '351910000201@s.whatsapp.net', label: 'Rita Alves' };
const tomas = { value: '351910000202@lid', label: 'Tomás Pereira' };

const hooks = vi.hoisted(() => ({
  editor: vi.fn(),
  effect: vi.fn(),
  memo: vi.fn(),
  ref: vi.fn(),
}));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof React>(),
  useEffect: hooks.effect,
  useLayoutEffect: hooks.effect,
  useMemo: hooks.memo,
  useRef: hooks.ref,
  useState: (initial: unknown) => [initial, () => {}],
}));
vi.mock('@lexical/react/LexicalComposerContext', () => ({ useLexicalComposerContext: hooks.editor }));

function setup(text: string, value: Partial<ComposerValue> = {}) {
  const editor = createEditor({ nodes: [ComposerMentionNode], onError: error => { throw error; } });
  registerPlainText(editor);
  editor.registerCommand(DELETE_CHARACTER_COMMAND, $deleteComposerMention, COMMAND_PRIORITY_HIGH);
  editor.registerNodeTransform(RootNode, $styleComposer);
  editor.update(() => $writeComposer({ text, tokens: [], mentionAll: false, ...value }), { discrete: true });
  const history = createEmptyHistoryState();
  history.current = { editor, editorState: editor.getEditorState() };
  registerHistory(editor, history, 300);
  const edit = (operation: () => void) => editor.update(operation, { discrete: true, tag: HISTORY_PUSH_TAG });
  return { editor, edit, read: () => editor.getEditorState().read(() => $readComposer()) };
}

describe('composer value synchronization', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
    vi.unstubAllGlobals();
  });

  function mount(text = '', loadQuickReplies?: () => Promise<QuickReply[]>) {
    // Run the component's effects with real Lexical state and no browser DOM.
    const { editor, edit } = setup(text);
    const onChange = vi.fn<(value: ComposerValue) => void>();
    const onEditLast = vi.fn(() => true);
    const renderEffects: (() => void)[] = [];
    const refs: { current: unknown }[] = [];
    const dependencies: (readonly unknown[])[] = [];
    let refIndex = 0;
    let effectIndex = 0;
    hooks.editor.mockReturnValue([editor]);
    hooks.ref.mockImplementation(initial => refs[refIndex++] ??= { current: initial });
    hooks.memo.mockImplementation((create: () => unknown) => hooks.ref(create()).current);
    hooks.effect.mockImplementation((effect: () => void | (() => void), deps: readonly unknown[]) => {
      const previous = dependencies[effectIndex];
      dependencies[effectIndex++] = deps;
      if (!previous || deps.some((dep, index) => !Object.is(dep, previous[index]))) renderEffects.push(() => {
        const cleanup = effect();
        if (cleanup) cleanups.push(cleanup);
      });
    });
    vi.stubGlobal('React', React);

    function render(value: ComposerValue) {
      refIndex = effectIndex = 0;
      const { props: { children } } = ComposerEditor({
        label: 'Message', placeholder: '', disabled: false, formattable: true, sendOnEnter: true,
        value, handleRef, onChange, onSend: () => {}, onEditLast, loadQuickReplies,
      });
      children.type(children.props);
      renderEffects.splice(0).forEach(effect => effect());
    }

    const handleRef = { current: null };
    const outside = (next: string) => render({ text: next, tokens: [], mentionAll: false });
    outside(text);
    return {
      edit,
      onEditLast,
      editor,
      press: (command: typeof KEY_ENTER_COMMAND | typeof KEY_ESCAPE_COMMAND | typeof KEY_TAB_COMMAND, options: Partial<KeyboardEvent> = {}) => {
        const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), ...options };
        edit(() => editor.dispatchCommand(command, event as KeyboardEvent));
        return event;
      },
      up: (options: Partial<KeyboardEvent> = {}) => {
        const event = { preventDefault: vi.fn(), ...options };
        edit(() => editor.dispatchCommand(KEY_ARROW_UP_COMMAND, event as KeyboardEvent));
        return event.preventDefault;
      },
      outside,
      insert: (input: string) => edit(() => $insertComposerText(input)),
      echo: (index: number) => render(onChange.mock.calls[index]![0]),
      read: () => editor.getEditorState().read(() => {
        const selection = $getSelection();
        return {
          text: $readComposer().text,
          caret: $isRangeSelection(selection) && selection.isCollapsed() ? $composerOffset(selection.anchor, false) : null,
        };
      }),
    };
  }

  it('inserts a saved quick reply through the slash menu and keeps it dismissed after Escape', async () => {
    const load = vi.fn(async () => [{ shortcut: 'horário', text: 'Open daily\n9am to 5pm.' }]);
    const { editor, edit, insert, press, read } = mount('', load);
    const activeElement = {};
    vi.stubGlobal('document', { activeElement });
    editor._headless = true;
    vi.spyOn(editor, 'getRootElement').mockReturnValue({
      contains: (node: unknown) => node === activeElement,
      ownerDocument: { getSelection: () => ({
        rangeCount: 1, anchorNode: activeElement,
        getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 0, left: 0 }) }),
      }) },
    } as unknown as HTMLElement);
    edit(() => $selectComposer(0));
    insert('/ho');
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    expect(press(KEY_ESCAPE_COMMAND).stopPropagation).toHaveBeenCalledOnce();
    expect(press(KEY_TAB_COMMAND).preventDefault).not.toHaveBeenCalled();
    expect(read().text).toBe('/ho');
    insert('r');
    expect(press(KEY_TAB_COMMAND).preventDefault).toHaveBeenCalledOnce();
    expect(read().text).toBe('Open daily\n9am to 5pm.');
  });

  it('recognises only a shortcut at the start of the message, outside URLs and paths', () => {
    expect(quickReplyQuery('/', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(matchQuickReplies([{ shortcut: 'horário', text: 'Open daily' }], 'HORARIO')).toHaveLength(1);
    for (const text of ['Say /hours', 'https://example.test/help', '/usr/bin', '//example.test', '/hours\n', ' /hours', '/a.txt']) {
      expect(quickReplyQuery(text, text.length)).toBeNull();
    }
    expect(quickReplyQuery('/hours', 2)).toBeNull();
  });

  it('completes at the caret, handles exact shortcodes, and dismisses or defers to the IME', async () => {
    const { editor, edit, insert, press, read } = mount('Hi  there');
    const activeElement = {};
    const nativeSelection = {
      rangeCount: 1, anchorNode: activeElement,
      getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 0, left: 0 }) }),
    };
    vi.stubGlobal('document', { activeElement });
    editor._headless = true;
    vi.spyOn(editor, 'getRootElement').mockReturnValue({
      contains: (node: unknown) => node === activeElement,
      ownerDocument: { getSelection: () => nativeSelection },
    } as unknown as HTMLElement);
    edit(() => $selectComposer(3));
    insert(':smil');
    await loadEmojiCatalog();
    await Promise.resolve();
    expect(press(KEY_TAB_COMMAND, { isComposing: true }).preventDefault).not.toHaveBeenCalled();
    expect(read().text).toBe('Hi :smil there');
    expect(press(KEY_ESCAPE_COMMAND).stopPropagation).toHaveBeenCalledOnce();
    expect(press(KEY_TAB_COMMAND).preventDefault).not.toHaveBeenCalled();
    insert('e');
    expect(press(KEY_TAB_COMMAND).preventDefault).toHaveBeenCalledOnce();
    expect(read()).toEqual({ text: 'Hi 😄 there', caret: 5 });
    edit(() => $selectComposer(0));
    insert(':smile:');
    expect(read()).toEqual({ text: '😄Hi 😄 there', caret: 2 });
    edit(() => $selectComposer(0));
    insert(':smile');
    expect(press(KEY_ENTER_COMMAND).preventDefault).toHaveBeenCalledOnce();
    expect(read()).toEqual({ text: '😄😄Hi 😄 there', caret: 2 });
  });

  it('only invokes edit last for an unmodified Arrow Up in an empty editor', () => {
    const { up, onEditLast, insert } = mount();
    expect(up({ shiftKey: true })).not.toHaveBeenCalled();
    expect(up()).toHaveBeenCalledOnce();
    expect(onEditLast).toHaveBeenCalledOnce();
    insert('draft');
    expect(up()).not.toHaveBeenCalled();
    expect(onEditLast).toHaveBeenCalledOnce();
  });

  it('keeps fast edits and the caret as the parent echoes older edits in order', () => {
    const { insert, echo, read } = mount();
    insert('@');
    insert('R');
    echo(0);
    expect(read()).toEqual({ text: '@R', caret: 2 });
    insert('i');
    echo(1);
    expect(read()).toEqual({ text: '@Ri', caret: 3 });
    insert('t');
    echo(2);
    echo(3);
    expect(read()).toEqual({ text: '@Rit', caret: 4 });
  });

  it('keeps the text and caret when the parent skips intermediate edits', () => {
    const { insert, echo, read } = mount();
    insert('@');
    insert('R');
    insert('i');
    echo(1);
    expect(read()).toEqual({ text: '@Ri', caret: 3 });
    insert('t');
    echo(3);
    expect(read()).toEqual({ text: '@Rit', caret: 4 });
  });

  it('clears after sending even when an empty edit and a newer edit are pending', () => {
    const { edit, insert, echo, outside, read } = mount('Draft');
    edit(() => $selectComposer(0, 5).removeText());
    insert('@');
    expect(read()).toEqual({ text: '@', caret: 1 });
    outside('');
    expect(read()).toEqual({ text: '', caret: null });
    echo(1);
    expect(read()).toEqual({ text: '', caret: null });
  });

  it('restores text that the parent already echoed while a newer edit is pending', () => {
    const { insert, echo, outside, read } = mount();
    insert('@');
    echo(0);
    expect(read()).toEqual({ text: '@', caret: 1 });
    insert('R');
    expect(read()).toEqual({ text: '@R', caret: 2 });
    outside('@');
    expect(read()).toEqual({ text: '@', caret: null });
    echo(1);
    expect(read()).toEqual({ text: '@', caret: null });
  });
});

describe('composer preview', () => {
  function styles(text: string) {
    return composerPreview(text).map(({ start, end, style }) => [text.slice(start, end), style]);
  }

  it('uses the archive parser to keep source markers, nesting, and line prefixes', () => {
    const text = '> *meet _soon_*!\n- ~later~\n001. `date`\n```a\nb```';
    const runs = styles(text);
    expect(runs.map(([source]) => source).join('')).toBe(text);
    expect(runs).toContainEqual(['> *', expect.stringContaining('text-muted')]);
    expect(runs).toContainEqual(['soon', expect.stringMatching(/font-weight.+font-style/u)]);
    expect(runs).toContainEqual(['later', expect.stringContaining('line-through')]);
    expect(runs).toContainEqual(['001. `', expect.stringContaining('text-muted')]);
    expect(runs).toContainEqual(['date', expect.stringContaining('monospace')]);
    expect(runs).toContainEqual(['a\nb', expect.stringContaining('monospace')]);
  });

  it('leaves whitespace, embedded markers and open or cross-line emphasis plain', () => {
    const text = 'a_b_c 2*3*4 * no* ~open\nnext~ *unfinished';
    expect(styles(text)).toEqual([[text, '']]);
  });
});

describe('compact chat editor', () => {
  it('derives WIDs from chips only and removes a chip in one backspace', () => {
    const { editor, edit, read } = setup('@Rit');
    edit(() => {
      $selectComposer(4);
      $chooseComposerMention($composerMentionQuery()!, rita);
    });
    expect(read()).toEqual({ text: '@351910000201 ', tokens: [{ ...rita, offset: 0 }], mentionAll: false });
    edit(() => {
      $selectComposer(2);
      $insertComposerText('@351910000201');
    });
    expect(mentionedWids(read().tokens)).toEqual([rita.value]);
    edit(() => {
      $selectComposer(1);
      editor.dispatchCommand(DELETE_CHARACTER_COMMAND, true);
    });
    expect(read().text).toBe(' @351910000201');
    expect(mentionedWids(read().tokens)).toEqual([]);
  });

  it('inserts an emoji at the caret and restores its position on undo and redo', () => {
    const { editor, edit, read } = setup('hi there');
    edit(() => {
      $selectComposer(3);
      $insertComposerText('👋');
    });
    expect(read().text).toBe('hi 👋there');
    expect(editor.getEditorState().read(() => {
      const selection = $getSelection();
      return $isRangeSelection(selection) && $composerOffset(selection.anchor, false);
    })).toBe(5);
    edit(() => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
    expect(read().text).toBe('hi there');
    edit(() => { editor.dispatchCommand(REDO_COMMAND, undefined); });
    expect(read().text).toBe('hi 👋there');
  });

  it('keeps mentions and the selection through formatting and history', () => {
    const { editor, edit, read } = setup('@R');
    edit(() => {
      $selectComposer(2);
      $chooseComposerMention($composerMentionQuery()!, rita);
    });
    edit(() => {
      $selectComposer(0, 1);
      $formatComposer('bold');
    });
    expect(read()).toEqual({ text: '*@351910000201* ', tokens: [{ ...rita, offset: 1 }], mentionAll: false });
    expect(editor.getEditorState().read(() => {
      const selection = $getSelection();
      return $isRangeSelection(selection) && [$composerOffset(selection.anchor, true), $composerOffset(selection.focus, true)];
    })).toEqual([1, 2]);
    edit(() => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
    expect(read().text).toBe('@351910000201 ');
    edit(() => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
    expect(read().text).toBe('@R');
    edit(() => { editor.dispatchCommand(REDO_COMMAND, undefined); });
    expect(mentionedWids(read().tokens)).toEqual([rita.value]);
  });

  it('filters at a word start and lets Enter choose instead of sending', () => {
    expect(composerMentionQuery('email@example', 13)).toBeNull();
    expect(composerMentionQuery('hi (@Tom', 8)).toEqual({ start: 4, end: 8, query: 'Tom' });
    expect(matchComposerMembers([], 'Everyone', '')).toEqual([null]);
    expect(matchComposerMembers([rita, tomas], 'Everyone', 'every')).toEqual([null]);
    expect(matchComposerMembers([rita, tomas], 'Everyone', 'all')).toEqual([null]);
    expect(matchComposerMembers([], 'Todos', 'tod')).toEqual([null]);
    expect(matchComposerMembers([rita, tomas], 'All', 'tomas p')).toEqual([tomas]);
    expect(matchComposerMembers([rita, tomas], 'All', '000202')).toEqual([tomas]);
    const { editor, edit, read } = setup('Hi @Rit');
    const send = vi.fn();
    const choose = vi.fn(() => {
      const match = $composerMentionQuery();
      if (!match) return false;
      const choice = matchComposerMembers([rita, tomas], 'All', match.query)[0];
      if (choice !== undefined) $chooseComposerMention(match, choice);
      return true;
    });
    registerComposerEnter(editor, { chooseMention: choose, sendOnEnter: () => true, send });
    const enter = { preventDefault: vi.fn() } as unknown as KeyboardEvent;
    edit(() => {
      $selectComposer(7);
      editor.dispatchCommand(KEY_ENTER_COMMAND, enter);
    });
    expect(choose).toHaveBeenCalledOnce();
    expect(enter.preventDefault).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(read().text).toBe('Hi @351910000201 ');
    edit(() => { editor.dispatchCommand(KEY_ENTER_COMMAND, enter); });
    expect(send).toHaveBeenCalledOnce();
  });

  it('keeps pasted text plain and normalizes line breaks', () => {
    const { editor, edit, read } = setup('hi ');
    registerComposerPaste(editor);
    const getData = vi.fn(format => format === 'text/plain' ? '@351910000201\r\n*next*' : '<b>rich HTML</b>');
    const paste = { preventDefault: vi.fn(), clipboardData: { getData } } as unknown as ClipboardEvent;
    edit(() => {
      $selectComposer(3);
      editor.dispatchCommand(PASTE_COMMAND, paste);
    });
    expect(getData).toHaveBeenCalledExactlyOnceWith('text/plain');
    expect(read()).toEqual({ text: 'hi @351910000201\n*next*', tokens: [], mentionAll: false });
  });

  it('sets All without emitting a marker and restores it with the draft', () => {
    const first = setup('Hi @351910000201 and @To');
    first.edit(() => {
      $getRoot().selectEnd();
      $chooseComposerMention($composerMentionQuery()!, tomas);
      $insertComposerText('@All');
      $chooseComposerMention($composerMentionQuery()!, null);
    });
    sessionDrafts.save('fixture:group', first.read(), sessionDrafts.generation());
    const saved = sessionDrafts.read<ComposerValue>('fixture:group')!;
    const restored = setup(saved.text, saved);
    expect(restored.read()).toEqual({
      text: 'Hi @351910000201 and @351910000202 ', tokens: [{ ...tomas, offset: 21 }], mentionAll: true,
    });
    expect(mentionedWids(restored.read().tokens)).toEqual([tomas.value]);
    expect(restoreMentionTokens('@351910000201 @3519100002010', [rita.value])).toEqual([
      { value: rita.value, label: '351910000201', offset: 0 },
    ]);
    sessionDrafts.clear();
  });
});

describe('composer pasted and dropped files', () => {
  const image = new File(['image'], 'trail.jpg', { type: 'image/jpeg' });
  const document = new File(['document'], 'map.pdf', { type: 'application/pdf' });

  it('takes all files in order and routes by MIME type', () => {
    const transfer = { files: [image, document], items: [], types: ['Files'] } as unknown as DataTransfer;
    const clipboard = { files: [], items: [{ kind: 'file', getAsFile: () => document }, { kind: 'file', getAsFile: () => image }], types: ['Files'] } as unknown as DataTransfer;
    expect(composerFile(transfer)).toEqual([image, document]);
    expect(composerFile(clipboard)).toEqual([document, image]);
    expect(composerFile({ files: [], items: [], types: ['text/plain'] } as unknown as DataTransfer)).toBeNull();
    expect([image, { type: 'video/mp4' }, document, { type: 'audio/ogg' }, { type: '' }].map(composerFileKind))
      .toEqual(['media', 'media', 'document', 'document', 'document']);
  });

  it('hands all files on the chat surface and in the verified frame to the same attachment handler', () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const frame = {};
    class NodeStub {}
    const target = new NodeStub();
    const receive = vi.fn();
    let cleanup: void | (() => void) = undefined;
    vi.stubGlobal('Node', NodeStub);
    vi.stubGlobal('window', {
      addEventListener: (type: string, callback: (event: unknown) => void) => listeners.set(type, callback),
      removeEventListener: (type: string) => listeners.delete(type)
    });
    hooks.ref.mockImplementation(initial => ({ current: initial }));
    hooks.effect.mockImplementation(effect => { cleanup = effect(); });
    const surface = { current: { contains: (node: unknown) => node === target, querySelector: () => ({ contentWindow: frame }) } };
    try {
      useComposerFiles(surface as unknown as React.RefObject<HTMLElement>, true, receive);
      const event = { target, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      const transfer = { files: [image, document], items: [], types: ['Files'] };
      listeners.get('drop')!({ ...event, dataTransfer: transfer });
      listeners.get('paste')!({ ...event, clipboardData: { ...transfer, files: [document, image] } });
      const data = { channel: 'waap.composer-files', type: 'file', files: [image, document] };
      listeners.get('message')!({ source: {}, origin: 'null', data });
      listeners.get('message')!({ source: frame, origin: 'null', data });
      expect(receive.mock.calls).toEqual([[[image, document]], [[document, image]], [[image, document]]]);
      expect(event.preventDefault).toHaveBeenCalledTimes(2);
    } finally {
      (cleanup as (() => void) | undefined)?.();
      vi.unstubAllGlobals();
    }
  });

  it('inserts the bridge before the final body close and preserves the earlier script', () => {
    const reader = '<script>const text = "</body>";</script>';
    const html = enableComposerFileBridge(`<meta http-equiv="Content-Security-Policy" content="script-src 'sha256-existing'"><body>${reader}İ</BODY>`);
    expect(html).toContain(`${reader}İ<script>`);
    expect(html.endsWith('</script></BODY>')).toBe(true);
  });

  it('leaves the page and its CSP intact without a closing body tag', () => {
    const html = '<meta http-equiv="Content-Security-Policy" content="script-src \'sha256-existing\'"><body>';
    expect(enableComposerFileBridge(html)).toBe(html);
  });

  it('relays a drop and a clipboard image from the sandbox with a matching CSP hash', () => {
    const html = enableComposerFileBridge('<html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'sha256-existing\'"></head><body></body></html>');
    const script = /<script>([\s\S]+)<\/script>/u.exec(html)![1]!;
    expect(html).toContain(`'sha256-${createHash('sha256').update(script).digest('base64')}' 'sha256-existing'`);
    const callbacks = new Map<string, (event: unknown) => void>();
    const postMessage = vi.fn();
    runInNewContext(script, { parent: { postMessage }, window: { addEventListener: (type: string, cb: (event: unknown) => void) => callbacks.set(type, cb) } });
    const preventDefault = vi.fn();
    const transfer = { types: ['Files'], files: [image, document], items: [] };
    callbacks.get('dragover')!({ dataTransfer: transfer, preventDefault });
    callbacks.get('drop')!({ dataTransfer: transfer, preventDefault });
    callbacks.get('paste')!({ clipboardData: { files: [document, image], items: [] }, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(3);
    expect(postMessage.mock.calls.map(([message]) => message.type)).toEqual(['enter', 'leave', 'file', 'file']);
    expect(postMessage.mock.calls.slice(2).map(([message]) => message.files)).toEqual([[image, document], [document, image]]);
  });
});
