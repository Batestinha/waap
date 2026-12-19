import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { createEmptyHistoryState } from '@lexical/history';
import { createPortal } from 'react-dom';
import { Button } from '#ui';
import { Bold, Italic, Strikethrough, CodeXml, Code, TextQuote, List, ListOrdered } from '../../components/ActionSymbols';
import {
  $addUpdateTag, $getNodeByKey, $getRoot, $getSelection, $isRangeSelection, $setSelection, $setState,
  CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_HIGH, COPY_COMMAND, CUT_COMMAND, DELETE_CHARACTER_COMMAND, HISTORY_PUSH_TAG,
  KEY_ARROW_DOWN_COMMAND, KEY_ARROW_UP_COMMAND, KEY_DOWN_COMMAND, KEY_ESCAPE_COMMAND, KEY_TAB_COMMAND, RootNode, SKIP_DOM_SELECTION_TAG, type RangeSelection,
} from 'lexical';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import {
  $composerOffset, $deleteComposerMention, $formatComposer, $insertComposerText, $readComposer, $selectComposer, $styleComposer, $writeComposer,
  ComposerMentionNode, composerMentionAll, type ComposerMember, type ComposerValue,
} from './composerDocument';
import { $chooseComposerMention, $composerMentionQuery, matchComposerMembers, registerComposerEnter, registerComposerPaste, type MentionQuery } from './composerInteractions';
import { emojiCompletionQuery, loadEmojiCatalog, readEmojiTone, rememberEmoji, tonedEmoji, type EmojiCatalog, type EmojiEntry } from './emoji/emojiCatalog';
import { matchQuickReplies, quickReplyQuery, type QuickReply } from './quickReplies';
import { composerShortcut, type ComposerFormat } from './composerFormatting';

const FORMATS = [
  { format: 'bold', en: 'Bold (Ctrl+B)', pt: 'Negrito (Ctrl+B)', icon: Bold },
  { format: 'italic', en: 'Italic (Ctrl+I)', pt: 'Itálico (Ctrl+I)', icon: Italic },
  { format: 'strike', en: 'Strikethrough (Ctrl+Shift+X)', pt: 'Rasurado (Ctrl+Shift+X)', icon: Strikethrough },
  { format: 'monospace', en: 'Monospace (Ctrl+Shift+M)', pt: 'Monoespaçado (Ctrl+Shift+M)', icon: CodeXml },
  { format: 'code', en: 'Inline code', pt: 'Código em linha', icon: Code },
  { format: 'quote', en: 'Quote', pt: 'Citação', icon: TextQuote },
  { format: 'bullet', en: 'Bulleted list', pt: 'Lista com marcas', icon: List },
  { format: 'numbered', en: 'Numbered list', pt: 'Lista numerada', icon: ListOrdered },
] as const;

export function ComposerFormatBar({ onFormat, disabled }: { onFormat(format: ComposerFormat, trusted: boolean): void; disabled?: boolean }) {
  const pt = navigator.language.startsWith('pt');
  return <div className="composer-format-bar" role="toolbar" aria-label={pt ? 'Formatação de texto' : 'Text formatting'}>
    {FORMATS.map(({ format, en, pt: portuguese, icon: Icon }) => {
      const label = pt ? portuguese : en;
      return <Button key={format} variant="text" size="small" icon={<Icon size={16}/>} aria-label={label} title={label}
        disabled={Boolean(disabled)} onMouseDown={event => event.preventDefault()} onClick={event => onFormat(format, event.nativeEvent.isTrusted)}/>;
    })}
  </div>;
}

interface ComposerEditorProps {
  label: string;
  placeholder: string;
  disabled: boolean;
  formattable: boolean;
  sendOnEnter: boolean;
  members?: ComposerMember[] | undefined;
  loadQuickReplies?: ((signal: AbortSignal) => Promise<QuickReply[]>) | undefined;
  value: ComposerValue;
  handleRef: RefObject<ComposerEditorHandle | null>;
  onChange(value: ComposerValue, trusted: boolean): void;
  onSend(): void;
  onEditLast?: (() => boolean) | undefined;
}

export interface ComposerEditorHandle {
  focus(): void;
  insert(text: string, trusted: boolean, keepFocus?: boolean): void;
  format(format: ComposerFormat, trusted: boolean): void;
  mentionAll(checked: boolean, trusted: boolean): void;
}

export function ComposerEditor(props: ComposerEditorProps) {
  const initial = useRef(props.value);
  const config = useMemo(() => ({
    namespace: 'waap-chats-composer',
    nodes: [ComposerMentionNode],
    editable: !props.disabled,
    onError: (error: Error) => { throw error; },
    editorState: () => { $writeComposer(initial.current); $styleComposer(); },
  }), []);
  return <LexicalComposer initialConfig={config}><ComposerEditorContent {...props}/></LexicalComposer>;
}

const externalValue = 'composer-external-value';
const operatorEdit = 'composer-operator-edit';
const inputEvents = ['beforeinput', 'input', 'compositionend', 'keydown', 'cut', 'paste', 'drop'];

function equalValue(a: ComposerValue, b: ComposerValue) {
  return a.text === b.text && a.mentionAll === b.mentionAll && a.tokens.length === b.tokens.length &&
    a.tokens.every((token, index) => {
      const other = b.tokens[index];
      return token.offset === other?.offset && token.value === other.value && token.label === other.label;
    });
}

function queryKey(match: MentionQuery) {
  return `${match.start}:${match.query}`;
}

type EmojiQuery = NonNullable<ReturnType<typeof emojiCompletionQuery>>;
type Completion =
  | { kind: 'mention'; match: MentionQuery; choices: Array<ComposerMember | null> }
  | { kind: 'emoji'; match: EmojiQuery; choices: EmojiEntry[]; failed: boolean; loading: boolean }
  | { kind: 'quick-reply'; match: MentionQuery; choices: QuickReply[]; loading: boolean };

function completionKey(open: Completion) {
  return open.kind === 'emoji' ? emojiQueryKey(open.match) : `${open.kind}:${queryKey(open.match)}`;
}

function emojiQueryKey(match: EmojiQuery) {
  return `emoji:${queryKey(match)}${match.closed ? ':' : ''}`;
}

function $emojiQuery() {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
  return emojiCompletionQuery($readComposer(true).text, $composerOffset(selection.anchor, true));
}

function $quickReplyQuery() {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
  return quickReplyQuery($readComposer().text, $composerOffset(selection.anchor, false));
}

function $chooseEmoji(match: EmojiQuery, entry: EmojiEntry) {
  $addUpdateTag(HISTORY_PUSH_TAG);
  $selectComposer(match.start, match.end).insertText(tonedEmoji(entry, readEmojiTone()));
  rememberEmoji(entry);
}

function popupStyle(rect: DOMRect, width: number) {
  return { left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)), top: rect.top - 5 };
}

function ComposerEditorContent(props: ComposerEditorProps) {
  const [editor] = useLexicalComposerContext();
  const history = useMemo(createEmptyHistoryState, []);
  useLayoutEffect(() => {
    history.current ??= { editor, editorState: editor.getEditorState() };
  }, [editor, history]);
  const latest = useRef(props);
  latest.current = props;
  const emitted = useRef(props.value);
  // The parent echoes the original objects. Weak references let skipped echoes be collected.
  const editorValues = useRef(new WeakSet<ComposerValue>());
  const cachedSelection = useRef<RangeSelection | null>(null);
  const chooseByPointer = useRef<(index: number, trusted: boolean) => void>(() => {});
  const toolbar = useRef<HTMLDivElement>(null);
  const dismissedQuery = useRef<string | null>(null);
  const highlighted = useRef(0);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [menu, setMenu] = useState<(Completion & { rect: DOMRect }) | null>(null);
  const retryEmoji = useRef<() => void>(() => {});
  const [selectionRect, setSelectionRect] = useState<DOMRect | null>(null);
  const listbox = useRef<HTMLDivElement>(null);
  const trustedInput = useRef(false);
  const pt = navigator.language.startsWith('pt');
  const all = pt ? 'Todos' : 'Everyone';
  const listId = `chat-composer-${menu?.kind === 'mention' || !menu ? 'mentions' : menu.kind}`;

  useEffect(() => {
    editor.setEditable(!props.disabled);
    if (props.disabled) {
      setMenu(null);
      setSelectionRect(null);
    }
  }, [editor, props.disabled]);

  useEffect(() => {
    if (props.value === emitted.current || editorValues.current.has(props.value)) return;
    emitted.current = props.value;
    cachedSelection.current = null;
    dismissedQuery.current = null;
    setMenu(null);
    setSelectionRect(null);
    editor.update(() => {
      $writeComposer(props.value);
      $setSelection(null);
    }, { tag: externalValue, discrete: true });
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
    history.current = { editor, editorState: editor.getEditorState() };
  }, [editor, history, props.value]);

  useEffect(() => {
    let root: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function trust(event: Event) {
      trustedInput.current = event.isTrusted;
      clearTimeout(timer);
      timer = setTimeout(() => { trustedInput.current = false; }, 0);
    }
    function listen(element: HTMLElement | null, enabled: boolean) {
      for (const type of inputEvents) {
        if (enabled) element?.addEventListener(type, trust, true);
        else element?.removeEventListener(type, trust, true);
      }
    }
    const unregister = editor.registerRootListener((next, previous) => {
      listen(previous, false);
      listen(next, true);
      root = next;
    });
    return () => {
      unregister();
      listen(root, false);
      clearTimeout(timer);
    };
  }, [editor]);

  useEffect(() => editor.registerNodeTransform(RootNode, () => {
    if (!editor.isComposing()) $styleComposer();
  }), [editor]);

  useEffect(() => {
    let catalog: EmojiCatalog | undefined;
    let loadState: 'idle' | 'loading' | 'failed' = 'idle';
    let mounted = true;
    let lastQuery: string | null = null;
    let replies: QuickReply[] = [];
    let replyRead: AbortController | undefined;
    let repliesLoading = false;
    function loadReplies() {
      const load = latest.current.loadQuickReplies;
      if (!load || replyRead) return;
      const controller = new AbortController();
      replyRead = controller;
      repliesLoading = true;
      void load(controller.signal).then(result => {
        if (!controller.signal.aborted) replies = result;
      }).catch(() => {}).finally(() => {
        if (controller.signal.aborted) return;
        repliesLoading = false;
        editor.getEditorState().read(updatePopup);
      });
    }
    const startLoading = () => {
      if (loadState === 'loading') return;
      loadState = 'loading';
      void loadEmojiCatalog().then(data => {
        if (!mounted) return;
        catalog = data;
        const root = editor.getRootElement();
        if (root?.contains(document.activeElement)) {
          editor.update(replaceExactEmoji, { discrete: true, tag: operatorEdit });
          editor.getEditorState().read(updatePopup);
        }
      }, () => {
        if (!mounted) return;
        loadState = 'failed';
        editor.getEditorState().read(updatePopup);
      });
    };
    retryEmoji.current = startLoading;

    function replaceExactEmoji() {
      if (latest.current.disabled || editor.isComposing()) return;
      const match = $emojiQuery();
      const entry = match?.closed && catalog?.exact(match.query);
      if (match && entry && emojiQueryKey(match) !== dismissedQuery.current) $chooseEmoji(match, entry);
    }

    function openQuery(): Completion | null {
      const { members, disabled, loadQuickReplies } = latest.current;
      if (disabled || editor.isComposing()) return null;
      const quick = loadQuickReplies && $quickReplyQuery();
      if (quick) {
        const choices = matchQuickReplies(replies, quick.query);
        const open = { kind: 'quick-reply' as const, match: quick, choices, loading: repliesLoading };
        return (choices.length || repliesLoading) && completionKey(open) !== dismissedQuery.current ? open : null;
      }
      const emoji = $emojiQuery();
      if (emoji) {
        const choices = !emoji.closed ? catalog?.search(emoji.query, 8) ?? [] : [];
        const open = {
          kind: 'emoji' as const, match: emoji, choices, failed: loadState === 'failed', loading: !catalog && loadState === 'loading',
        };
        return (choices.length || open.failed || open.loading) && completionKey(open) !== dismissedQuery.current ? open : null;
      }
      const match = members && $composerMentionQuery();
      if (!match) return null;
      const choices = matchComposerMembers(members, all, match.query);
      const open = { kind: 'mention' as const, match, choices };
      // A space after an unmatched query ends the mention instead of keeping the menu over normal prose.
      return completionKey(open) !== dismissedQuery.current && (choices.length || !/\s/u.test(match.query)) ? open : null;
    }
    function highlight(index: number) {
      highlighted.current = index;
      setHighlightedIndex(index);
    }
    function choose(index: number) {
      const open = openQuery();
      if (!open) return false;
      if (open.kind === 'emoji') {
        const choice = open.choices[index];
        if (!choice) {
          if (open.failed) startLoading();
          return open.failed || open.loading;
        }
        $chooseEmoji(open.match, choice);
      } else if (open.kind === 'quick-reply') {
        const choice = open.choices[index];
        if (!choice) return open.loading;
        $addUpdateTag(HISTORY_PUSH_TAG);
        $selectComposer(open.match.start, open.match.end);
        $insertComposerText(choice.text);
      } else {
        const choice = open.choices[index];
        if (choice === undefined) return true;
        $chooseComposerMention(open.match, choice);
      }
      highlight(0);
      setMenu(null);
      return true;
    }
    function move(event: KeyboardEvent, step: number) {
      if (event.isComposing || event.keyCode === 229) return false;
      const open = openQuery();
      if (!open?.choices.length) return false;
      event.preventDefault();
      highlight((highlighted.current + step + open.choices.length) % open.choices.length);
      return true;
    }
    function mutate(action: () => void, trusted: boolean, keepFocus = false) {
      if (latest.current.disabled) return;
      editor.update(() => {
        const previous = cachedSelection.current;
        if (!$isRangeSelection($getSelection()) && previous &&
          $getNodeByKey(previous.anchor.key)?.isAttached() && $getNodeByKey(previous.focus.key)?.isAttached()) {
          $setSelection(previous.clone());
        }
        if (trusted) $addUpdateTag(operatorEdit);
        if (keepFocus) $addUpdateTag(SKIP_DOM_SELECTION_TAG);
        action();
      }, { tag: HISTORY_PUSH_TAG, discrete: true });
      if (!keepFocus) editor.focus();
    }
    props.handleRef.current = {
      focus: () => editor.focus(),
      insert: (text, trusted, keepFocus) => mutate(() => $insertComposerText(text), trusted, keepFocus),
      format: (format, trusted) => mutate(() => $formatComposer(format), trusted),
      mentionAll: (checked, trusted) => mutate(() => $setState($getRoot(), composerMentionAll, checked), trusted),
    };

    function updatePopup() {
      if (typeof document === 'undefined' || toolbar.current?.contains(document.activeElement)) return;
      const root = editor.getRootElement();
      const native = root?.ownerDocument.getSelection();
      const selection = $getSelection();
      if (latest.current.disabled || !root?.contains(document.activeElement) ||
        !$isRangeSelection(selection) || !native?.rangeCount || !root.contains(native.anchorNode)) {
        setMenu(null);
        setSelectionRect(null);
        return;
      }
      const rect = native.getRangeAt(0).getBoundingClientRect();
      if (!editor.isComposing()) {
        const quick = latest.current.loadQuickReplies && $quickReplyQuery();
        if (quick) loadReplies();
        else {
          replyRead?.abort();
          replyRead = undefined;
          repliesLoading = false;
          replies = [];
        }
        const emoji = quick ? null : $emojiQuery();
        if (emoji && loadState === 'idle') startLoading();
        const mention = quick || emoji ? null : $composerMentionQuery();
        const current = quick ? `quick-reply:${queryKey(quick)}` : emoji ? emojiQueryKey(emoji)
          : mention ? `mention:${queryKey(mention)}` : null;
        if (current !== dismissedQuery.current) dismissedQuery.current = null;
      }
      const open = openQuery();
      const key = open ? completionKey(open) : null;
      if (key !== lastQuery || (open && highlighted.current >= open.choices.length && highlighted.current !== 0)) highlight(0);
      lastQuery = key;
      setMenu(open ? { ...open, rect } : null);
      setSelectionRect(!selection.isCollapsed() && latest.current.formattable ? rect : null);
    }

    const unregister = [
      editor.registerUpdateListener(({ editorState, tags, dirtyElements, dirtyLeaves }) => editorState.read(() => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) cachedSelection.current = selection.clone();
        if (!tags.has(externalValue) && (dirtyElements.size || dirtyLeaves.size)) {
          const value = $readComposer();
          if (!equalValue(value, emitted.current)) {
            emitted.current = value;
            editorValues.current.add(value);
            latest.current.onChange(value, trustedInput.current || tags.has(operatorEdit));
          }
        }
        updatePopup();
      })),
      editor.registerNodeTransform(RootNode, replaceExactEmoji),
      registerComposerEnter(editor, {
        chooseMention: () => choose(highlighted.current),
        sendOnEnter: () => latest.current.sendOnEnter,
        send: () => latest.current.onSend(),
      }),
      editor.registerCommand(DELETE_CHARACTER_COMMAND, $deleteComposerMention, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(KEY_TAB_COMMAND, event => {
        if (event.shiftKey || event.isComposing || event.keyCode === 229 || !openQuery()?.choices.length || !choose(highlighted.current)) return false;
        event.preventDefault();
        return true;
      }, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(KEY_ARROW_UP_COMMAND, event => {
        if (move(event, -1)) return true;
        if (latest.current.disabled || event.repeat || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
          event.isComposing || event.keyCode === 229 || editor.isComposing() || $readComposer().text ||
          !latest.current.onEditLast?.()) return false;
        event.preventDefault();
        return true;
      }, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(KEY_ARROW_DOWN_COMMAND, event => move(event, 1), COMMAND_PRIORITY_HIGH),
      editor.registerCommand(KEY_ESCAPE_COMMAND, event => {
        if (event.isComposing || event.keyCode === 229) return false;
        const open = openQuery();
        if (!open) return false;
        dismissedQuery.current = completionKey(open);
        setMenu(null);
        highlight(0);
        event.preventDefault();
        event.stopPropagation();
        return true;
      }, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(KEY_DOWN_COMMAND, event => {
        if (event.isComposing || event.keyCode === 229 || !latest.current.formattable) return false;
        if (event.shiftKey && event.key === 'F10' && toolbar.current) {
          event.preventDefault();
          toolbar.current.querySelector('button')?.focus();
          return true;
        }
        const format = composerShortcut(event);
        if (!format) return false;
        event.preventDefault();
        $addUpdateTag(HISTORY_PUSH_TAG);
        $formatComposer(format);
        return true;
      }, COMMAND_PRIORITY_HIGH),
      registerComposerPaste(editor),
      ...([COPY_COMMAND, CUT_COMMAND] as const).map(command => editor.registerCommand(command, event => {
        if (!event || !('clipboardData' in event) || !event.clipboardData) return false;
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || selection.isCollapsed()) return false;
        const anchor = $composerOffset(selection.anchor, false);
        const focus = $composerOffset(selection.focus, false);
        event.preventDefault();
        event.clipboardData.setData('text/plain', $readComposer().text.slice(Math.min(anchor, focus), Math.max(anchor, focus)));
        if (command === CUT_COMMAND) {
          $addUpdateTag(HISTORY_PUSH_TAG);
          selection.removeText();
        }
        return true;
      }, COMMAND_PRIORITY_HIGH)),
    ];
    // Pointer selection uses the same range replacement as the keyboard commands.
    chooseByPointer.current = (index, trusted) => mutate(() => choose(index), trusted);
    return () => {
      mounted = false;
      replyRead?.abort();
      unregister.forEach(remove => remove());
      props.handleRef.current = null;
    };
  }, [editor, all, props.handleRef]);

  useEffect(() => {
    listbox.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [menu && completionKey(menu), highlightedIndex]);

  const chooseMention = (event: MouseEvent, index: number) => chooseByPointer.current(index, event.nativeEvent.isTrusted);
  return <div className="composer-editor" onBlur={event => {
    if (toolbar.current?.contains(event.relatedTarget) || event.currentTarget.contains(event.relatedTarget)) return;
    setMenu(null);
    setSelectionRect(null);
  }}>
    <PlainTextPlugin contentEditable={<ContentEditable className="composer-editor-input" role="textbox"
      aria-label={props.label} enterKeyHint={props.sendOnEnter ? 'send' : 'enter'} aria-multiline aria-disabled={props.disabled} aria-placeholder={props.placeholder}
      aria-autocomplete="list" aria-controls={menu ? listId : undefined}
      aria-activedescendant={menu?.choices.length ? `${listId}-${highlightedIndex}` : undefined}
      aria-keyshortcuts={props.formattable ? 'Shift+F10' : undefined}
      placeholder={<div className="composer-editor-placeholder">{props.placeholder}</div>}/>}
      ErrorBoundary={LexicalErrorBoundary}/>
    <HistoryPlugin externalHistoryState={history}/>
    {menu?.kind === 'mention' && createPortal(<div className="composer-floating composer-mention-menu" style={popupStyle(menu.rect, 244)}>
      <div id={listId} ref={listbox} role="listbox" aria-label={pt ? 'Sugestões de menções' : 'Mention suggestions'}>
        {menu.choices.map((choice, index) => <Button key={choice?.value ?? 'all'} id={`${listId}-${index}`} role="option" tabIndex={-1}
          variant={index === highlightedIndex ? 'primary' : 'text'} aria-selected={index === highlightedIndex}
          onMouseDown={event => event.preventDefault()} onClick={event => chooseMention(event, index)}>
          <span>{choice?.label ?? all}</span>{choice && <small>{choice.value.split('@')[0]}</small>}
        </Button>)}
      </div>
      {!menu.choices.length && <span role="status">{pt ? 'Nenhum membro encontrado' : 'No matching members'}</span>}
    </div>, document.body)}
    {menu?.kind === 'quick-reply' && createPortal(<div className="composer-floating composer-mention-menu" style={popupStyle(menu.rect, 244)}>
      <div id={listId} ref={listbox} role="listbox" aria-label={pt ? 'Respostas rápidas' : 'Quick replies'}>
        {menu.choices.map((reply, index) => <Button key={index} id={`${listId}-${index}`} role="option" tabIndex={-1}
          className="composer-quick-reply-option" variant={index === highlightedIndex ? 'primary' : 'text'}
          aria-selected={index === highlightedIndex} onMouseDown={event => event.preventDefault()} onClick={event => chooseMention(event, index)}>
          <span>/{reply.shortcut}</span><small>{reply.text}</small>
        </Button>)}
      </div>
      {menu.loading && <span role="status">{pt ? 'A carregar respostas rápidas…' : 'Loading quick replies…'}</span>}
    </div>, document.body)}
    {menu?.kind === 'emoji' && createPortal(<div className="composer-floating composer-mention-menu composer-emoji-menu"
      style={popupStyle(menu.rect, 244)}>
      <div id={listId} ref={listbox} role="listbox" aria-label={pt ? 'Sugestões de emojis' : 'Emoji suggestions'}>
        {menu.choices.map((choice, index) => {
          const emoji = tonedEmoji(choice, readEmojiTone());
          return <Button key={choice[0]} id={`${listId}-${index}`} role="option" tabIndex={-1}
            variant={index === highlightedIndex ? 'primary' : 'text'} aria-selected={index === highlightedIndex}
            onMouseDown={event => event.preventDefault()} onClick={event => chooseMention(event, index)}>
            <span>{emoji} {choice[pt ? 2 : 1]}</span>
          </Button>;
        })}
      </div>
      {menu.loading && <span role="status">{pt ? 'A carregar emojis…' : 'Loading emoji…'}</span>}
      {menu.failed && <div className="emoji-picker-status" role="status">
        <span>{pt ? 'Não foi possível carregar os emojis.' : 'Could not load emoji.'}</span>
        <Button size="small" aria-keyshortcuts="Enter" onMouseDown={event => event.preventDefault()} onClick={() => retryEmoji.current()}>
          {pt ? 'Tentar novamente' : 'Retry'}
        </Button>
      </div>}
    </div>, document.body)}
    {selectionRect && createPortal(<div ref={toolbar} className="composer-floating composer-selection-toolbar"
      style={popupStyle(selectionRect, window.matchMedia('(pointer: coarse)').matches ? 382 : 286)}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          const previous = cachedSelection.current;
          if (previous) editor.update(() => $setSelection(previous.clone()));
          editor.focus();
        }
      }}>
      <ComposerFormatBar onFormat={(format, trusted) => props.handleRef.current?.format(format, trusted)}/>
    </div>, document.body)}
  </div>;
}
