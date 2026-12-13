import { Button, Input, InputNumber, Select, Space, Typography } from '@m3/ui';
import { Plus, Trash2 } from 'lucide-react';
import { useSyncExternalStore, type ReactElement } from 'react';
import { StringListInput } from './SchemaForm';
import { validateTemplatePredicateIssues, templateComparisonOperators, TEMPLATE_OPERATOR_LABELS, type TemplateConditionVariable,
  type TemplatePredicate, type TemplateComparisonOperator, type TemplateScalar } from '../../../../templates/conditionalTemplate';

export function defaultTemplatePredicate(field: TemplateConditionVariable): TemplatePredicate {
  if (!field.valueType || (field.valueType === 'text' && field.optional)) return { kind: 'available', token: field.token };
  return { kind: 'compare', token: field.token, operator: 'eq', value: field.valueType === 'number' ? 0
    : field.valueType === 'boolean' ? true : field.valueType === 'enum' ? field.options?.[0]?.value ?? '' : '' };
}
let copiedRule: TemplatePredicate | undefined;
const listeners = new Set<() => void>();
function subscribeRule(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

type PredicateProps = {
  value: TemplatePredicate; fields: TemplateConditionVariable[]; onChange(value: TemplatePredicate): void; depth?: number;
};

export function TemplatePredicateInput(props: PredicateProps): ReactElement {
  const saved = useSyncExternalStore(subscribeRule, () => copiedRule, () => undefined);
  return <>
    <PredicateFields {...props} />
    {!props.depth && <Space size={4}>
      <Button type="link" size="small" onClick={() => {
        copiedRule = structuredClone(props.value);
        listeners.forEach(listener => listener());
      }}>Copy rule</Button>
      {saved && <Button type="link" size="small" disabled={validateTemplatePredicateIssues(saved, props.fields).length > 0}
        onClick={() => props.onChange(structuredClone(saved))}>Paste rule</Button>}
    </Space>}
  </>;
}

function PredicateFields(props: {
  value: TemplatePredicate; fields: TemplateConditionVariable[]; onChange(value: TemplatePredicate): void; depth?: number;
}): ReactElement {
  const { value, fields } = props;
  const first = fields[0];
  if (!first) return <Typography.Text>No condition fields are available.</Typography.Text>;
  if (value.kind === 'all' || value.kind === 'any' || value.kind === 'none') return <div className="template-rule-group">
    <Select aria-label="Match rules" value={value.kind} options={[{ value: 'all', label: 'All rules (AND)' }, { value: 'any', label: 'Any rule (OR)' }, { value: 'none', label: 'None of the rules' }]}
      onChange={(kind: 'all' | 'any' | 'none') => props.onChange({ ...value, kind })} />
    {value.rules.map((rule, index) => <div className="template-rule" key={index}>
      <TemplatePredicateInput value={rule} fields={fields} depth={(props.depth ?? 0) + 1}
        onChange={next => props.onChange({ ...value, rules: value.rules.map((item, position) => position === index ? next : item) })} />
      <Button type="text" danger icon={<Trash2 size={14} />} aria-label="Remove rule" disabled={value.rules.length === 1}
        onClick={() => props.onChange({ ...value, rules: value.rules.filter((_, position) => position !== index) })} />
    </div>)}
    <Space wrap>
      <Button size="small" icon={<Plus size={14} />} disabled={value.rules.length >= 128} onClick={() => props.onChange({ ...value, rules: [...value.rules, defaultTemplatePredicate(first)] })}>Add rule</Button>
      <Button size="small" icon={<Plus size={14} />} disabled={(props.depth ?? 0) >= 14} onClick={() => props.onChange({ ...value, rules: [...value.rules, { kind: 'any', rules: [defaultTemplatePredicate(first)] }] })}>Add group</Button>
      {value.rules.length === 1 ? <Button size="small" onClick={() => props.onChange(value.rules[0]!)}>Remove group</Button> : null}
    </Space>
  </div>;
  const field = fields.find(item => item.token === value.token) ?? first;
  const operator = value.kind === 'compare' ? value.operator : value.kind;
  const operators = templateComparisonOperators(field).map(item => ({ value: item, label: TEMPLATE_OPERATOR_LABELS[item] }));
  if (field.optional || !field.valueType || value.kind === 'available' || value.kind === 'unavailable') operators.push({ value: 'available' as TemplateComparisonOperator, label: 'is available' }, { value: 'unavailable' as TemplateComparisonOperator, label: 'is unavailable' });
  if (value.kind === 'legacy-presence') operators.unshift({ value: 'legacy-presence' as TemplateComparisonOperator, label: 'has a value (existing condition)' });
  return <div className="template-rule-fields">
    <Select aria-label="Condition field" showSearch optionFilterProp="label" value={field.token} options={fields.map(item => ({ value: item.token, label: item.label }))}
      onChange={token => props.onChange(defaultTemplatePredicate(fields.find(item => item.token === token)!))} />
    <Select aria-label="Condition operator" value={operator} options={operators} onChange={next => {
      if (next === 'available' || next === 'unavailable' || next === 'legacy-presence') props.onChange({ kind: next, token: field.token });
      else {
        const scalar = value.kind === 'compare' ? Array.isArray(value.value) ? value.value[0]! : value.value
          : field.valueType === 'number' ? 0 : field.valueType === 'boolean' ? true : field.options?.[0]?.value ?? '';
        props.onChange({ kind: 'compare', token: field.token, operator: next as TemplateComparisonOperator, value: next === 'in' || next === 'not-in' ? [scalar] : scalar });
      }
    }} />
    {value.kind === 'compare' ? <TemplateComparisonValue field={field} value={value.value} onChange={next => props.onChange({ ...value, value: next })} /> : null}
    <Button size="small" onClick={() => props.onChange({ kind: 'all', rules: [value, defaultTemplatePredicate(first)] })}>Combine rules</Button>
    {field.description ? <Typography.Text type="secondary">{field.description}</Typography.Text> : null}
  </div>;
}
export function TemplateComparisonValue(props: { field: TemplateConditionVariable; disabled?: boolean | undefined; value: TemplateScalar | TemplateScalar[]; onChange(value: TemplateScalar | TemplateScalar[]): void }): ReactElement {
  if (Array.isArray(props.value)) return <StringListInput value={props.value.map(String)} options={props.field.options ?? []} onChange={props.onChange} onCommit={props.onChange} />;
  if (props.field.valueType === 'enum' || props.field.valueType === 'boolean') return <Select {...(props.disabled !== undefined ? { disabled: props.disabled } : {})} aria-label={`${props.field.label} value`} showSearch optionFilterProp="label" value={String(props.value)}
    options={props.field.valueType === 'boolean' ? [{ value: 'true', label: 'True' }, { value: 'false', label: 'False' }] : props.field.options ?? []}
    onChange={value => props.onChange(props.field.valueType === 'boolean' ? value === 'true' : value)} />;
  if (props.field.valueType === 'number') return <InputNumber aria-label={`${props.field.label} value`} value={typeof props.value === 'number' ? props.value : null} addonAfter={props.field.unit}
    onChange={value => { if (value !== null) props.onChange(value); }} />;
  return <Input aria-label={`${props.field.label} value`} value={String(props.value)} onChange={event => props.onChange(event.target.value)} />;
}
