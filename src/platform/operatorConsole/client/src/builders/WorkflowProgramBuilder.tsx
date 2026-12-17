import { useState, type ReactElement } from 'react';
import { Alert, Button, Card, Input, Select, Space, Typography } from '@m3/ui';
import { Plus, Trash2 } from 'lucide-react';
import { SchemaValueInput, StringListInput } from '../components/SchemaForm';
import { asRecord, type JsonRecord } from '../components/value';
import type { ControlSchemaMetadata } from '../types';
import type { WorkflowProgram, WorkflowNode, WorkflowActionDeclaration, WorkflowBinding } from '../../../../workflows/contracts';
import { CONSOLE_WORKFLOW_ROUTE, type ConsoleWorkflowRouting } from '../../../../../../packages/plugin-sdk/src/console-view';
import { workflowFormFields, setWorkflowFormValue, type WorkflowFormField } from '../../../../workflows/form';

export interface WorkflowBuilderAction extends WorkflowActionDeclaration { label: string; description: string }
const resultFields: WorkflowFormField[] = [
  { path: ['status'], label: 'Final outcome', type: 'string', required: true, values: ['selected', 'counted', 'measured', 'quorum_not_met', 'no_decision'] },
  { path: ['winnerOptionId'], label: 'Winning option', type: 'string', required: true },
  { path: ['selectedOptionIds'], label: 'Selected option', type: 'string', required: true },
  { path: ['total'], label: 'Final count total', type: 'number', required: true },
  { path: ['responseCount'], label: 'Participant count', type: 'number', required: true },
  { path: ['turnoutBasisPoints'], label: 'Turnout (basis points)', type: 'number', required: true },
  { path: ['quorumMet'], label: 'Quorum met', type: 'boolean', required: true }
];
const samePath = (left: string[], right: string[]) => left.join('.') === right.join('.');
const at = (input: JsonRecord, path: string[]): unknown => path.reduce<unknown>((value, key) => asRecord(value)[key], input);
const schemaFor = (field: WorkflowFormField): ControlSchemaMetadata => field.values
  ? { type: 'enum', enum: field.values.map((value) => ({ value: String(value), label: String(value) })) }
  : { type: field.type === 'integer' ? 'number' : field.type };

export function WorkflowProgramBuilder(props: {
  actions: WorkflowBuilderAction[]; routing?: ConsoleWorkflowRouting | undefined; value?: WorkflowProgram | undefined; onChange(program: WorkflowProgram | undefined, commit: boolean): void;
}): ReactElement {
  const [actionId, setActionId] = useState<string>();
  const nodes = props.value?.nodes ?? [];
  const update = (id: string, change: (node: WorkflowNode) => WorkflowNode, commit = true) => props.onChange({ version: 1,
    nodes: nodes.map((node) => node.id === id ? change(node) : node) }, commit);
  const setNodes = (next: WorkflowNode[]) => props.onChange(next.length ? { version: 1, nodes: next } : undefined, true);
  const remove = (id: string) => setNodes(nodes.filter(node => node.id !== id));
  if (props.routing) return <RoutingRules routing={props.routing} nodes={nodes} onUpdate={update} onRemove={remove} onChange={setNodes} />;
  return <Card size="small" title="Actions after the result">
    <Space direction="vertical" className="full-width">
      <Typography.Text type="secondary">Actions are validated for the requester when the poll is created. The requester chooses automatic application or confirmation in chat. Option references use option:1, option:2, etc., or an exact option label.</Typography.Text>
      {!props.actions.length ? <Alert type="info" message="No plugins enabled in this Bot Profile provide poll outcome actions." /> : null}
      {nodes.map((node) => {
        const action = props.actions.find((action) => action.actionId === node.actionId && action.version === node.version);
        return <Card size="small" key={node.id} title={`${node.id} · ${action?.label ?? node.actionId}`} extra={<Button type="text" danger
          aria-label={`Delete ${node.id}`} icon={<Trash2 size={14} />} onClick={() => remove(node.id)} />}>
          <Space direction="vertical" className="full-width">
            {!action ? <Alert type="warning" message="This action provider is unavailable. Its saved configuration is retained." /> : <>
              <Typography.Text type="secondary">{action.description}</Typography.Text>
              <ActionInputFields schema={action.inputSchema} input={node.input} onChange={(input, commit) => update(node.id, (current) => ({ ...current, input }), commit)} />
            </>}
            <Typography.Text strong>Run when all conditions match</Typography.Text>
            {node.conditions.map((condition, index) => {
              const field = resultFields.find((field) => samePath(field.path, condition.path)) ?? resultFields[0]!;
              const change = (patch: Partial<typeof condition>, commit = true) => update(node.id, (current) => ({ ...current,
                conditions: current.conditions.map((entry, i) => i === index ? { ...entry, ...patch } : entry) }), commit);
              return <Space key={index} wrap align="start">
                <Select aria-label="Result field" value={condition.path.join('.')} style={{ minWidth: 190 }} options={resultFields.map((field) => ({ value: field.path.join('.'), label: field.label }))}
                  onChange={(value) => { const next = resultFields.find((field) => field.path.join('.') === value)!;
                    change({ path: next.path, operator: value === 'selectedOptionIds' ? 'includes' : 'eq', value: next.values?.[0] ?? (next.type === 'boolean' ? true : next.type === 'number' ? 0 : '') }); }} />
                <Select aria-label="Condition comparison" value={condition.operator} options={(condition.path[0] === 'selectedOptionIds' ? ['includes'] : field.type === 'number' ? ['eq', 'gt', 'gte', 'lt', 'lte'] : ['eq']).map((value) => ({ value, label: ({ eq: 'equals', includes: 'includes', gt: '>', gte: '≥', lt: '<', lte: '≤' } as Record<string, string>)[value] }))}
                  onChange={(operator) => change({ operator })} />
                <SchemaValueInput schema={schemaFor(field)} value={condition.value} onChange={(value) => change({ value }, false)} onCommit={(value) => change({ value })} />
                <Button type="text" danger aria-label="Delete condition" icon={<Trash2 size={14} />} onClick={() => update(node.id, (current) => ({ ...current, conditions: current.conditions.filter((_entry, i) => i !== index) }))} />
              </Space>;
            })}
            <Button icon={<Plus size={14} />} onClick={() => update(node.id, (current) => ({ ...current, conditions: [...current.conditions, { path: ['status'], operator: 'eq', value: 'selected' }] }))}>Add condition</Button>
            <Typography.Text strong>Set fields from results or earlier actions</Typography.Text>
            {node.bindings.map((binding, index) => <BindingEditor key={index} binding={binding} fields={action ? fieldsIncludingRecords(action.inputSchema, node.input) : []}
              predecessors={nodes.filter((entry) => entry.id !== node.id).flatMap((entry) => {
                const provider = props.actions.find((action) => action.actionId === entry.actionId);
                return provider ? workflowFormFields(provider.outputSchema).map((field) => ({ field, nodeId: entry.id })) : [];
              })}
              onChange={(binding, commit) => update(node.id, (current) => ({ ...current, bindings: current.bindings.map((entry, i) => i === index ? binding : entry) }), commit)}
              onDelete={() => update(node.id, (current) => ({ ...current, bindings: current.bindings.filter((_entry, i) => i !== index) }))} />)}
            <Button icon={<Plus size={14} />} onClick={() => update(node.id, (current) => ({ ...current, bindings: [...current.bindings, {
              inputPath: fieldsIncludingRecords(action?.inputSchema ?? {}, node.input)[0]?.path ?? ['value'], source: { kind: 'result', path: ['winnerOptionId'] }, mapping: []
            }] }))}>Add result mapping</Button>
            <Typography.Text strong>Actions that must finish first</Typography.Text>
            <StringListInput value={node.dependsOn} options={nodes.filter((entry) => entry.id !== node.id).map((entry) => ({ value: entry.id,
              label: `${entry.id} · ${props.actions.find((action) => action.actionId === entry.actionId)?.label ?? entry.actionId}` }))}
              onChange={(dependsOn) => update(node.id, (current) => ({ ...current, dependsOn }), false)} onCommit={(dependsOn) => update(node.id, (current) => ({ ...current, dependsOn }))} />
          </Space>
        </Card>;
      })}
      <Space wrap><Select showSearch optionFilterProp="label" placeholder="Choose an action" style={{ minWidth: 240 }} value={actionId}
        options={props.actions.map((action) => ({ value: action.actionId, label: action.label }))} onChange={setActionId} />
        <Button icon={<Plus size={14} />} disabled={!actionId || nodes.length >= 64} onClick={() => {
          const action = props.actions.find((action) => action.actionId === actionId)!;
          let index = nodes.length + 1;
          while (nodes.some((node) => node.id === `action-${index}`)) index += 1;
          props.onChange({ version: 1, nodes: [...nodes, { id: `action-${index}`, actionId: action.actionId, version: action.version,
            input: {}, conditions: [], bindings: [], dependsOn: [] }] }, true);
        }}>Add action</Button></Space>
    </Space>
  </Card>;
}

function RoutingRules(props: {
  routing: ConsoleWorkflowRouting; nodes: WorkflowNode[];
  onUpdate(id: string, change: (node: WorkflowNode) => WorkflowNode): void;
  onRemove(id: string): void; onChange(nodes: WorkflowNode[]): void;
}): ReactElement {
  const match = (node: WorkflowNode) => node.conditions.length ? String(node.conditions[0]?.value ?? '') : '';
  const choices = [
    { value: '', label: props.routing.choices.length ? 'For other answers' : 'After answering' },
    ...props.routing.choices.map(value => ({ value, label: value }))
  ];
  const available = (current?: WorkflowNode) => choices.filter(choice => !props.nodes.some(node => node !== current && match(node) === choice.value));
  const condition = (value: string): WorkflowNode['conditions'] => value ? [{ path: ['answer'], operator: 'eq', value }] : [];
  const unused = available();
  return <Card size="small" title="Conversation routing">
    <Space direction="vertical" className="full-width">
      <Typography.Text type="secondary">Answers without a matching route continue to the next question or to review at the end.</Typography.Text>
      {props.nodes.map(node => <Space key={node.id} wrap>
        <Select aria-label="When the answer is" value={match(node)} options={available(node)} style={{ minWidth: 180 }}
          onChange={value => props.onUpdate(node.id, current => ({ ...current, conditions: condition(value) }))} />
        <Select aria-label="Continue to" placeholder="Choose a destination" value={node.input.destination as string | undefined || undefined}
          options={props.routing.destinations} style={{ minWidth: 200 }}
          onChange={destination => props.onUpdate(node.id, current => ({ ...current, input: { destination } }))} />
        <Button type="text" danger aria-label="Remove route" icon={<Trash2 size={14} />} onClick={() => props.onRemove(node.id)} />
      </Space>)}
      <Button icon={<Plus size={14} />} disabled={!unused.length || props.nodes.length >= 64} onClick={() => {
        let index = 1;
        while (props.nodes.some(node => node.id === 'route-' + index)) index++;
        props.onChange([...props.nodes, { id: 'route-' + index, actionId: CONSOLE_WORKFLOW_ROUTE, version: 1,
          input: {}, conditions: condition(unused[0]!.value), bindings: [], dependsOn: [] }]);
      }}>Add route</Button>
    </Space>
  </Card>;
}

function fieldsIncludingRecords(schema: JsonRecord, input: JsonRecord, path: string[] = []): WorkflowFormField[] {
  const fields = workflowFormFields(schema, path);
  const records = (current: JsonRecord, prefix: string[]): WorkflowFormField[] => Object.entries(asRecord(current.properties)).flatMap(([name, raw]) => {
    const property = asRecord(raw);
    const fullPath = [...prefix, name];
    if (asRecord(property.additionalProperties).type === 'string') return Object.keys(asRecord(at(input, fullPath))).map((key) => ({ path: [...fullPath, key], label: key, type: 'string' as const, required: false }));
    return records(property, fullPath);
  });
  return [...fields, ...records(schema, path)];
}
function ActionInputFields(props: { schema: JsonRecord; input: JsonRecord; onChange(input: JsonRecord, commit: boolean): void }) {
  const [fieldPath, setFieldPath] = useState<string>();
  const [recordKey, setRecordKey] = useState('');
  const fields = fieldsIncludingRecords(props.schema, props.input);
  const recordFields = (schema: JsonRecord, prefix: string[] = []): { path: string[]; label: string }[] => Object.entries(asRecord(schema.properties)).flatMap(([name, raw]) => {
    const property = asRecord(raw); const path = [...prefix, name];
    return asRecord(property.additionalProperties).type === 'string' ? [{ path, label: String(property.title ?? path.join('.')) }] : recordFields(property, path);
  });
  const records = recordFields(props.schema);
  const set = (field: WorkflowFormField, value: unknown, commit: boolean) => { const input = structuredClone(props.input); setWorkflowFormValue(input, field.path, value); props.onChange(input, commit); };
  return <Space direction="vertical" className="full-width">
    {fields.filter((field) => at(props.input, field.path) !== undefined).map((field) => <label key={field.path.join('.')}>
      <span>{field.label}</span><SchemaValueInput schema={schemaFor(field)} value={at(props.input, field.path)} onChange={(value) => set(field, value, false)} onCommit={(value) => set(field, value, true)} />
    </label>)}
    <Space wrap><Select aria-label="Field to configure" showSearch optionFilterProp="label" value={fieldPath} onChange={setFieldPath} style={{ minWidth: 230 }}
      options={[...fields.map((field) => ({ value: field.path.join('.'), label: field.label })), ...records.map((field) => ({ value: field.path.join('.') + '.*', label: `${field.label}: add a field` }))]} />
      {fieldPath?.endsWith('.*') ? <Input aria-label="Custom field name" placeholder="Field name from the provider" value={recordKey} onChange={(event) => setRecordKey(event.target.value)} /> : null}
      <Button icon={<Plus size={14} />} disabled={!fieldPath || (fieldPath.endsWith('.*') && !recordKey.trim())} onClick={() => {
        const field = fieldPath!.endsWith('.*') ? { path: [...fieldPath!.slice(0, -2).split('.'), recordKey.trim()], type: 'string' as const, label: recordKey, required: false }
          : fields.find((field) => field.path.join('.') === fieldPath)!;
        set(field, field.values?.[0] ?? (field.type === 'boolean' ? false : field.type === 'number' || field.type === 'integer' ? 0 : ''), true);
      }}>Configure field</Button></Space>
  </Space>;
}

function BindingEditor(props: { binding: WorkflowBinding; fields: WorkflowFormField[]; predecessors: { field: WorkflowFormField; nodeId: string }[];
  onChange(binding: WorkflowBinding, commit: boolean): void; onDelete(): void }) {
  const { binding } = props;
  const target = props.fields.find((field) => samePath(field.path, binding.inputPath));
  const sourceKey = binding.source.kind === 'result' ? `result:${binding.source.path.join('.')}` : `${binding.source.nodeId}:${binding.source.path.join('.')}`;
  const sources = [...resultFields.map((field) => ({ field, key: `result:${field.path.join('.')}`, source: { kind: 'result' as const, path: field.path } })),
    ...props.predecessors.map(({ field, nodeId }) => ({ field, key: `${nodeId}:${field.path.join('.')}`, source: { kind: 'node' as const, nodeId, path: field.path } }))];
  const source = sources.find((entry) => entry.key === sourceKey);
  return <Card size="small" extra={<Button type="text" danger aria-label="Delete mapping" icon={<Trash2 size={14} />} onClick={props.onDelete} />}>
    <Space direction="vertical" className="full-width"><Space wrap>
      <Select showSearch optionFilterProp="label" aria-label="Target field" value={binding.inputPath.join('.')} options={props.fields.map((field) => ({ value: field.path.join('.'), label: field.label }))}
        onChange={(value) => props.onChange({ ...binding, inputPath: value.split('.') }, true)} />
      <Select showSearch optionFilterProp="label" aria-label="Source value" value={sourceKey} options={sources.map((entry) => ({ value: entry.key, label: `${entry.source.kind === 'node' ? entry.source.nodeId + ': ' : ''}${entry.field.label}` }))}
        onChange={(value) => props.onChange({ ...binding, source: sources.find((entry) => entry.key === value)!.source }, true)} />
      <Select aria-label="Mapping mode" value={binding.mapping ? 'mapped' : 'direct'} options={[{ value: 'mapped', label: 'Map values' }, { value: 'direct', label: 'Use value directly' }]}
        onChange={(value) => { const next = { ...binding }; if (value === 'mapped') next.mapping = []; else delete next.mapping; props.onChange(next, true); }} />
    </Space>
    {(binding.mapping ?? []).map((entry, index) => {
      const change = (patch: Partial<typeof entry>, commit: boolean) => props.onChange({ ...binding, mapping: binding.mapping!.map((value, i) => i === index ? { ...value, ...patch } : value) }, commit);
      return <Space key={index} wrap><SchemaValueInput schema={source ? schemaFor(source.field) : { type: 'string' }} value={entry.from} onChange={(from) => change({ from }, false)} onCommit={(from) => change({ from }, true)} />
        <Typography.Text>→</Typography.Text><SchemaValueInput schema={target ? schemaFor(target) : { type: 'string' }} value={entry.to} onChange={(to) => change({ to }, false)} onCommit={(to) => change({ to }, true)} />
        <Button type="text" danger aria-label="Delete mapped value" icon={<Trash2 size={14} />} onClick={() => props.onChange({ ...binding, mapping: binding.mapping!.filter((_entry, i) => i !== index) }, true)} /></Space>;
    })}
    {binding.mapping ? <Button icon={<Plus size={14} />} onClick={() => props.onChange({ ...binding, mapping: [...binding.mapping!, { from: '', to: target?.type === 'number' ? 0 : '' }] }, true)}>Add mapped value</Button> : null}
    </Space>
  </Card>;
}
