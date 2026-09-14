import { useMemo, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Checkbox, Space, Typography } from 'antd';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useOperatorDraftActivity } from '../app/editActivity';
import { TemplateMentionEditor, type TemplateEditorHandle } from './TemplateMentionEditor';
import { TemplatePredicateInput, TemplateComparisonValue, defaultTemplatePredicate } from './TemplatePredicateInput';
import {
  describeTemplatePredicate, listValueTemplateConditions, valueTemplateConditionBlock, updateValueTemplateCondition,
  unwrapValueTemplateCondition, validateValueTemplate, renderValueTemplate, previewTemplateFragment,
  type TemplateConditionVariable, type TemplatePredicate, type TemplateScalar, type TemplateMentionCapabilities,
  type ValueTemplateConditionPath, type ValueTemplateDefinition
} from '../../../../templates/conditionalTemplate';

export interface ValueTemplateBuilderProps {
  label: string; value: string; variables: TemplateConditionVariable[]; conditionVariables?: TemplateConditionVariable[] | undefined;
  templateActivation?: 'always' | 'when-used' | 'when-condition-used' | undefined;
  emptyResult?: 'reject' | 'suppress' | undefined; multiline?: boolean | undefined; disabled?: boolean | undefined;
  maxLength?: number | undefined; placeholder?: string | undefined; mentions?: TemplateMentionCapabilities | undefined;
  allowDefault?: boolean | undefined; defaultSource?: string | undefined; preview?: string | undefined;
  previewForConditions?: ((presence: Readonly<Record<string, boolean>>, values?: Readonly<Record<string, string | number | boolean | undefined>>) => {
    values: Record<string, string | undefined>; unavailableTokens?: string[] | undefined;
  }) | undefined;
  onChange(value: string): void; onCommit?: ((value: string) => void) | undefined;
}
interface Draft { predicate: TemplatePredicate; truthySource: string; falsySource: string; hasElse: boolean; path?: ValueTemplateConditionPath }
export function ValueTemplateBuilder(props: ValueTemplateBuilderProps): ReactElement {
  const editor = useRef<TemplateEditorHandle | null>(null);
  const [draft, setDraft] = useState<Draft>();
  const [removing, setRemoving] = useState<string>();
  const [focused, setFocused] = useState(false);
  const [samples, setSamples] = useState<Record<string, TemplateScalar>>({});
  const [missing, setMissing] = useState<Record<string, boolean>>({});
  useOperatorDraftActivity({ focused, dirty: Boolean(draft) });
  const fields = props.conditionVariables ?? props.variables;
  const definition: ValueTemplateDefinition = { variables: props.variables, conditionVariables: fields,
    mentions: props.mentions, activation: props.templateActivation, allowDefault: props.allowDefault };
  const issues = validateValueTemplate(props.value, definition);
  if (props.maxLength !== undefined && props.value.length > props.maxLength) issues.push({ message: `Template must be ${props.maxLength} characters or fewer.` });
  const conditions = useMemo(() => { try { return listValueTemplateConditions(props.value); } catch { return []; } }, [props.value]);
  const used = new Set(conditions.flatMap(condition => predicateFields(condition.predicate)));
  const displayValues: Record<string, string | undefined> = {};
  const conditionValues: Record<string, TemplateScalar | undefined> = {};
  for (const field of [...props.variables, ...fields]) {
    const raw = samples[field.token] ?? field.conditionSampleValue ?? (field.valueType === 'boolean' ? true : field.valueType === 'number' ? 1 : field.options?.[0]?.value ?? field.sampleValue ?? field.label);
    conditionValues[field.token] = missing[field.token] ? undefined : raw;
    displayValues[field.token] = missing[field.token] ? undefined : typeof raw === 'boolean' ? raw ? 'true' : undefined
      : field.options?.find(option => option.value === raw)?.label ?? (Object.hasOwn(samples, field.token) ? String(raw) : field.sampleValue ?? String(raw));
  }
  const scenario = props.previewForConditions?.(Object.fromEntries([...used].map(token =>
    [token, conditionValues[token] !== undefined && conditionValues[token] !== false])), conditionValues);
  if (scenario) {
    for (const [token, value] of Object.entries(scenario.values)) {
      if (!Object.hasOwn(samples, token) && !missing[token]) {
        displayValues[token] = value;
        const field = fields.find(candidate => candidate.token === token);
        if (field?.valueType === 'boolean') conditionValues[token] = value === 'true';
        else if (!field?.valueType || field.valueType === 'text') conditionValues[token] = value;
      }
    }
    for (const token of scenario.unavailableTokens ?? []) {
      displayValues[token] = undefined; conditionValues[token] = undefined;
    }
  }
  let preview = '';
  try { preview = previewTemplateFragment(renderValueTemplate(props.allowDefault && !props.value.trim() ? '{{default}}' : props.value, definition, { displayValues, conditionValues, defaultSource: props.defaultSource ?? props.preview ?? 'Default message' })); } catch { /* Validation renders the error above. */ }
  const commit = (value: string) => { if (!validateValueTemplate(value, definition).length && (props.maxLength === undefined || value.length <= props.maxLength)) props.onCommit?.(value); };
  let draftIssue = '';
  let block = '';
  if (draft) {
    try {
      block = valueTemplateConditionBlock({ predicate: draft.predicate, truthySource: draft.truthySource, ...(draft.hasElse ? { falsySource: draft.falsySource } : {}) });
      draftIssue = validateValueTemplate(block, definition)[0]?.message ?? '';
      const next = draft.path ? updateValueTemplateCondition(props.value, draft.path, draft) : props.value.slice(0, Math.max(0, props.value.length - (editor.current?.selectedText().length ?? 0))) + block;
      if (props.maxLength !== undefined && next.length > props.maxLength) draftIssue = `Template must be ${props.maxLength} characters or fewer.`;
    } catch (error) { draftIssue = error instanceof Error ? error.message : String(error); }
  }
  return <div className="guided-token-template value-template-builder" onFocusCapture={() => setFocused(true)} onBlurCapture={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
  }}>
    <Typography.Text strong>{props.label}</Typography.Text>
    <TemplateMentionEditor label={props.label} value={props.value} onChange={props.onChange} onCommit={commit} handleRef={editor}
      mentions={props.mentions} multiline={props.multiline} disabled={Boolean(props.disabled)} placeholder={props.placeholder} />
    <div className="guided-token-palette">
      {props.variables.map(field => <Button key={field.token} size="small" className="guided-token-button" disabled={Boolean(props.disabled)}
        onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.insert(`{${field.token}}`)}><span>{`{${field.token}}`}</span><small>{field.label}</small></Button>)}
      {props.allowDefault ? <Button size="small" disabled={Boolean(props.disabled)} onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.insert('{{default}}')}>Default message</Button> : null}
      {fields[0] ? <Button size="small" icon={<Plus size={14} />} disabled={props.disabled || Boolean(draft)} onMouseDown={event => event.preventDefault()}
        onClick={() => setDraft({ predicate: defaultTemplatePredicate(fields[0]!), truthySource: editor.current?.selectedText() ?? '', falsySource: '', hasElse: false })}>Add condition</Button> : null}
    </div>
    {issues[0] ? <Alert type="error" showIcon message="Template needs attention" description={issues[0].message} /> : null}
    {draft ? <div className="guided-builder-card"><Space direction="vertical" className="full-width">
      <Typography.Text strong>{draft.path ? 'Edit conditional text' : 'Add conditional text'}</Typography.Text>
      <TemplatePredicateInput fields={fields} value={draft.predicate} onChange={predicate => setDraft({ ...draft, predicate })} />
      <ValueTemplateBuilder {...props} label="Then show" value={draft.truthySource} multiline onChange={truthySource => setDraft({ ...draft, truthySource })} onCommit={undefined} />
      <Checkbox checked={draft.hasElse} onChange={event => setDraft({ ...draft, hasElse: event.target.checked })}>Add otherwise text</Checkbox>
      {draft.hasElse ? <ValueTemplateBuilder {...props} label="Otherwise show" value={draft.falsySource} multiline onChange={falsySource => setDraft({ ...draft, falsySource })} onCommit={undefined} /> : null}
      {draftIssue ? <Alert type="error" message={draftIssue} /> : null}
      <Space><Button type="primary" disabled={Boolean(draftIssue)} onClick={() => {
        if (draft.path) { const next = updateValueTemplateCondition(props.value, draft.path, draft); props.onChange(next); commit(next); }
        else editor.current?.insert(block);
        setDraft(undefined);
      }}>Apply condition</Button><Button onClick={() => setDraft(undefined)}>Cancel</Button></Space>
    </Space></div> : null}
    {conditions.map(condition => { const key = JSON.stringify(condition.path); return <div className="guided-condition-row" key={key} style={{ marginInlineStart: condition.depth * 14 }}>
      <Typography.Text>{describeTemplatePredicate(condition.predicate, fields)}</Typography.Text>
      {removing === key ? <Space wrap>{(['truthy', ...(condition.hasElse ? ['falsy' as const] : []), 'none'] as const).map(branch => <Button key={branch} size="small" danger={branch === 'none'} onClick={() => {
        const next = unwrapValueTemplateCondition(props.value, condition.path, branch); props.onChange(next); commit(next); setRemoving(undefined);
      }}>{branch === 'truthy' ? 'Keep Then' : branch === 'falsy' ? 'Keep Otherwise' : 'Remove all text'}</Button>)}<Button size="small" onClick={() => setRemoving(undefined)}>Cancel</Button></Space>
        : <Space><Button type="text" size="small" disabled={Boolean(props.disabled)} icon={<Pencil size={14} />} aria-label="Edit condition" onClick={() => setDraft(condition)} />
          <Button type="text" size="small" disabled={Boolean(props.disabled)} danger icon={<Trash2 size={14} />} aria-label="Remove condition" onClick={() => setRemoving(key)} /></Space>}
    </div>; })}
    <div className="guided-template-preview"><Typography.Text strong>Preview</Typography.Text>
      {fields.filter(field => used.has(field.token)).map(field => <div key={field.token} className="template-preview-field">
        <Typography.Text>{field.label}</Typography.Text>
        <TemplateComparisonValue field={field} value={conditionValues[field.token] ?? field.conditionSampleValue ?? field.sampleValue ?? (field.valueType === 'boolean' ? true : field.valueType === 'number' ? 0 : '')}
          onChange={value => { if (!Array.isArray(value)) setSamples({ ...samples, [field.token]: value }); }} />
        <Checkbox checked={!missing[field.token]} onChange={event => setMissing({ ...missing, [field.token]: !event.target.checked })}>Available</Checkbox>
      </div>)}
      <div className="template-preview-output" aria-live="polite">{preview || (props.emptyResult === 'reject' ? 'No output — this message cannot be sent' : 'No output — message is suppressed')}</div>
    </div>
  </div>;
}
function predicateFields(predicate: TemplatePredicate): string[] {
  return predicate.kind === 'all' || predicate.kind === 'any' ? predicate.rules.flatMap(predicateFields) : [predicate.token];
}
