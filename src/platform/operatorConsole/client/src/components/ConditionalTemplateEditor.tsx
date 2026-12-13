import { type ReactElement } from 'react';
import { Button, Space, Typography } from '@m3/ui';
import { ChevronRight, Plus } from 'lucide-react';
import {
  parseValueTemplate, templateDirectiveEnd, serializeTemplatePredicate, describeTemplatePredicate,
  type TemplateConditionVariable
} from '../../../../templates/conditionalTemplate';
import { defaultTemplatePredicate, TemplatePredicateInput } from './TemplatePredicateInput';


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
  renderRun(label: string, value: string, change: (value: string) => void, commit: (value: string) => void): ReactElement;
  status(block: Condition): string;
  onInline(block: Condition): void;
  disabled: boolean;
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
  function run(start: number, end: number, label: string) {
    return props.renderRun(label, props.source.slice(start, end), value => props.onChange(replace(start, end, value)),
      value => props.onCommit(replace(start, end, value)));
  }
  function sequence(start: number, end: number, blocks: Condition[], label: string): ReactElement {
    return <Space direction="vertical" className="full-width">
      {blocks.map((block, index) => <div key={index}>
        {run(blocks[index - 1]?.end ?? start, block.start, `${label} text before condition ${index + 1}`)}
        <details open className="template-condition-block">
          <summary><ChevronRight size={14} aria-hidden /> If · {describeTemplatePredicate(block.predicate, props.fields)}
            <small> {props.status(block)}</small></summary>
          <div className="template-condition-body">
            {props.disabled ? <Typography.Text>{describeTemplatePredicate(block.predicate, props.fields)}</Typography.Text>
              : <TemplatePredicateInput fields={props.fields} value={block.predicate}
                onChange={predicate => apply(block.start, block.openingEnd, `{{#if ${serializeTemplatePredicate(predicate)}}}`)} />}
            <div className="template-branch-actions">
              {!block.otherwise && <Button size="small" icon={<Plus size={14} />} disabled={props.disabled}
                onClick={() => apply(block.closingStart, block.closingStart, '{{else}}')}>Add else</Button>}
              {props.fields[0] && <Button size="small" icon={<Plus size={14} />} disabled={props.disabled} onClick={() => {
                const end = block.closingStart;
                const at = block.otherwise?.end ?? end;
                const rest = props.source.slice(at, end);
                const condition = serializeTemplatePredicate(defaultTemplatePredicate(props.fields[0]!));
                apply(at, end, (block.otherwise ? '' : '{{else}}') + '{{#if ' + condition + '}}' + (rest ? '{{else}}' + rest : '') + '{{/if}}');
              }}>Add else if</Button>}
              {!block.thenBlocks.length && !block.elseBlocks.length &&
                <Button size="small" onClick={() => props.onInline(block)}>Show inline</Button>}
            <Space wrap>
              <Button size="small" disabled={props.disabled} onClick={() => apply(block.start, block.end,
                props.source.slice(block.openingEnd, block.otherwise?.start ?? block.closingStart))}>Remove condition and keep Then</Button>
              {block.otherwise ? <Button size="small" disabled={props.disabled} onClick={() => apply(block.start, block.end,
                props.source.slice(block.otherwise!.end, block.closingStart))}>Remove condition and keep Else</Button> : null}
              <Button size="small" danger disabled={props.disabled} onClick={() => apply(block.start, block.end, '')}>Remove block</Button>
            </Space>
            </div>
            {run(block.openingEnd, block.otherwise?.start ?? block.closingStart, 'Then')}
            {block.otherwise
              ? <><Typography.Text strong>Else</Typography.Text>
                {run(block.otherwise.end, block.closingStart, 'Else')}</>
              : null}
            <Typography.Text type="secondary">End If</Typography.Text>
          </div>
        </details>
      </div>)}
      {run(blocks.at(-1)?.end ?? start, end, blocks.length ? `${label} text after conditions` : label)}
    </Space>;
  }
  return sequence(0, props.source.length, props.blocks, props.label);
}
