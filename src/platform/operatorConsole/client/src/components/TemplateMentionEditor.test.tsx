import { describe, expect, it } from 'vitest';
import { createEditor, $createParagraphNode, $getRoot, $getSelection, $isRangeSelection } from 'lexical';
import { TemplateMentionNode, templateEditorNodes, templateEditorSource, templateEditorSelectedSource } from './TemplateMentionEditor';

function editorFor(source: string) {
  const editor = createEditor({ namespace: 'template-test', nodes: [TemplateMentionNode], onError: error => { throw error; } });
  editor.update(() => $getRoot().append($createParagraphNode().append(...templateEditorNodes(source))), { discrete: true });
  return editor;
}
describe('mention editor documents', () => {
  it('round-trips readable chips, stable IDs, Unicode and multiline template source', () => {
    const source = 'Olá 👋\n{{#if mode == "private"}}{{mention person "identity-1" "Ana"}}{{else}}{{mention all}}{{/if}}';
    const editor = editorFor(source);
    editor.getEditorState().read(() => {
      expect(templateEditorSource()).toBe(source);
      const chip = $getRoot().getFirstChildOrThrow<import('lexical').ElementNode>().getChildren().find(node => node instanceof TemplateMentionNode) as TemplateMentionNode;
      expect(chip.getTextContent()).toBe('@Ana');
      expect(chip.getMode()).toBe('token');
    });
    const copied = editor.parseEditorState(JSON.stringify(editor.getEditorState().toJSON()));
    copied.read(() => expect(templateEditorSource()).toBe(source));
  });
  it('wraps a selected mention without replacing its identity with its visible label', () => {
    const editor = editorFor('Hi {{mention person "identity-1" "Ana"}}!');
    editor.update(() => {
      const paragraph = $getRoot().getFirstChildOrThrow<import('lexical').ElementNode>();
      const chip = paragraph.getChildren()[1] as TemplateMentionNode;
      chip.select(0, chip.getTextContentSize());
      expect(templateEditorSelectedSource()).toBe('{{mention person "identity-1" "Ana"}}');
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.removeText();
      expect(templateEditorSource()).toBe('Hi !');
    }, { discrete: true });
  });
  it('keeps an incomplete directive editable without losing preceding mentions', () => {
    const source = '{{mention group "1@g.us" "Walks"}} {{#if count >';
    editorFor(source).getEditorState().read(() => expect(templateEditorSource()).toBe(source));
  });
});
