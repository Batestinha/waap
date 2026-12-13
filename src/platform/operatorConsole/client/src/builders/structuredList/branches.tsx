import type { ReactElement } from 'react';
import { Button, Popconfirm, Select, Space, Switch, Typography } from '@m3/ui';
import { ArrowDown, ArrowUp, GitBranch, Plus, Trash2 } from 'lucide-react';
import {
  STRUCTURED_BRANCH_LIMITS, structuredBranchArmIds, structuredBranchPath, structuredSlug,
  type StructuredBranch
} from '../../../../../../../packages/plugin-sdk/src/structured-list';
import type { TemplateScalar } from '../../../../../../../packages/plugin-sdk/src/template-predicates';
import { StringListInput } from '../../components/SchemaForm';
import { ConditionField } from './fields';
import type { CapabilityVariable } from './model';

/**
 * Core API 0.3.87 (USER 12-11: "can't we get real branches?"): one branch of a steps list, edited beside the timeline.
 * A branch follows one earlier answer; each path lists the answers that take it, and Otherwise takes every other answer
 * (or none). The questions of a path are those drawn inside it.
 */
export function BranchInspector(props: {
  branch: StructuredBranch;
  branches: readonly StructuredBranch[];
  /** The variables the branch's first question may read: the answers before the branch. */
  variables: readonly CapabilityVariable[];
  /** How many rows each path holds (nested branches' rows included). */
  rowCount(armId: string): number;
  noun: string;
  onChange(next: StructuredBranch): void;
  onRemove(): void;
  onInline?: (() => void) | undefined;
  onMoveUp?: (() => void) | undefined;
  onMoveDown?: (() => void) | undefined;
}): ReactElement {
  const { branch } = props;
  const subject = props.variables.find((variable) => variable.token === branch.on);
  const taken = props.branches.flatMap((candidate) => [candidate.id, ...structuredBranchArmIds(candidate)]);
  const options = subject?.valueType === 'boolean' && !subject.options?.length
    ? [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] : subject?.options ?? [];
  const toStored = (value: string): TemplateScalar => subject?.valueType === 'boolean' && (value === 'true' || value === 'false') ? value === 'true'
    : subject?.valueType === 'number' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
  // An answer belongs to one path: picking it in one path takes it out of the others.
  const setValues = (index: number, values: string[]) => {
    const stored = values.map(toStored);
    const key = (value: TemplateScalar) => JSON.stringify(value);
    const picked = new Set(stored.map(key));
    props.onChange({ ...branch, arms: branch.arms.map((arm, at) => at === index ? { ...arm, values: stored }
      : { ...arm, values: arm.values.filter((value) => !picked.has(key(value))) }) });
  };
  const depth = branch.in ? structuredBranchPath(props.branches, branch.in).length : 0;
  const noun = props.noun.toLowerCase();
  return <section className="structured-branch-inspector" aria-label="Branch editor">
    <header className="structured-inspector-head">
      <div>
        <div className="structured-question-kicker"><Typography.Text type="secondary"><GitBranch size={14} aria-hidden /> Branch{depth ? ` (inside another, level ${depth + 1})` : ''}</Typography.Text></div>
        <Typography.Title level={5}>If / Else If / Else</Typography.Title>
      </div>
      <Popconfirm title="Remove this branch?" description={`Its ${noun}s stay where they are and are asked whatever the answer.`}
        okText="Remove branch" okButtonProps={{ danger: true }} onConfirm={props.onRemove}>
        <Button size="small" danger icon={<Trash2 size={14} />}>Remove branch</Button>
      </Popconfirm>
    </header>
    <Space wrap className="branch-local-actions">
      {props.onInline && <Button onClick={props.onInline}>Convert to inline condition</Button>}
      <Button icon={<ArrowUp size={14} />} onClick={props.onMoveUp} disabled={!props.onMoveUp}>Move branch up</Button>
      <Button icon={<ArrowDown size={14} />} onClick={props.onMoveDown} disabled={!props.onMoveDown}>Move branch down</Button>
      <Button icon={<Plus size={14} />} disabled={branch.arms.length >= STRUCTURED_BRANCH_LIMITS.arms}
        onClick={() => props.onChange({ ...branch, arms: [...branch.arms, { id: structuredSlug(`${branch.id} path`, taken), values: [], when: '' }] })}>Add Else If</Button>
      <Space>
        <Switch aria-label="Otherwise path" checked={Boolean(branch.otherwise)} disabled={Boolean(branch.otherwise && props.rowCount(branch.otherwise.id))}
          onChange={(on) => props.onChange(on ? { ...branch, otherwise: { id: structuredSlug(`${branch.id} otherwise`, taken) } }
            : (({ otherwise: _otherwise, ...rest }) => rest)(branch))} />
        <Typography.Text>Else</Typography.Text>
      </Space>
    </Space>
    <Typography.Paragraph type="secondary" className="structured-branch-help">
      {`The conversation takes the first path whose conditions match, then continues after End If.`}
    </Typography.Paragraph>
    <label className="structured-branch-field">
      <Typography.Text strong>Answer used by simple comparisons</Typography.Text>
      <Select showSearch value={branch.on || null} placeholder="Choose an earlier answer" aria-label="Depends on the answer to" optionFilterProp="search"
        options={props.variables.map((variable) => ({ value: variable.token, search: `${variable.label} ${variable.token}`,
          label: <span className="structured-branch-option">{variable.label} <Typography.Text type="secondary">{`{${variable.token}}`}</Typography.Text></span> }))}
        onChange={(on: string) => props.onChange({ ...branch, on, arms: branch.arms.map((arm) => ({ ...arm, values: [] })) })} />
    </label>
    <ol className="structured-branch-paths">
      {branch.arms.map((arm, index) => {
      const count = props.rowCount(arm.id);
      const when = arm.when;
      const update = (when: string) => props.onChange({ ...branch, arms: branch.arms.map((candidate, at) => at === index ? { ...candidate, when } : candidate) });
        return <li key={arm.id} className="structured-branch-path" data-tone={String(index % 4)}>
          <div className="structured-branch-path-head">
            <label htmlFor={`branch-${branch.id}-${arm.id}`}><Typography.Text strong>{index ? 'Else If' : 'If'}</Typography.Text></label>
            <Typography.Text type="secondary">{count ? `${count} ${count === 1 ? noun : `${noun}s`}` : 'Empty'}</Typography.Text>
            <Button size="small" type="text" danger icon={<Trash2 size={14} />} aria-label={`Remove path ${index + 1}`}
              title={count ? `Move or delete its ${noun}s first` : 'Remove path'} disabled={count > 0 || branch.arms.length <= 1}
              onClick={() => props.onChange({ ...branch, arms: branch.arms.filter((_arm, at) => at !== index) })} />
          </div>
          {when === undefined ? <><StringListInput id={`branch-${branch.id}-${arm.id}`} value={arm.values.map(String)} disabled={!branch.on}
            placeholder={branch.on ? (options.length ? 'Choose the answers' : 'Type the answers') : 'Choose the answer it depends on first'}
            {...(options.length ? { options: options.map((option) => ({ value: option.value, label: option.label })), mode: 'multiple' as const } : { mode: 'tags' as const })}
            onChange={(values) => setValues(index, values)} />
            <Button size="small" onClick={() => update(branch.on && arm.values.length
              ? `(${arm.values.map(value => `${branch.on} == ${JSON.stringify(value)}`).join(' || ')})` : '')}>Use rule builder</Button></>
            : <ConditionField label="Match this path when" value={when} variables={props.variables} onChange={update} alwaysLabel="No rule yet" />}
        </li>;
      })}
      {branch.otherwise ? <li className="structured-branch-path" data-tone="otherwise">
        <div className="structured-branch-path-head">
          <Typography.Text strong>Else</Typography.Text>
          <Typography.Text type="secondary">{(() => { const count = props.rowCount(branch.otherwise!.id); return count ? `${count} ${count === 1 ? noun : `${noun}s`}` : 'Empty'; })()}</Typography.Text>
        </div>
        <Typography.Text type="secondary">When none of the earlier paths match.</Typography.Text>
      </li> : null}
    </ol>
  </section>;
}

/** The path a row is in, chosen in its editor: moving it puts it at the end of that path. */
export function RowPathSelect(props: {
  branches: readonly StructuredBranch[];
  arm: string | undefined;
  variables: readonly CapabilityVariable[];
  describe(values: readonly TemplateScalar[], subject: CapabilityVariable | undefined): string;
  onChange(arm: string | undefined): void;
}): ReactElement | null {
  if (!props.branches.length) return null;
  const labelOf = (branch: StructuredBranch) => props.variables.find((variable) => variable.token === branch.on)?.label ?? (branch.on ? `{${branch.on}}` : 'a new branch');
  const options = [{ value: '', label: 'Not in a branch' }, ...props.branches.flatMap((branch) => {
    const subject = props.variables.find((variable) => variable.token === branch.on);
    const prefix = structuredBranchPath(props.branches, branch.in).map(() => '· ').join('');
    return [...branch.arms.map((arm, index) => ({ value: arm.id, label: arm.when !== undefined ? `${prefix}${index ? 'Else If' : 'If'} · ${arm.when || 'No rule yet'}`
      : `${prefix}${labelOf(branch)} → ${arm.values.length ? props.describe(arm.values, subject) : `Path ${index + 1}`}` })),
      ...(branch.otherwise ? [{ value: branch.otherwise.id, label: `${prefix}${labelOf(branch)} → Otherwise` }] : [])];
  })];
  return <label className="structured-row-path">
    <Typography.Text strong>Branch path</Typography.Text>
    <Select value={props.arm ?? ''} aria-label="Branch path" options={options} onChange={(value: string) => props.onChange(value || undefined)} />
  </label>;
}
