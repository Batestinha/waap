import {
  $createLineBreakNode, $createParagraphNode, $createRangeSelection, $createTextNode, $getRoot, $getSelection,
  $getState, $isElementNode, $isLineBreakNode, $isRangeSelection, $isTextNode, $setSelection, $setState,
  createState, TextNode, type EditorConfig, type LexicalNode, type NodeKey, type PointType, type SerializedTextNode,
} from 'lexical';
import { applyComposerFormat, type ComposerFormat } from './composerFormatting';
import { composerPreview } from './composerPreview';

export interface ComposerMember { value: string; label: string }
export interface ComposerMention extends ComposerMember { offset: number }
export interface ComposerValue { text: string; tokens: ComposerMention[]; mentionAll: boolean }

export const composerMentionAll = createState('composerMentionAll', { parse: value => value === true });
const objectCharacter = '\ufffc';

function mentionMarker(wid: string): string {
  return `@${wid.split('@')[0]}`;
}

export class ComposerMentionNode extends TextNode {
  static getType(): string { return 'composer-mention'; }
  static clone(node: ComposerMentionNode): ComposerMentionNode {
    return new ComposerMentionNode(node.__member, node.__key);
  }
  constructor(readonly __member: ComposerMember, key?: NodeKey) {
    super(`@${__member.label}`, key);
    this.__mode = 1;
  }
  static importJSON(value: SerializedTextNode & { member: ComposerMember }): ComposerMentionNode {
    return new ComposerMentionNode(value.member).updateFromJSON(value);
  }
  exportJSON() {
    return { ...super.exportJSON(), member: this.__member };
  }
  createDOM(config: EditorConfig): HTMLElement {
    const element = super.createDOM(config);
    element.classList.add('composer-mention');
    return element;
  }
  isTextEntity(): boolean { return true; }
  canInsertTextBefore(): boolean { return false; }
  canInsertTextAfter(): boolean { return false; }
}

export function mentionedWids(tokens: ComposerMention[]): string[] {
  return [...new Set(tokens.map(token => token.value))];
}

/** Earlier session drafts only recorded the WIDs and their text markers. */
export function restoreMentionTokens(text: string, wids: string[]): ComposerMention[] {
  const byMarker = new Map(wids.map(wid => [mentionMarker(wid), wid]));
  return [...text.matchAll(/@\d+/gu)].flatMap(match => {
    const value = byMarker.get(match[0]);
    return value ? [{ value, label: match[0].slice(1), offset: match.index }] : [];
  });
}

function nodeText(node: LexicalNode, atomic: boolean): string {
  if (node instanceof ComposerMentionNode) return atomic ? objectCharacter : mentionMarker(node.__member.value);
  if ($isLineBreakNode(node)) return '\n';
  if ($isElementNode(node)) return node.getChildren().map(child => nodeText(child, atomic)).join(node.getType() === 'root' ? '\n' : '');
  return node.getTextContent();
}

export function $readComposer(atomic = false): ComposerValue {
  const root = $getRoot();
  const tokens: ComposerMention[] = [];
  let text = '';
  for (const [index, paragraph] of root.getChildren().entries()) {
    if (index) text += '\n';
    for (const node of $isElementNode(paragraph) ? paragraph.getChildren() : [paragraph]) {
      if (node instanceof ComposerMentionNode) tokens.push({ ...node.__member, offset: text.length });
      text += nodeText(node, atomic);
    }
  }
  return { text, tokens, mentionAll: $getState(root, composerMentionAll) };
}

function textNodes(text: string): LexicalNode[] {
  const nodes: LexicalNode[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (index) nodes.push($createLineBreakNode());
    if (line) nodes.push($createTextNode(line));
  }
  return nodes;
}

export function $writeComposer(value: ComposerValue, atomic = false) {
  const paragraph = $createParagraphNode();
  let start = 0;
  for (const { offset, value: wid, label } of value.tokens) {
    const marker = atomic ? objectCharacter : mentionMarker(wid);
    if (offset < start || !value.text.startsWith(marker, offset)) continue;
    paragraph.append(...textNodes(value.text.slice(start, offset)), new ComposerMentionNode({ value: wid, label }));
    start = offset + marker.length;
  }
  paragraph.append(...textNodes(value.text.slice(start)));
  const root = $getRoot();
  root.clear().append(paragraph);
  $setState(root, composerMentionAll, value.mentionAll);
  return paragraph;
}

export function $composerOffset(point: PointType, atomic: boolean): number {
  let node = point.getNode();
  let offset = point.offset;
  if (point.type === 'element' && $isElementNode(node)) {
    const children = node.getChildren();
    offset = children.slice(0, point.offset).reduce((sum, child) => sum + nodeText(child, atomic).length, 0);
    if (node.getType() === 'root') offset += Math.min(point.offset, Math.max(0, children.length - 1));
  } else if (node instanceof ComposerMentionNode && point.offset) {
    offset = nodeText(node, atomic).length;
  }
  for (let parent = node.getParent(); parent; parent = node.getParent()) {
    const siblings = node.getPreviousSiblings();
    offset += siblings.reduce((sum, child) => sum + nodeText(child, atomic).length, 0);
    if (parent.getType() === 'root') offset += siblings.length;
    node = parent;
  }
  return offset;
}

function $setComposerPoint(point: PointType, offset: number) {
  for (const paragraph of $getRoot().getChildren()) {
    if (!$isElementNode(paragraph)) continue;
    for (const [index, node] of paragraph.getChildren().entries()) {
      const length = nodeText(node, true).length;
      if (offset > length) { offset -= length; continue; }
      if ($isTextNode(node) && !(node instanceof ComposerMentionNode)) point.set(node.getKey(), offset, 'text');
      else point.set(paragraph.getKey(), index + (offset > 0 ? 1 : 0), 'element');
      return;
    }
    if (offset === 0 || !paragraph.getNextSibling()) {
      point.set(paragraph.getKey(), paragraph.getChildrenSize(), 'element');
      return;
    }
    offset -= 1;
  }
}

export function $selectComposer(start: number, end = start) {
  const selection = $createRangeSelection();
  $setComposerPoint(selection.anchor, start);
  $setComposerPoint(selection.focus, end);
  $setSelection(selection);
  return selection;
}

export function $formatComposer(format: ComposerFormat) {
  const selection = $getSelection();
  const value = $readComposer(true);
  const anchor = $isRangeSelection(selection) ? $composerOffset(selection.anchor, true) : value.text.length;
  const focus = $isRangeSelection(selection) ? $composerOffset(selection.focus, true) : anchor;
  const edit = applyComposerFormat(value.text, anchor, focus, format);
  if (edit.value !== value.text) {
    // Marker edits preserve every object character, including any typed literally.
    const existing = new Map(value.tokens.map(token => [token.offset, token]));
    const objects = [...value.text.matchAll(/\ufffc/gu)].map(match => existing.get(match.index));
    const tokens = [...edit.value.matchAll(/\ufffc/gu)].flatMap((match, index) => {
      const token = objects[index];
      return token ? [{ ...token, offset: match.index }] : [];
    });
    $writeComposer({ ...value, text: edit.value, tokens }, true);
  }
  if (anchor > focus) $selectComposer(edit.selectionEnd, edit.selectionStart);
  else $selectComposer(edit.selectionStart, edit.selectionEnd);
}

export function $insertComposerText(text: string) {
  let selection = $getSelection();
  if (!$isRangeSelection(selection)) selection = $getRoot().selectEnd();
  selection.insertRawText(text.replace(/\r\n?/gu, '\n'));
}

export function $deleteComposerMention(backward: boolean): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
  const { anchor } = selection;
  const node = anchor.getNode();
  let adjacent: LexicalNode | null = null;
  if (anchor.type === 'element' && $isElementNode(node)) {
    adjacent = node.getChildAtIndex(backward ? anchor.offset - 1 : anchor.offset);
  } else if ($isTextNode(node)) {
    const atEdge = backward ? anchor.offset === 0 : anchor.offset === node.getTextContentSize();
    adjacent = atEdge ? backward ? node.getPreviousSibling() : node.getNextSibling() : node;
  }
  if (!(adjacent instanceof ComposerMentionNode)) return false;
  adjacent.remove();
  return true;
}

export function $styleComposer() {
  const runs = composerPreview($readComposer().text);
  const selection = $getSelection();
  let restore: { anchor: number; focus: number } | undefined;
  let offset = 0;
  let index = 0;
  for (const [block, paragraph] of $getRoot().getChildren().entries()) {
    if (block) offset += 1;
    if (!$isElementNode(paragraph)) continue;
    for (const node of paragraph.getChildren()) {
      const length = nodeText(node, false).length;
      const end = offset + length;
      while (runs[index] && runs[index]!.end <= offset) index++;
      if ($isTextNode(node)) {
        const styles: string[] = [];
        const splits: number[] = [];
        for (let run = index; runs[run] && runs[run]!.start < end; run++) {
          const preview = runs[run]!;
          styles.push(preview.style);
          if (node instanceof ComposerMentionNode) break;
          if (preview.end < end) splits.push(preview.end - offset);
        }
        if (splits.length && !restore && $isRangeSelection(selection) &&
          (selection.anchor.type === 'element' || selection.focus.type === 'element')) {
          // A split at an element boundary can move Lexical's element point past the first new part.
          restore = { anchor: $composerOffset(selection.anchor, true), focus: $composerOffset(selection.focus, true) };
        }
        const parts = splits.length ? node.splitText(...splits) : [node];
        parts.forEach((part, at) => {
          const style = styles[at] ?? '';
          if (part.getStyle() !== style) part.setStyle(style);
        });
      }
      offset = end;
    }
  }
  if (restore && $isRangeSelection(selection)) {
    $setComposerPoint(selection.anchor, restore.anchor);
    $setComposerPoint(selection.focus, restore.focus);
  }
}
