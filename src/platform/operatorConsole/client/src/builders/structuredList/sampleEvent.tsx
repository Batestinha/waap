import { useState, type ReactElement } from 'react';
import { AutoComplete, Checkbox, Input, Select, Typography } from '@m3/ui';
import { TemplateComparisonValue } from '../../components/TemplatePredicateInput';
import { defaultSampleValue, type CapabilityVariable, type SampleEvent, type SampleValue } from './model';

interface SampleProps {
  sample: SampleEvent;
  onChange(next: SampleEvent): void;
  refreshing?: boolean | undefined;
  pendingSample?: string | undefined;
}

function SampleField({ variable, question, sample, onChange, refreshing, pendingSample }: SampleProps & {
  variable: CapabilityVariable; question?: boolean;
}): ReactElement {
  const { token, valueType } = variable;
  const suggestions = valueType === 'text' ? variable.options : undefined;
  const value = sample[token]?.value ?? defaultSampleValue(variable);
  const available = sample[token]?.available ?? true;
  const change = (patch: Partial<SampleValue>) => onChange({
    ...sample, [token]: { value, available, selectedOption: valueType === 'enum', ...patch }
  });
  return <div className="structured-sample-value">
    <strong>{variable.label}</strong>
    {suggestions?.length ? <AutoComplete aria-label={`${variable.label} sample`}
      value={sample[token]?.literal ? String(value) : suggestions.find(option => option.value === value)?.label ?? String(value)}
      options={suggestions} filterOption={(query, option) => String(option?.label ?? '').toLocaleLowerCase().includes(query.toLocaleLowerCase())}
      onChange={text => change({ value: text, selectedOption: true, literal: true })}
      onSelect={id => change({ value: id, selectedOption: true, literal: false })} />
      : valueType === 'enum' || valueType === 'boolean' || valueType === 'number'
      ? <TemplateComparisonValue field={variable} value={value}
        disabled={refreshing && valueType === 'enum' && token !== pendingSample}
        onChange={next => { if (!Array.isArray(next)) change({ value: next }); }} />
      : <Input aria-label={`${variable.label} sample`} value={String(value)} onChange={event => change({ value: event.target.value })} />}
    {variable.optional || valueType !== 'boolean'
      ? <Checkbox checked={available} aria-label={`${variable.label} ${question ? 'answered' : 'available'}`}
        onChange={event => change({ available: event.target.checked })}>{question ? 'Answered' : 'Available'}</Checkbox> : null}
  </div>;
}

export function SampleEventBar(props: SampleProps & {
  variables: readonly CapabilityVariable[];
  questions(): ReadonlySet<string>;
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState<string>();
  if (!props.variables.length && !props.refreshing) return null;
  let content = null;
  if (open) {
    const byToken = new Map(props.variables.map(variable => [variable.token, variable]));
    const questions = props.questions();
    const extraFields = props.variables.filter(variable => !questions.has(variable.token));
    const selected = extraFields.find(variable => variable.token === field);
    const options = extraFields.map(({ group, label, token }) => ({
      value: token, label: group ? `${group} · ${label}` : label, search: [group, label, token].filter(Boolean).join(' ')
    }));
    content = <div className="structured-sample-body">
      <Typography.Text type="secondary">Try answers to see which questions and messages appear.</Typography.Text>
      <div className="structured-sample-values">{[...questions].map(token => {
        const variable = byToken.get(token);
        return variable ? <SampleField key={token} {...props} variable={variable} question /> : null;
      })}</div>
      {options.length ? <div className="structured-sample-extra">
        <Select<string | null> aria-label="Other sample fields" placeholder="Find another sample field" showSearch allowClear
          optionFilterProp="search" options={options} value={selected?.token ?? null} onChange={next => setField(next ?? undefined)}
          optionRender={option => <div className="structured-sample-option">{option.label}<small>{option.value}</small></div>} />
        {selected ? <SampleField key={selected.token} {...props} variable={selected} /> : null}
      </div> : null}
    </div>;
  }
  return <details className="structured-sample-bar" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Sample event</summary>
    {content}
  </details>;
}
