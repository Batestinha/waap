import { useRef, type ReactElement, type RefObject } from 'react';
import { Button, Space, Typography } from 'antd';
import { ChevronRight, Plus } from 'lucide-react';
import {
  parseValueTemplate, templateDirectiveEnd, serializeTemplatePredicate, describeTemplatePredicate,
  type TemplateConditionVariable, type TemplateMentionCapabilities
} from '../../../../templates/conditionalTemplate';
import { TemplatePredicateInput } from './TemplatePredicateInput';
import { TemplateMentionEditor, type TemplateChipOptions, type TemplateEditorHandle } from './TemplateMentionEditor';

type Range = { start: number; end: number };
type Condition = {
  predicate: Extract<ReturnType<typeof parseValueTemplate>[number], { kind: 'condition' }>['predicate'];
  start: number;
  openingEnd: number;
  closingStart: number;
  end: number;
  otherwise?: Range;
  thenBlocks: Condition[];
  elseBlocks: Condition[];
};

// The parser validates the full template first. Track directive spans separately so editing one
// branch leaves the original source for every surrounding branch, token and mention intact.
export function templateConditionRanges(source: string): Condition[] {
  const conditions = parseValueTemplate(source);
  const orderedPredicates: Condition['predicate'][] = [];
  const visit = (nodes: typeof conditions) => {
    for (const node of nodes) {
      if (node.kind !== 'condition') continue;
      orderedPredicates.push(node.predicate);
      visit(node.truthy);
      visit(node.falsy);
    }
  };
  visit(conditions);
  const root: Condition[] = [];
  const stack: Condition[] = [];
  let i = 0;
  let predicateIndex = 0;
  while ((i = source.indexOf('{{', i)) !== -1) {
    const end = templateDirectiveEnd(source, i) + 2;
    const directive = source.slice(i + 2, end - 2).trim();
    const parent = stack.at(-1);
    if (/^#if\s/u.test(directive)) {
      const block = { predicate: orderedPredicates[predicateIndex++]!, start: i, openingEnd: end,
        closingStart: end, end, thenBlocks: [], elseBlocks: [] };
      (parent ? parent.otherwise ? parent.elseBlocks : parent.thenBlocks : root).push(block);
      stack.push(block);
    } else if (parent && directive === 'else') {
      parent.otherwise = { start: i, end };
    } else if (parent && directive === '/if') {
      parent.closingStart = i;
      parent.end = end;
      stack.pop();
    }
    i = end;
  }
  return root;
}

interface Props {
  label: string;
  source: string;
  blocks: Condition[];
  fields: TemplateConditionVariable[];
  mentions: TemplateMentionCapabilities | undefined;
  chips: TemplateChipOptions;
  disabled: boolean;
  editor: RefObject<TemplateEditorHandle | null>;
  onChange(next: string): void;
  onCommit(next: string): void;
}

export function ConditionalTemplateEditor(props: Props): ReactElement {
  function replace(start: number, end: number, value: string): string {
    return props.source.slice(0, start) + value + props.source.slice(end);
  }
  function apply(start: number, end: number, value: string): void {
    const next = replace(start, end, value);
    props.onChange(next);
    props.onCommit(next);
  }
  function sequence(start: number, end: number, blocks: Condition[], label: string): ReactElement {
    return <Space direction="vertical" className="full-width">
      {blocks.map((block, index) => <div key={index}>
        <TemplateTextRun {...props} label={`${label} text before condition ${index + 1}`}
          value={props.source.slice(blocks[index - 1]?.end ?? start, block.start)}
          onChange={value => props.onChange(replace(blocks[index - 1]?.end ?? start, block.start, value))}
          onCommit={value => props.onCommit(replace(blocks[index - 1]?.end ?? start, block.start, value))} />
        <details open className="template-condition-block">
          <summary><ChevronRight size={14} aria-hidden /> If</summary>
          <div className="template-condition-body">
            {props.disabled ? <Typography.Text>{describeTemplatePredicate(block.predicate, props.fields)}</Typography.Text>
              : <TemplatePredicateInput fields={props.fields} value={block.predicate}
                onChange={predicate => apply(block.start, block.openingEnd, `{{#if ${serializeTemplatePredicate(predicate)}}}`)} />}
            {sequence(block.openingEnd, block.otherwise?.start ?? block.closingStart, block.thenBlocks, 'Then')}
            {block.otherwise
              ? <><Typography.Text strong>Else</Typography.Text>
                {sequence(block.otherwise.end, block.closingStart, block.elseBlocks, 'Else')}</>
              : <Button size="small" icon={<Plus size={14} />} disabled={props.disabled}
                onClick={() => apply(block.closingStart, block.closingStart, '{{else}}')}>Add else</Button>}
            <Typography.Text type="secondary">End If</Typography.Text>
            <Space wrap>
              <Button size="small" disabled={props.disabled} onClick={() => apply(block.start, block.end,
                props.source.slice(block.openingEnd, block.otherwise?.start ?? block.closingStart))}>Remove condition and keep Then</Button>
              {block.otherwise ? <Button size="small" disabled={props.disabled} onClick={() => apply(block.start, block.end,
                props.source.slice(block.otherwise!.end, block.closingStart))}>Remove condition and keep Else</Button> : null}
              <Button size="small" danger disabled={props.disabled} onClick={() => apply(block.start, block.end, '')}>Remove block</Button>
            </Space>
          </div>
        </details>
      </div>)}
      <TemplateTextRun {...props} label={blocks.length ? `${label} text after conditions` : label}
        value={props.source.slice(blocks.at(-1)?.end ?? start, end)}
        onChange={value => props.onChange(replace(blocks.at(-1)?.end ?? start, end, value))}
        onCommit={value => props.onCommit(replace(blocks.at(-1)?.end ?? start, end, value))} />
    </Space>;
  }
  return sequence(0, props.source.length, props.blocks, props.label);
}

function TemplateTextRun(props: Pick<Props, 'label' | 'mentions' | 'chips' | 'disabled' | 'editor' | 'onChange' | 'onCommit'> & { value: string }): ReactElement {
  const handle = useRef<TemplateEditorHandle>(null);
  return <div onFocusCapture={() => { props.editor.current = handle.current; }}>
    <TemplateMentionEditor value={props.value} label={props.label} mentions={props.mentions} multiline
      chips={props.chips} disabled={props.disabled} handleRef={handle} onChange={props.onChange} onCommit={props.onCommit} />
  </div>;
}
