import type { ClipboardEvent, KeyboardEvent, MouseEvent, ReactElement, ReactNode } from 'react';
import { useLayoutEffect, useRef } from 'react';
import { Button, Typography } from 'antd';

export interface BuilderTemplateVariable {
  token: string;
  label: string;
}

const TOKEN_CARET_BOUNDARY = '\u200b';

export function GuidedBuilder(props: { children: ReactNode; className?: string | undefined }): ReactElement {
  return <div className={['guided-builder', props.className].filter(Boolean).join(' ')}>{props.children}</div>;
}

export function BuilderSection(props: {
  title: string;
  extra?: ReactNode | undefined;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="guided-builder-section">
      <div className="guided-builder-section-head">
        <Typography.Title level={5}>{props.title}</Typography.Title>
        {props.extra}
      </div>
      {props.children}
    </div>
  );
}

export function BuilderItemList(props: { children: ReactNode }): ReactElement {
  return <div className="guided-builder-list">{props.children}</div>;
}

export function BuilderItemCard(props: { children: ReactNode }): ReactElement {
  return <div className="guided-builder-card">{props.children}</div>;
}

export function BuilderTokenTemplateInput(props: {
  label: string;
  value: string;
  variables: BuilderTemplateVariable[];
  preview?: string | undefined;
  multiline?: boolean | undefined;
  onChange: (value: string) => void;
  onCommit?: ((value: string) => void) | undefined;
}): ReactElement {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const rangeRef = useRef<Range | null>(null);

  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor || document.activeElement === editor) {
      return;
    }
    const nextHtml = renderTemplateEditorHtml(props.value, props.variables);
    if (editor.innerHTML !== nextHtml) {
      editor.innerHTML = nextHtml;
    }
  }, [props.value, props.variables]);

  const rememberSelection = () => {
    const editor = editorRef.current;
    const selection = window.getSelection();
    if (!editor || !selection?.rangeCount) {
      return;
    }
    const range = selection.getRangeAt(0);
    if (editor.contains(range.commonAncestorContainer)) {
      rangeRef.current = range.cloneRange();
    }
  };

  const updateValue = () => {
    const editor = editorRef.current;
    if (!editor) {
      return;
    }
    props.onChange(templateStringFromEditor(editor));
    rememberSelection();
  };
  const removeTokenChip = (chip: HTMLElement) => {
    const editor = editorRef.current;
    if (!editor || !editor.contains(chip)) {
      return;
    }
    const range = document.createRange();
    range.setStartBefore(chip);
    range.collapse(true);
    const boundary = chip.nextSibling;
    chip.remove();
    if (isTokenCaretBoundaryText(boundary)) {
      boundary.remove();
    }
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    props.onChange(templateStringFromEditor(editor));
    rangeRef.current = range.cloneRange();
    editor.focus();
  };
  const onEditorClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    const chip = target.closest('.guided-template-chip');
    if (!(chip instanceof HTMLElement)) {
      return;
    }
    event.preventDefault();
    removeTokenChip(chip);
  };
  const onEditorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      const editor = editorRef.current;
      if (editor && props.multiline) {
        insertLineBreak(editor, currentEditorRange(editor) ?? rangeRef.current);
        props.onChange(templateStringFromEditor(editor));
        rememberSelection();
      }
      return;
    }
    if (event.key !== 'Backspace' && event.key !== 'Delete') {
      return;
    }
    const chip = adjacentTokenChip(editorRef.current, event.key);
    if (!chip) {
      return;
    }
    event.preventDefault();
    removeTokenChip(chip);
  };
  const onEditorPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const editor = editorRef.current;
    if (!editor) {
      return;
    }
    event.preventDefault();
    insertPlainText(editor, event.clipboardData.getData('text/plain'), currentEditorRange(editor) ?? rangeRef.current);
    props.onChange(templateStringFromEditor(editor));
    rememberSelection();
  };

  const insertToken = (token: string) => {
    const editor = editorRef.current;
    if (!editor) {
      props.onChange(`${props.value}{${token}}`);
      return;
    }
    const range = currentEditorRange(editor) ?? rangeRef.current;
    editor.focus({ preventScroll: true });
    insertTokenChip(editor, token, range);
    props.onChange(templateStringFromEditor(editor));
    rememberSelection();
  };
  const normalizeEditor = () => {
    const editor = editorRef.current;
    if (!editor) {
      return;
    }
    const value = templateStringFromEditor(editor);
    editor.innerHTML = renderTemplateEditorHtml(value, props.variables);
    props.onCommit?.(value);
  };
  return (
    <div className="guided-template-builder" data-template-builder>
      <div className="guided-template-head">
        <Typography.Text strong>{props.label}</Typography.Text>
        {props.preview ? <Typography.Text type="secondary">{props.preview}</Typography.Text> : null}
      </div>
      <div
        ref={editorRef}
        className={['guided-template-editor', props.multiline ? 'guided-template-editor-multiline' : undefined].filter(Boolean).join(' ')}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-label={props.label}
        data-placeholder="Template"
        onInput={updateValue}
        onBlur={normalizeEditor}
        onClick={onEditorClick}
        onKeyDown={onEditorKeyDown}
        onKeyUp={rememberSelection}
        onMouseUp={rememberSelection}
        onPaste={onEditorPaste}
      />
      <div className="guided-token-palette">
        {props.variables.map((variable) => (
          <Button
            key={variable.token}
            size="small"
            className="guided-token-button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => insertToken(variable.token)}
          >
            <span>{`{${variable.token}}`}</span>
            <small>{variable.label}</small>
          </Button>
        ))}
      </div>
    </div>
  );
}

function renderTemplateEditorHtml(value: string, variables: BuilderTemplateVariable[]): string {
  const known = new Set(variables.map((variable) => variable.token));
  const parts: string[] = [];
  let index = 0;
  for (const match of value.matchAll(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g)) {
    const start = match.index ?? 0;
    const token = match[1] ?? '';
    appendEscapedTemplateText(parts, value.slice(index, start));
    if (known.has(token)) {
      parts.push(`<span class="guided-template-chip" contenteditable="false" data-token="${escapeHtml(token)}" title="Remove token">{${escapeHtml(token)}}</span>${TOKEN_CARET_BOUNDARY}`);
    } else {
      appendEscapedTemplateText(parts, match[0]);
    }
    index = start + match[0].length;
  }
  appendEscapedTemplateText(parts, value.slice(index));
  return parts.join('') || '<br>';
}

function templateStringFromEditor(editor: HTMLElement): string {
  const visit = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return stripTokenCaretBoundaries(node.textContent ?? '');
    }
    if (!(node instanceof HTMLElement)) {
      return '';
    }
    const token = node.dataset.token;
    if (token) {
      return `{${token}}`;
    }
    if (node.tagName === 'BR') {
      return '\n';
    }
    const children = Array.from(node.childNodes).map(visit).join('');
    if (node.tagName === 'DIV' || node.tagName === 'P') {
      return `${children}\n`;
    }
    return children;
  };
  return Array.from(editor.childNodes).map(visit).join('').replace(/\n$/, '');
}

function currentEditorRange(editor: HTMLElement): Range | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount) {
    return null;
  }
  const range = selection.getRangeAt(0);
  return editor.contains(range.commonAncestorContainer) ? range.cloneRange() : null;
}

function insertTokenChip(editor: HTMLElement, token: string, savedRange: Range | null): void {
  const selection = window.getSelection();
  const range = editorRangeOrEnd(editor, savedRange);
  const chip = document.createElement('span');
  chip.className = 'guided-template-chip';
  chip.contentEditable = 'false';
  chip.dataset.token = token;
  chip.title = 'Remove token';
  chip.textContent = `{${token}}`;
  const boundary = document.createTextNode(TOKEN_CARET_BOUNDARY);
  const fragment = document.createDocumentFragment();
  fragment.append(chip, boundary);
  range.deleteContents();
  range.insertNode(fragment);
  range.setStart(boundary, boundary.data.length);
  range.collapse(true);
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function insertPlainText(editor: HTMLElement, text: string, savedRange: Range | null): void {
  const selection = window.getSelection();
  const range = editorRangeOrEnd(editor, savedRange);
  range.deleteContents();
  const node = document.createTextNode(text.replace(/\r\n?/g, '\n'));
  range.insertNode(node);
  range.setStart(node, node.data.length);
  range.collapse(true);
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function insertLineBreak(editor: HTMLElement, savedRange: Range | null): void {
  const selection = window.getSelection();
  const range = editorRangeOrEnd(editor, savedRange);
  range.deleteContents();
  const br = document.createElement('br');
  const marker = document.createTextNode('');
  const fragment = document.createDocumentFragment();
  fragment.append(br, marker);
  range.insertNode(fragment);
  range.setStart(marker, 0);
  range.collapse(true);
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function editorRangeOrEnd(editor: HTMLElement, savedRange: Range | null): Range {
  const range = savedRange && editor.contains(savedRange.commonAncestorContainer)
    ? savedRange.cloneRange()
    : document.createRange();
  if (!savedRange || !editor.contains(savedRange.commonAncestorContainer)) {
    range.selectNodeContents(editor);
    range.collapse(false);
  }
  return range;
}

function adjacentTokenChip(editor: HTMLElement | null, key: 'Backspace' | 'Delete'): HTMLElement | undefined {
  const selection = window.getSelection();
  if (!editor || !selection?.rangeCount) {
    return undefined;
  }
  const range = selection.getRangeAt(0);
  if (!range.collapsed || !editor.contains(range.commonAncestorContainer)) {
    return undefined;
  }
  const node = key === 'Backspace'
    ? previousCaretNode(range.startContainer, range.startOffset)
    : nextCaretNode(range.startContainer, range.startOffset);
  return tokenChipElement(editor, node);
}

function previousCaretNode(container: Node, offset: number): Node | undefined {
  if (container.nodeType === Node.TEXT_NODE) {
    const textBeforeCaret = (container.textContent ?? '').slice(0, offset);
    if (textBeforeCaret && isOnlyTokenCaretBoundaries(textBeforeCaret)) {
      return previousSiblingOrParentSibling(container);
    }
    if (offset > 0) {
      return undefined;
    }
    return previousSiblingOrParentSibling(container);
  }
  const child = container.childNodes.item(offset - 1);
  return previousNodeSkippingCaretBoundary(child ?? previousSiblingOrParentSibling(container));
}

function nextCaretNode(container: Node, offset: number): Node | undefined {
  if (container.nodeType === Node.TEXT_NODE) {
    const textAfterCaret = (container.textContent ?? '').slice(offset);
    if (textAfterCaret && isOnlyTokenCaretBoundaries(textAfterCaret)) {
      return nextSiblingOrParentSibling(container);
    }
    if (offset < (container.textContent ?? '').length) {
      return undefined;
    }
    return nextSiblingOrParentSibling(container);
  }
  const child = container.childNodes.item(offset);
  return nextNodeSkippingCaretBoundary(child ?? nextSiblingOrParentSibling(container));
}

function previousSiblingOrParentSibling(node: Node): Node | undefined {
  if (node.previousSibling) {
    return node.previousSibling;
  }
  return node.parentNode?.previousSibling ?? undefined;
}

function nextSiblingOrParentSibling(node: Node): Node | undefined {
  if (node.nextSibling) {
    return node.nextSibling;
  }
  return node.parentNode?.nextSibling ?? undefined;
}

function tokenChipElement(editor: HTMLElement, node: Node | undefined): HTMLElement | undefined {
  if (!(node instanceof HTMLElement)) {
    return undefined;
  }
  return editor.contains(node) && node.classList.contains('guided-template-chip') ? node : undefined;
}

function previousNodeSkippingCaretBoundary(node: Node | undefined): Node | undefined {
  return isTokenCaretBoundaryText(node) ? previousSiblingOrParentSibling(node) : node;
}

function nextNodeSkippingCaretBoundary(node: Node | undefined): Node | undefined {
  return isTokenCaretBoundaryText(node) ? nextSiblingOrParentSibling(node) : node;
}

function isTokenCaretBoundaryText(node: Node | null | undefined): node is Text {
  return node?.nodeType === Node.TEXT_NODE && isOnlyTokenCaretBoundaries(node.textContent ?? '');
}

function isOnlyTokenCaretBoundaries(value: string): boolean {
  return Boolean(value) && stripTokenCaretBoundaries(value) === '';
}

function stripTokenCaretBoundaries(value: string): string {
  return value.replaceAll(TOKEN_CARET_BOUNDARY, '');
}

function appendEscapedTemplateText(parts: string[], value: string): void {
  const lines = value.split('\n');
  lines.forEach((line, index) => {
    if (index > 0) {
      parts.push('<br>');
    }
    if (line) {
      parts.push(escapeHtml(line));
    }
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
