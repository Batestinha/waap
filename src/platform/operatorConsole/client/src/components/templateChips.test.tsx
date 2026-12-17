import { describe, expect, it } from 'vitest';
import { createEditor, $createParagraphNode, $getRoot, $getSelection, $isRangeSelection, type ElementNode } from 'lexical';
import {
  TemplateConditionNode, TemplateMentionNode, TemplateVariableNode, templateEditorNodes, templateEditorSelectedSource, templateEditorSource, refreshTemplateChips,
  type TemplateChipOptions
} from './TemplateMentionEditor';
import { describeConditionChip, templateChipSegments } from './templateChips';

const variables = [
  { token: 'style', label: 'Que tipo de evento?', valueType: 'enum' as const, options: [{ value: 'Hike', label: 'Caminhada' }, { value: 'Travel', label: 'Viagem' }] },
  { token: 'place', label: 'Onde?', optional: true },
  { token: 'weekday', label: 'Dia da semana' }
];
const chips: TemplateChipOptions = { key: 'k', label: (token) => variables.find((variable) => variable.token === token)?.label,
  describe: (block) => describeConditionChip(block, variables) };
// T&M's poll title (12-09) and other shapes the editor must give back untouched.
const sources = [
  '{style} {{#if style == "Travel"}}a{{else}}em{{/if}} \'{place}\': {{#if isMultiDay == true}}de {weekday}{{else}}{weekday}{{/if}}',
  'Olá {{mention person "identity-1" "Ana"}} {{#if available(place)}}em {place} {{mention all}}{{/if}}!',
  '{{#if style == "Hike"}}{{#if available(place)}}{place}{{else}}?{{/if}}{{/if}}\nLinha 2 {weekday}',
  'Not a {variable with spaces}, a stray } and { and {{#if broken', '{{#if style == "a}}b"}}x{{/if}}', '{{else}} {{/if}} {{default}} {', ''
];

function editorFor(source: string, options?: TemplateChipOptions) {
  const editor = createEditor({ namespace: 'chips-test', nodes: [TemplateMentionNode, TemplateVariableNode, TemplateConditionNode], onError: (error) => { throw error; } });
  editor.update(() => $getRoot().append($createParagraphNode().append(...templateEditorNodes(source, options))), { discrete: true });
  return editor;
}

describe('template chips (12-09)', () => {
  it('cuts a template into pieces that join back to it byte for byte', () => {
    for (const source of sources) expect(templateChipSegments(source).map((segment) => segment.source).join('')).toBe(source);
    expect(templateChipSegments(sources[0]!).map((segment) => segment.kind)).toEqual(['variable', 'text', 'condition', 'text', 'variable', 'text', 'condition']);
    expect(templateChipSegments(sources[3]!).every((segment) => segment.kind === 'text')).toBe(true);
  });

  it('round-trips through the editor with chips, showing labels and condition summaries', () => {
    for (const source of sources) {
      const editor = editorFor(source, chips);
      editor.getEditorState().read(() => expect(templateEditorSource()).toBe(source));
      const copied = editor.parseEditorState(JSON.stringify(editor.getEditorState().toJSON()));
      copied.read(() => expect(templateEditorSource()).toBe(source));
    }
    editorFor(sources[0]!, chips).getEditorState().read(() => {
      const nodes = $getRoot().getFirstChildOrThrow<ElementNode>().getChildren();
      expect(nodes[0]).toBeInstanceOf(TemplateVariableNode);
      expect(nodes[0]!.getTextContent()).toBe('Que tipo de evento?');
      expect(nodes[2]).toBeInstanceOf(TemplateConditionNode);
      expect(nodes[2]!.getTextContent()).toBe('a | em · if Que tipo de evento? is Viagem');
      expect(nodes.at(-1)!.getTextContent()).toBe('de Dia da semana | Dia da semana · if isMultiDay is true');
    });
  });

  it('shows substitution chips while leaving directives literal', () => {
    const source = '{place}\n{{mention all}} {{#if weekday}}{weekday}{{/if}}';
    editorFor(source, { ...chips, substitutionOnly: true }).getEditorState().read(() => {
      const nodes = $getRoot().getFirstChildOrThrow<ElementNode>().getChildren();
      expect(templateEditorSource()).toBe(source);
      expect(nodes.filter(node => node instanceof TemplateVariableNode).map(node => node.getTextContent()))
        .toEqual(['Onde?', 'Dia da semana']);
      expect(nodes.some(node => node instanceof TemplateMentionNode || node instanceof TemplateConditionNode)).toBe(false);
    });
  });

  it('keeps the text as written without chips', () => {
    editorFor(sources[0]!).getEditorState().read(() => {
      expect($getRoot().getTextContent()).toBe(sources[0]);
      expect(templateEditorSource()).toBe(sources[0]);
    });
  });

  it('copies the source of selected chips, not their labels', () => {
    const editor = editorFor('Em {place} hoje', chips);
    editor.update(() => {
      const paragraph = $getRoot().getFirstChildOrThrow<ElementNode>();
      const [before, , after] = paragraph.getChildren();
      const selection = before!.selectStart();
      selection.anchor.set(before!.getKey(), 0, 'text');
      selection.focus.set(after!.getKey(), 5, 'text');
      expect(templateEditorSelectedSource()).toBe('Em {place} hoje');
    }, { discrete: true });
  });
  it('keeps the caret after AX while draft metadata arrives, yielding AXYt the gym', () => {
    const editor = editorFor('At the gym', chips);
    editor.update(() => {
      const node = $getRoot().getFirstChildOrThrow<ElementNode>().getFirstChildOrThrow();
      const caret = node.selectStart();
      caret.anchor.set(node.getKey(), 1, 'text'); caret.focus.set(node.getKey(), 1, 'text');
      caret.insertText('X');
      refreshTemplateChips(chips, false, null);
      const refreshed = $getSelection();
      if (!$isRangeSelection(refreshed)) throw Error('Caret lost');
      refreshed.insertText('Y');
      expect(templateEditorSource()).toBe('AXYt the gym');
    }, { discrete: true });
  });

  it('keeps a backward range across relabeling and raw/chip presentation', () => {
    const editor = editorFor('A {place} today', chips);
    editor.update(() => {
      const [before,,after] = $getRoot().getFirstChildOrThrow<ElementNode>().getChildren();
      const range = before!.selectStart();
      range.anchor.set(after!.getKey(), 3, 'text'); range.focus.set(before!.getKey(), 1, 'text');
      for (const [options, mode] of [[{ ...chips, label: () => 'A much longer name' }, false], [undefined,true], [chips,true]] as const) {
        refreshTemplateChips(options, mode, null);
        const current = $getSelection();
        expect($isRangeSelection(current) && current.isBackward()).toBe(true);
        expect(templateEditorSelectedSource()).toBe(' {place} to');
      }
    }, { discrete: true });
  });

});
