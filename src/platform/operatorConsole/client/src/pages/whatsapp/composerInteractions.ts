import { $addUpdateTag, $createTextNode, $getRoot, $getSelection, $isRangeSelection, $setState, HISTORY_PUSH_TAG, COMMAND_PRIORITY_HIGH, KEY_ENTER_COMMAND, PASTE_COMMAND, PASTE_TAG, type LexicalEditor } from 'lexical';
import { $composerOffset, $insertComposerText, $readComposer, $selectComposer, ComposerMentionNode, composerMentionAll, type ComposerMember } from './composerDocument';

export interface MentionQuery { start: number; end: number; query: string }

export function composerMentionQuery(text: string, end: number): MentionQuery | null {
  const match = /(?:^|[^\p{L}\p{M}\p{N}@\ufffc])@([\p{L}\p{M}\p{N}+.() -]{0,80})$/u.exec(text.slice(Math.max(0, end - 82), end));
  if (!match) return null;
  const query = match[1]!;
  return { start: end - query.length - 1, end, query };
}

export function $composerMentionQuery(): MentionQuery | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
  return composerMentionQuery($readComposer(true).text, $composerOffset(selection.anchor, true));
}

export function matchComposerMembers(members: ComposerMember[], all: string, query: string): Array<ComposerMember | null> {
  const normalize = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const search = normalize(query.trim());
  const digits = /^[\d+ .()-]+$/u.test(search) ? search.replace(/\D/gu, '') : '';
  const matches = members.filter(member => /^\d+@/u.test(member.value) &&
    (normalize(member.label).includes(search) || (digits && member.value.split('@')[0]!.includes(digits))));
  const allMatches = normalize(all).includes(search) || (all === 'Everyone' && 'all'.startsWith(search));
  return [...(allMatches ? [null] : []), ...matches];
}

export function $chooseComposerMention(match: MentionQuery, member: ComposerMember | null) {
  $addUpdateTag(HISTORY_PUSH_TAG);
  const selection = $selectComposer(match.start, match.end);
  if (member === null) {
    selection.removeText();
    $setState($getRoot(), composerMentionAll, true);
  } else {
    selection.insertNodes([new ComposerMentionNode(member), $createTextNode(' ')]);
  }
}

export function registerComposerEnter(editor: LexicalEditor, handlers: {
  chooseMention(): boolean;
  sendOnEnter(): boolean;
  send(): void;
}) {
  return editor.registerCommand(KEY_ENTER_COMMAND, event => {
    if (!event || editor.isComposing() || event.isComposing || event.keyCode === 229) return false;
    if (!event.shiftKey && handlers.chooseMention()) {
      event.preventDefault();
      return true;
    }
    if (event.shiftKey || event.altKey || !(handlers.sendOnEnter() || event.ctrlKey || event.metaKey)) return false;
    event.preventDefault();
    if (!event.repeat) handlers.send();
    return true;
  }, COMMAND_PRIORITY_HIGH);
}

export function registerComposerPaste(editor: LexicalEditor) {
  return editor.registerCommand(PASTE_COMMAND, event => {
    if (!event || !('clipboardData' in event) || !event.clipboardData) return false;
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain');
    if (text) {
      $addUpdateTag(PASTE_TAG);
      $addUpdateTag(HISTORY_PUSH_TAG);
      $insertComposerText(text);
    }
    return true;
  }, COMMAND_PRIORITY_HIGH);
}
