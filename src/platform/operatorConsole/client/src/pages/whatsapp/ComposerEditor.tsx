import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { createEmptyHistoryState } from '@lexical/history';
import { createPortal } from 'react-dom';
import { Button } from '#ui';
import { Bold, Italic, Strikethrough, CodeXml, Code, TextQuote, List, ListOrdered } from '../../components/ActionSymbols';
import {
  $addUpdateTag, $getNodeByKey, $getRoot, $getSelection, $isRangeSelection, $setSelection, $setState,
  CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_HIGH, COPY_COMMAND, CUT_COMMAND, DELETE_CHARACTER_COMMAND, HISTORY_PUSH_TAG,
  KEY_ARROW_DOWN_COMMAND, KEY_ARROW_UP_COMMAND, KEY_DOWN_COMMAND, KEY_ESCAPE_COMMAND, KEY_TAB_COMMAND, RootNode, type RangeSelection,
} from 'lexical';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import {
  $composerOffset, $deleteComposerMention, $formatComposer, $insertComposerText, $readComposer, $styleComposer, $writeComposer,
  ComposerMentionNode, composerMentionAll, type ComposerMember, type ComposerValue,
} from './composerDocument';
import { $chooseComposerMention, $composerMentionQuery, matchComposerMembers, registerComposerEnter, registerComposerPaste, type MentionQuery } from './composerInteractions';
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
  value: ComposerValue;
  handleRef: RefObject<ComposerEditorHandle | null>;
  onChange(value: ComposerValue, trusted: boolean): void;
  onSend(): void;
  onEditLast?: (() => boolean) | undefined;
}

export interface ComposerEditorHandle {
  focus(): void;
  insert(text: string, trusted: boolean): void;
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
  const [menu, setMenu] = useState<{ key: string; choices: Array<ComposerMember | null>; rect: DOMRect } | null>(null);
  const [selectionRect, setSelectionRect] = useState<DOMRect | null>(null);
  const listbox = useRef<HTMLDivElement>(null);
  const trustedInput = useRef(false);
  const pt = navigator.language.startsWith('pt');
  const all = pt ? 'Todos' : 'All';
  const listId = 'chat-composer-mentions';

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
    const currentQuery = (): MentionQuery | null => {
      const { members, disabled } = latest.current;
      if (!members || disabled || editor.isComposing()) return null;
      const match = $composerMentionQuery();
      return match && queryKey(match) !== dismissedQuery.current ? match : null;
    };
    const choicesFor = (match: MentionQuery) => matchComposerMembers(latest.current.members ?? [], all, match.query);
    const openQuery = () => {
      const match = currentQuery();
      if (!match) return null;
      const choices = choicesFor(match);
      // A space after an unmatched query ends the mention instead of keeping the menu over normal prose.
      return choices.length || !/\s/u.test(match.query) ? { match, choices } : null;
    };
    function highlight(index: number) {
      highlighted.current = index;
      setHighlightedIndex(index);
    }
    function choose(index: number) {
      const open = openQuery();
      if (!open) return false;
      const choice = open.choices[index];
      if (choice !== undefined) {
        $chooseComposerMention(open.match, choice);
        highlight(0);
        setMenu(null);
      }
      return true;
    }
    function move(event: KeyboardEvent, step: number) {
      const open = openQuery();
      if (!open?.choices.length) return false;
      event.preventDefault();
      highlight((highlighted.current + step + open.choices.length) % open.choices.length);
      return true;
    }
    function mutate(action: () => void, trusted: boolean) {
      if (latest.current.disabled) return;
      editor.update(() => {
        const previous = cachedSelection.current;
        if (!$isRangeSelection($getSelection()) && previous &&
          $getNodeByKey(previous.anchor.key)?.isAttached() && $getNodeByKey(previous.focus.key)?.isAttached()) {
          $setSelection(previous.clone());
        }
        if (trusted) $addUpdateTag(operatorEdit);
        action();
      }, { tag: HISTORY_PUSH_TAG, discrete: true });
      editor.focus();
    }
    props.handleRef.current = {
      focus: () => editor.focus(),
      insert: (text, trusted) => mutate(() => $insertComposerText(text), trusted),
      format: (format, trusted) => mutate(() => $formatComposer(format), trusted),
      mentionAll: (checked, trusted) => mutate(() => $setState($getRoot(), composerMentionAll, checked), trusted),
    };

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
        if (toolbar.current?.contains(document.activeElement)) return;
        const root = editor.getRootElement();
        const native = root?.ownerDocument.getSelection();
        if (latest.current.disabled || !root?.contains(document.activeElement) ||
          !$isRangeSelection(selection) || !native?.rangeCount || !root.contains(native.anchorNode)) {
          setMenu(null);
          setSelectionRect(null);
          return;
        }
        const rect = native.getRangeAt(0).getBoundingClientRect();
        const open = openQuery();
        if (dismissedQuery.current) {
          const match = $composerMentionQuery();
          if (!match || queryKey(match) !== dismissedQuery.current) dismissedQuery.current = null;
        }
        if (open) {
          const key = queryKey(open.match);
          if (highlighted.current >= open.choices.length) highlight(0);
          setMenu({ key, rect, choices: open.choices });
        } else setMenu(null);
        setSelectionRect(!selection.isCollapsed() && latest.current.formattable ? rect : null);
      })),
      registerComposerEnter(editor, {
        chooseMention: () => choose(highlighted.current),
        sendOnEnter: () => latest.current.sendOnEnter,
        send: () => latest.current.onSend(),
      }),
      editor.registerCommand(DELETE_CHARACTER_COMMAND, $deleteComposerMention, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(KEY_TAB_COMMAND, event => {
        if (event.shiftKey || !openQuery()?.choices.length || !choose(highlighted.current)) return false;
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
        const open = openQuery();
        if (!open) return false;
        dismissedQuery.current = queryKey(open.match);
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
      unregister.forEach(remove => remove());
      props.handleRef.current = null;
    };
  }, [editor, all, props.handleRef]);

  useEffect(() => {
    listbox.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [menu?.key, highlightedIndex]);

  const chooseMention = (event: MouseEvent, index: number) => chooseByPointer.current(index, event.nativeEvent.isTrusted);
  return <div className="composer-editor" onBlur={event => {
    if (toolbar.current?.contains(event.relatedTarget) || event.currentTarget.contains(event.relatedTarget)) return;
    setMenu(null);
    setSelectionRect(null);
  }}>
    <PlainTextPlugin contentEditable={<ContentEditable className="composer-editor-input" role="textbox"
      aria-label={props.label} enterKeyHint={props.sendOnEnter ? 'send' : 'enter'} aria-multiline aria-disabled={props.disabled} aria-placeholder={props.placeholder}
      aria-autocomplete={props.members ? 'list' : undefined} aria-controls={menu ? listId : undefined}
      aria-activedescendant={menu?.choices.length ? `${listId}-${highlightedIndex}` : undefined}
      aria-keyshortcuts={props.formattable ? 'Shift+F10' : undefined}
      placeholder={<div className="composer-editor-placeholder">{props.placeholder}</div>}/>}
      ErrorBoundary={LexicalErrorBoundary}/>
    <HistoryPlugin externalHistoryState={history}/>
    {menu && createPortal(<div className="composer-floating composer-mention-menu" style={popupStyle(menu.rect, 244)}>
      <div id={listId} ref={listbox} role="listbox" aria-label={pt ? 'Sugestões de menções' : 'Mention suggestions'}>
        {menu.choices.map((choice, index) => <Button key={choice?.value ?? 'all'} id={`${listId}-${index}`} role="option" tabIndex={-1}
          variant={index === highlightedIndex ? 'primary' : 'text'} aria-selected={index === highlightedIndex}
          onMouseDown={event => event.preventDefault()} onClick={event => chooseMention(event, index)}>
          <span>{choice?.label ?? all}</span>{choice && <small>{choice.value.split('@')[0]}</small>}
        </Button>)}
      </div>
      {!menu.choices.length && <span role="status">{pt ? 'Nenhum membro encontrado' : 'No matching members'}</span>}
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
