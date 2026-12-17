import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Alert, Button, Input, Popover, Space, Typography } from '@m3/ui';
import { AtSign } from 'lucide-react';
import {
  $getNearestNodeFromDOMNode, $createParagraphNode, $createTextNode, $createLineBreakNode, $createRangeSelection, $getNodeByKey, $getRoot, $getSelection, $setSelection,
  $isRangeSelection, $isElementNode, $isLineBreakNode, TextNode, KEY_ENTER_COMMAND, COMMAND_PRIORITY_HIGH,
  PASTE_COMMAND, COPY_COMMAND, CUT_COMMAND, type BaseSelection, type PointType, type EditorConfig, type LexicalNode, type NodeKey, type SerializedTextNode
} from 'lexical';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { LexicalTypeaheadMenuPlugin, MenuOption, useBasicTypeaheadTriggerMatch } from '@lexical/react/LexicalTypeaheadMenuPlugin';
import { api, errorMessage } from '../api/client';
import { parseValueTemplate, serializeTemplateMention, templateDirectiveEnd,
  type TemplateMentionReference, type TemplateMentionCapabilities } from '../../../../templates/conditionalTemplate';
import { templateChipSegments } from './templateChips';

export interface TemplateMentionScope { runtimeBindingId?: string | undefined; scopeId?: string | undefined; pluginId?: string | undefined }
export const TemplateMentionScopeContext = createContext<TemplateMentionScope>({});
export const TemplateBuilderCapabilitiesContext = createContext<{ dialect?: 'conditional-values-v2' | undefined; mentions?: TemplateMentionCapabilities | undefined }>({});
export interface TemplateEditorHandle { insert(source: string, commit?: boolean): void; selectedText(): string }
interface MentionChoice { reference: TemplateMentionReference; label: string; description?: string }
interface MentionPage { items: MentionChoice[]; nextOffset?: number }

/** Atomic text entity: visible names and persisted identity references are separate. */
export class TemplateMentionNode extends TextNode {
  __reference: TemplateMentionReference;
  static getType(): string { return 'template-mention'; }
  static clone(node: TemplateMentionNode): TemplateMentionNode { return new TemplateMentionNode(node.__reference, node.__key); }
  constructor(reference: TemplateMentionReference, key?: NodeKey) {
    super(reference.kind === 'all' ? '@all' : `@${reference.label ?? reference.id}`, key);
    this.__reference = reference; this.__mode = 1;
  }
  static importJSON(value: SerializedTextNode & { reference: TemplateMentionReference }): TemplateMentionNode {
    return new TemplateMentionNode(value.reference);
  }
  exportJSON(): SerializedTextNode & { reference: TemplateMentionReference } {
    return { ...super.exportJSON(), type: 'template-mention', version: 1, reference: this.__reference };
  }
  createDOM(config: EditorConfig): HTMLElement {
    const element = super.createDOM(config); element.classList.add('template-mention-chip');
    element.setAttribute('title', this.__reference.kind === 'all' ? 'All members of the destination group' : this.__reference.id);
    return element;
  }
  isTextEntity(): boolean { return true; }
  canInsertTextBefore(): boolean { return false; }
  canInsertTextAfter(): boolean { return false; }
}

/** 12-09: a `{variable}` shown as its label; the source keeps the token. */
export class TemplateVariableNode extends TextNode {
  __token: string;
  static getType(): string { return 'template-variable'; }
  static clone(node: TemplateVariableNode): TemplateVariableNode { return new TemplateVariableNode(node.__token, node.__text, node.__key); }
  constructor(token: string, label?: string, key?: NodeKey) {
    super(label || token, key);
    this.__token = token; this.__mode = 1;
  }
  static importJSON(value: SerializedTextNode & { token: string }): TemplateVariableNode { return new TemplateVariableNode(value.token, value.text); }
  exportJSON(): SerializedTextNode & { token: string } { return { ...super.exportJSON(), type: 'template-variable', version: 1, token: this.__token }; }
  createDOM(config: EditorConfig): HTMLElement {
    const element = super.createDOM(config); element.classList.add('template-variable-chip');
    element.setAttribute('title', `{${this.__token}}`);
    return element;
  }
  isTextEntity(): boolean { return true; }
  canInsertTextBefore(): boolean { return false; }
  canInsertTextAfter(): boolean { return false; }
}

/** 12-09: a whole top-level `{{#if …}}…{{/if}}` block shown as one chip; clicking it opens the condition. */
export class TemplateConditionNode extends TextNode {
  __source: string;
  static getType(): string { return 'template-condition'; }
  static clone(node: TemplateConditionNode): TemplateConditionNode { return new TemplateConditionNode(node.__source, node.__text, node.__key); }
  constructor(source: string, summary?: string, key?: NodeKey) {
    super(summary || source, key);
    this.__source = source; this.__mode = 1;
  }
  static importJSON(value: SerializedTextNode & { source: string }): TemplateConditionNode { return new TemplateConditionNode(value.source, value.text); }
  exportJSON(): SerializedTextNode & { source: string } { return { ...super.exportJSON(), type: 'template-condition', version: 1, source: this.__source }; }
  createDOM(config: EditorConfig): HTMLElement {
    const element = super.createDOM(config); element.classList.add('template-condition-chip');
    element.setAttribute('data-template-condition', ''); element.setAttribute('title', 'Conditional text: click to edit');
    return element;
  }
  isTextEntity(): boolean { return true; }
  canInsertTextBefore(): boolean { return false; }
  canInsertTextAfter(): boolean { return false; }
}

/** How chips read: a variable's label, and a condition block's summary. `key` changes when either would read differently. */
export interface TemplateChipOptions {
  key: string;
  label(token: string): string | undefined;
  describe?(block: string): string;
  substitutionOnly?: boolean;
}

const isChip = (node: LexicalNode) => node instanceof TemplateMentionNode || node instanceof TemplateVariableNode || node instanceof TemplateConditionNode;

export function templateEditorSource(node: LexicalNode = $getRoot()): string {
  if (node instanceof TemplateMentionNode) return serializeTemplateMention(node.__reference);
  if (node instanceof TemplateVariableNode) return `{${node.__token}}`;
  if (node instanceof TemplateConditionNode) return node.__source;
  if ($isLineBreakNode(node)) return '\n';
  if ($isElementNode(node)) return node.getChildren().map(templateEditorSource).join(node.getType() === 'root' ? '\n' : '');
  return node.getTextContent();
}
export function templateEditorSelectedSource(): string {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || selection.isCollapsed()) return '';
  const start = selection.isBackward() ? selection.focus : selection.anchor;
  const end = selection.isBackward() ? selection.anchor : selection.focus;
  return selection.getNodes().filter(node => node instanceof TextNode || $isLineBreakNode(node)).map(node => {
    if (isChip(node) || $isLineBreakNode(node)) return templateEditorSource(node);
    const value = node.getTextContent();
    return value.slice(node.getKey() === start.key ? start.offset : 0, node.getKey() === end.key ? end.offset : value.length);
  }).join('');
}
export function templateEditorNodes(source: string, chips?: TemplateChipOptions): LexicalNode[] {
  const nodes: LexicalNode[] = [];
  const text = (value: string) => value.split('\n').forEach((line, index) => {
    if (index) nodes.push($createLineBreakNode()); if (line) nodes.push($createTextNode(line));
  });
  if (chips?.substitutionOnly) {
    let cursor = 0;
    for (const match of source.matchAll(/\{(\w+)\}/gu)) {
      text(source.slice(cursor, match.index));
      const token = match[1]!;
      nodes.push(new TemplateVariableNode(token, chips.label(token)));
      cursor = match.index + match[0].length;
    }
    text(source.slice(cursor));
    return nodes;
  }
  if (chips) {
    for (const segment of templateChipSegments(source)) {
      if (segment.kind === 'variable') nodes.push(new TemplateVariableNode(segment.token, chips.label(segment.token)));
      else if (segment.kind === 'condition') nodes.push(new TemplateConditionNode(segment.source, chips.describe?.(segment.source)));
      else if (segment.kind === 'mention') nodes.push(...templateEditorNodes(segment.source));
      else text(segment.source);
    }
    return nodes;
  }
  let cursor = 0;
  const matcher = /\{\{\s*mention\s/gu;
  for (let match = matcher.exec(source); match; match = matcher.exec(source)) {
    try {
      const end = templateDirectiveEnd(source, match.index) + 2;
      const parsed = parseValueTemplate(source.slice(match.index, end));
      if (parsed.length !== 1 || parsed[0]?.kind !== 'mention') continue;
      text(source.slice(cursor, match.index)); nodes.push(new TemplateMentionNode(parsed[0].reference));
      cursor = end; matcher.lastIndex = end;
    } catch { /* Incomplete directives remain editable text. */ }
  }
  text(source.slice(cursor)); return nodes;
}

/** Offsets in the stored text survive chip width changes and switching between raw and chip display. */
function sourceOffset(point: PointType): number {
  let node = point.getNode();
  let offset = point.offset;
  if (point.type === 'element' && $isElementNode(node)) {
    const children = node.getChildren();
    offset = children.slice(0, point.offset).reduce((sum, child) => sum + templateEditorSource(child).length, 0);
    if (node.getType() === 'root') offset += Math.min(point.offset, Math.max(0, children.length - 1));
  } else if (isChip(node)) {
    offset = point.offset === 0 ? 0 : templateEditorSource(node).length;
  }
  for (let parent = node.getParent(); parent; parent = node.getParent()) {
    const before = node.getPreviousSiblings();
    offset += before.reduce((sum, child) => sum + templateEditorSource(child).length, 0);
    if (parent.getType() === 'root') offset += before.length;
    node = parent;
  }
  return offset;
}

function restoreOffset(point: PointType, paragraph: ReturnType<typeof $createParagraphNode>, offset: number): void {
  const children = paragraph.getChildren();
  for (const [index, node] of children.entries()) {
    const length = templateEditorSource(node).length;
    if (offset > length) { offset -= length; continue; }
    if ($isLineBreakNode(node) || isChip(node)) {
      point.set(paragraph.getKey(), index + (offset > 0 ? 1 : 0), 'element');
    } else {
      point.set(node.getKey(), offset, 'text');
    }
    return;
  }
  point.set(paragraph.getKey(), children.length, 'element');
}

/** Refresh metadata in place. Only switching presentation requires rebuilding the document. */
export function refreshTemplateChips(chips: TemplateChipOptions | undefined, switchMode: boolean, cached: BaseSelection | null): BaseSelection | null {
  const current = $getSelection();
  const active = current ?? cached;
  if (!switchMode) {
    for (const node of $getRoot().getAllTextNodes()) {
      const label = node instanceof TemplateVariableNode ? (chips?.label(node.__token) || node.__token)
        : node instanceof TemplateConditionNode ? (chips?.describe?.(node.__source) || node.__source) : undefined;
      if (label === undefined || node.getTextContent() === label) continue;
      const previousLength = node.getTextContentSize();
      node.setTextContent(label);
      if ($isRangeSelection(active)) for (const point of [active.anchor, active.focus]) {
        if (point.key === node.getKey() && point.offset === previousLength) point.set(node.getKey(), label.length, 'text');
      }
    }
    return active?.clone() ?? null;
  }
  const range = $isRangeSelection(active) && $getNodeByKey(active.anchor.key)?.isAttached() && $getNodeByKey(active.focus.key)?.isAttached()
    ? [sourceOffset(active.anchor), sourceOffset(active.focus)] as const : undefined;
  const source = templateEditorSource();
  const paragraph = $createParagraphNode().append(...templateEditorNodes(source, chips));
  $getRoot().clear().append(paragraph);
  if (!range) return null;
  const restored = $createRangeSelection();
  restoreOffset(restored.anchor, paragraph, range[0]);
  restoreOffset(restored.focus, paragraph, range[1]);
  $setSelection(current ? restored : null);
  return restored.clone();
}

export interface TemplateMentionEditorProps {
  label: string; value: string; onChange(value: string): void; onCommit?: ((value: string) => void) | undefined;
  mentions?: TemplateMentionCapabilities | undefined; multiline?: boolean | undefined; disabled?: boolean | undefined;
  placeholder?: string | undefined; handleRef?: RefObject<TemplateEditorHandle | null> | undefined;
  /** 12-09: show variables and top-level conditions as chips; without it the text shows as written. */
  chips?: TemplateChipOptions | undefined;
  /** A condition chip was clicked: its position among the top-level conditions. */
  onVariableClick?: ((token: string | undefined) => void) | undefined;
  onConditionClick?: ((index: number) => void) | undefined;
}
export function TemplateMentionEditor(props: TemplateMentionEditorProps): ReactElement {
  const initial = useRef({ value: props.value, chips: props.chips });
  const config = useMemo(() => ({ namespace: 'wabp-template', nodes: [TemplateMentionNode, TemplateVariableNode, TemplateConditionNode], editable: !props.disabled,
    onError: (error: Error) => { throw error; },
    editorState: () => $getRoot().append($createParagraphNode().append(...templateEditorNodes(initial.current.value, initial.current.chips)))
  }), []);
  return <LexicalComposer initialConfig={config}><TemplateEditorContent {...props} /></LexicalComposer>;
}

function TemplateEditorContent(props: TemplateMentionEditorProps): ReactElement {
  const [editor] = useLexicalComposerContext();
  const latest = useRef(props); latest.current = props;
  const lastEmitted = useRef(props.value);
  const selection = useRef<BaseSelection | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [manualQuery, setManualQuery] = useState('');
  const choices = useMentionChoices(props.mentions, pickerOpen ? manualQuery : query);
  const trigger = useBasicTypeaheadTriggerMatch('@', { minLength: 0, maxLength: 100 });
  const insert = (source: string, commit?: boolean) => {
    editor.update(() => {
      if (selection.current) $setSelection(selection.current.clone());
      let current = $getSelection();
      if (!$isRangeSelection(current)) { $getRoot().selectEnd(); current = $getSelection(); }
      if ($isRangeSelection(current)) {
        if (source) current.insertNodes(templateEditorNodes(source, latest.current.chips));
        else current.removeText();
      }
    }, { onUpdate: () => { if (commit) latest.current.onCommit?.(editor.getEditorState().read(() => templateEditorSource())); } });
    if (!commit) editor.focus();
  };
  useEffect(() => {
    editor.setEditable(!props.disabled);
  }, [editor, props.disabled]);
  useEffect(() => editor.registerUpdateListener(({ editorState }) => {
    editorState.read(() => {
      selection.current = $getSelection()?.clone() ?? selection.current;
      const value = templateEditorSource();
      if (value !== lastEmitted.current) { lastEmitted.current = value; latest.current.onChange(value); }
    });
  }), [editor]);
  useEffect(() => {
    // Equal autosave acknowledgements never replace nodes or move the cursor.
    if (props.value === lastEmitted.current) return;
    selection.current = null;
    lastEmitted.current = props.value;
    editor.update(() => $getRoot().clear().append($createParagraphNode().append(...templateEditorNodes(props.value, latest.current.chips))), { tag: 'external-template-value' });
  }, [editor, props.value]);
  // Chips read differently (labels arrived, chips turned on or off): draw the same text again.
  const chipsKey = props.chips ? props.chips.key : '';
  const drawnChips = useRef({ key: chipsKey, enabled: Boolean(props.chips) });
  useEffect(() => {
    const enabled = Boolean(latest.current.chips);
    if (drawnChips.current.key === chipsKey && drawnChips.current.enabled === enabled) return;
    const switchMode = enabled !== drawnChips.current.enabled;
    drawnChips.current = { key: chipsKey, enabled };
    editor.update(() => {
      selection.current = refreshTemplateChips(latest.current.chips, switchMode, selection.current);
    }, { tag: 'history-merge' });
  }, [editor, chipsKey]);
  useEffect(() => {
    const click = (event: MouseEvent) => {
      const root = event.currentTarget as HTMLElement;
      if (latest.current.disabled) return;
      const variable = (event.target as HTMLElement | null)?.closest?.('.template-variable-chip');
      if (variable && latest.current.onVariableClick) {
        editor.update(() => {
          const node = $getNearestNodeFromDOMNode(variable);
          if (!(node instanceof TemplateVariableNode)) return;
          selection.current = node.select(0, node.getTextContentSize()).clone();
          latest.current.onVariableClick?.(node.__token);
        }, { discrete: true });
        return;
      }
      const chip = (event.target as HTMLElement | null)?.closest?.('[data-template-condition]');
      latest.current.onVariableClick?.(undefined);
      if (!chip) return;
      const index = [...root.querySelectorAll('[data-template-condition]')].indexOf(chip);
      if (index >= 0) latest.current.onConditionClick?.(index);
    };
    let attached: HTMLElement | null = null;
    const remove = editor.registerRootListener((root, previous) => {
      previous?.removeEventListener('click', click);
      root?.addEventListener('click', click);
      attached = root;
    });
    return () => { remove(); attached?.removeEventListener('click', click); };
  }, [editor]);
  useEffect(() => {
    if (!props.handleRef) return;
    props.handleRef.current = { insert, selectedText: () => editor.getEditorState().read(templateEditorSelectedSource) };
    return () => { if (props.handleRef) props.handleRef.current = null; };
  });
  useEffect(() => editor.registerCommand(KEY_ENTER_COMMAND, event => {
    if (latest.current.multiline) return false; event?.preventDefault(); return true;
  }, COMMAND_PRIORITY_HIGH), [editor]);
  useEffect(() => editor.registerCommand(PASTE_COMMAND, event => {
    if (!event || !('clipboardData' in event) || !event.clipboardData) return false;
    const internal = event.clipboardData.getData('application/x-wabp-template');
    const source = internal || event.clipboardData.getData('text/plain');
    if (!internal && !source.includes('{{mention ') && !(latest.current.chips && source.includes('{'))) return false;
    const current = $getSelection(); if (!$isRangeSelection(current)) return false;
    event.preventDefault(); current.insertNodes(templateEditorNodes(source, latest.current.chips)); return true;
  }, COMMAND_PRIORITY_HIGH), [editor]);
  useEffect(() => {
    const copy = (event: ClipboardEvent | KeyboardEvent | null, cut: boolean) => {
      if (!event || !('clipboardData' in event) || !event.clipboardData) return false;
      const current = $getSelection(); if (!$isRangeSelection(current) || current.isCollapsed()) return false;
      event.preventDefault();
      event.clipboardData.setData('text/plain', current.getTextContent());
      event.clipboardData.setData('application/x-wabp-template', templateEditorSelectedSource());
      if (cut) current.removeText();
      return true;
    };
    const removeCopy = editor.registerCommand(COPY_COMMAND, event => copy(event, false), COMMAND_PRIORITY_HIGH);
    const removeCut = editor.registerCommand(CUT_COMMAND, event => copy(event, true), COMMAND_PRIORITY_HIGH);
    return () => { removeCopy(); removeCut(); };
  }, [editor]);
  const options = choices.items.map(choice => new MentionOption(choice));
  return <div className="template-editor" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null) && !pickerOpen) props.onCommit?.(lastEmitted.current);
  }}>
    <PlainTextPlugin contentEditable={<ContentEditable className={`template-editor-input${props.multiline ? ' template-editor-multiline' : ''}`}
      aria-label={props.label} aria-placeholder={props.placeholder ?? 'Message template'} placeholder={<div className="template-editor-placeholder">{props.placeholder ?? 'Message template'}</div>} />}
      ErrorBoundary={LexicalErrorBoundary} />
    <HistoryPlugin />
    {props.mentions ? <>
      <Popover trigger="click" open={pickerOpen} onOpenChange={setPickerOpen} content={<Space direction="vertical" className="template-mention-picker">
        <Input autoFocus aria-label="Search mentions" placeholder="Search people and groups" value={manualQuery} onChange={event => setManualQuery(event.target.value)} />
        <MentionChoices choices={choices.items} loading={choices.loading} error={choices.error} onSelect={choice => {
          insert(serializeTemplateMention(choice.reference)); setPickerOpen(false);
        }} />
        {choices.hasMore ? <Button size="small" loading={choices.loading} onClick={choices.loadMore}>Load more</Button> : null}
      </Space>}>
        <Button size="small" disabled={Boolean(props.disabled)} icon={<AtSign size={14} />} onMouseDown={event => event.preventDefault()}>Mention</Button>
      </Popover>
      <LexicalTypeaheadMenuPlugin<MentionOption> options={options} onQueryChange={setQuery} triggerFn={trigger}
        onSelectOption={(option, queryNode, close) => {
          editor.update(() => { const mention = new TemplateMentionNode(option.choice.reference); if (queryNode) queryNode.replace(mention); else $getSelection()?.insertNodes([mention]); mention.selectNext(); }); close();
        }} menuRenderFn={(anchor, menu) => anchor.current && options.length ? createPortal(<div className="template-mention-menu" role="listbox" aria-label="Mention suggestions">
          {options.map((option, index) => <Button key={option.key} ref={option.setRefElement} role="option" aria-selected={index === menu.selectedIndex}
            type={index === menu.selectedIndex ? 'primary' : 'text'} onMouseEnter={() => menu.setHighlightedIndex(index)}
            onMouseDown={event => event.preventDefault()} onClick={() => menu.selectOptionAndCleanUp(option)}>{option.choice.label}</Button>)}
        </div>, anchor.current) : null} />
    </> : null}
  </div>;
}
class MentionOption extends MenuOption {
  constructor(readonly choice: MentionChoice) { super(serializeTemplateMention(choice.reference)); }
}
function MentionChoices(props: { choices: MentionChoice[]; loading: boolean; error: string; onSelect(choice: MentionChoice): void }): ReactElement {
  return <><Typography.Text type="secondary">{props.loading ? 'Searching…' : !props.choices.length ? 'No matching mentions' : 'Choose a person, group or dynamic target'}</Typography.Text>
    {props.error ? <Alert type="error" message={props.error} /> : null}
    {props.choices.map(choice => <Button key={serializeTemplateMention(choice.reference)} type="text" className="template-mention-option" onClick={() => props.onSelect(choice)}>
      <span>{choice.label}</span>{choice.description ? <small>{choice.description}</small> : null}
    </Button>)}</>;
}
function useMentionChoices(capabilities: TemplateMentionCapabilities | undefined, query: string | null) {
  const scope = useContext(TemplateMentionScopeContext);
  const [remote, setRemote] = useState<MentionChoice[]>([]);
  const [offset, setOffset] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { setOffset(0); setRemote([]); setNextOffset(undefined); }, [query, scope.scopeId, scope.runtimeBindingId]);
  useEffect(() => {
    if (query === null || !scope.scopeId || !scope.runtimeBindingId || (!capabilities?.people && !capabilities?.groups)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true); setError('');
      const params = new URLSearchParams({ runtimeBindingId: scope.runtimeBindingId!, scopeId: scope.scopeId!, query, offset: String(offset),
        people: String(Boolean(capabilities?.people)), groups: String(Boolean(capabilities?.groups)) });
      if (scope.pluginId) params.set('pluginId', scope.pluginId);
      api<MentionPage>(`/api/v1/operator-console/template-mentions?${params}`, { signal: controller.signal })
        .then(page => { if (!controller.signal.aborted) { setRemote(current => offset ? [...current, ...page.items] : page.items); setNextOffset(page.nextOffset); } })
        .catch(failure => { if (!controller.signal.aborted) setError(errorMessage(failure)); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, offset, scope.scopeId, scope.runtimeBindingId, scope.pluginId, capabilities?.people, capabilities?.groups]);
  const local: MentionChoice[] = [
    ...(capabilities?.all ? [{ reference: { kind: 'all' as const }, label: 'All members', description: 'Notify everyone in the destination group' }] : []),
    ...(capabilities?.targets ?? []).map(target => ({ reference: { kind: 'target' as const, id: target.id, label: target.label }, label: target.label, ...(target.description ? { description: target.description } : {}) }))
  ].filter(choice => `${choice.label} ${choice.description ?? ''}`.toLocaleLowerCase().includes((query ?? '').toLocaleLowerCase()));
  return { items: [...local, ...remote], loading, error, hasMore: nextOffset !== undefined, loadMore: () => { if (nextOffset !== undefined) setOffset(nextOffset); } };
}
