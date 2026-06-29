import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Alert, Form, Input, InputNumber, Select, Space, Switch, Typography } from 'antd';
import type { ControlValueResponse } from '../types';
import { api, errorMessage } from '../api/client';

export function SchemaForm(props: {
  controls: ControlValueResponse[];
  scopeId?: string;
  onChanged: () => void;
  onMessage: (type: 'success' | 'warning' | 'error', message: string) => void;
}): ReactElement {
  const visible = useMemo(() => props.controls
    .filter((control) => control.descriptor.visibility !== 'internal')
    .sort((left, right) => left.descriptor.section.localeCompare(right.descriptor.section) || left.descriptor.order - right.descriptor.order), [props.controls]);

  if (!visible.length) {
    return <Alert type="info" showIcon message="No configurable controls are registered for this page." />;
  }

  const sections = new Map<string, ControlValueResponse[]>();
  for (const control of visible) {
    const rows = sections.get(control.descriptor.section) ?? [];
    rows.push(control);
    sections.set(control.descriptor.section, rows);
  }

  return (
    <Space direction="vertical" size="large" className="full-width">
      {[...sections.entries()].map(([section, controls]) => (
        <section key={section}>
          <h3>{section}</h3>
          <Space direction="vertical" size="middle" className="full-width">
            {controls.map((control) => (
              <ControlField
                key={control.descriptor.id}
                control={control}
                onChanged={props.onChanged}
                onMessage={props.onMessage}
                {...(props.scopeId ? { scopeId: props.scopeId } : {})}
              />
            ))}
          </Space>
        </section>
      ))}
    </Space>
  );
}

function ControlField(props: {
  control: ControlValueResponse;
  scopeId?: string;
  onChanged: () => void;
  onMessage: (type: 'success' | 'warning' | 'error', message: string) => void;
}): ReactElement {
  const { descriptor } = props.control;
  const [draft, setDraft] = useState<unknown>(() => controlDraft(props.control));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(controlDraft(props.control));
  }, [props.control]);

  const save = async (value: unknown = draft) => {
    if (!descriptor.configurable || saving) {
      return;
    }
    if (descriptor.dangerous && !window.confirm(descriptor.confirmation?.message ?? `Apply ${descriptor.label}?`)) {
      setDraft(controlDraft(props.control));
      return;
    }
    if (props.control.redacted && typeof value === 'string' && !value.trim()) {
      return;
    }
    setSaving(true);
    try {
      await api(`/api/v1/operator-console/controls/${encodeURIComponent(descriptor.id)}`, {
        method: 'PATCH',
        bodyJson: {
          value: parseControlValue(value, descriptor.schema.type),
          ...(props.scopeId ? { scopeId: props.scopeId } : {})
        }
      });
      props.onMessage('success', `Saved ${descriptor.label}.`);
      props.onChanged();
    } catch (error) {
      props.onMessage('error', errorMessage(error));
      setDraft(controlDraft(props.control));
    } finally {
      setSaving(false);
    }
  };

  const disabled = !descriptor.configurable || saving;
  const help = [
    descriptor.description,
    descriptor.restartRequirement !== 'NO_RESTART' ? `Restart: ${descriptor.restartRequirement}` : '',
    props.control.validationWarnings.join(' ')
  ].filter(Boolean).join(' ');

  return (
    <Form.Item
      label={descriptor.label}
      className="schema-form-item"
      {...(help ? { extra: <Typography.Text type="secondary">{help}</Typography.Text> } : {})}
      {...(props.control.validationWarnings.length ? { validateStatus: 'warning' as const } : {})}
    >
      {renderControlInput({ control: props.control, draft, disabled, setDraft, save })}
    </Form.Item>
  );
}

function renderControlInput(input: {
  control: ControlValueResponse;
  draft: unknown;
  disabled: boolean;
  setDraft: (value: unknown) => void;
  save: (value?: unknown) => Promise<void>;
}): ReactElement {
  const descriptor = input.control.descriptor;
  const options = descriptor.ui.options ?? descriptor.schema.enum ?? [];
  if (descriptor.schema.type === 'boolean' || descriptor.ui.widget === 'toggle') {
    return (
      <Switch
        disabled={input.disabled}
        checked={input.draft === true || input.draft === 'true'}
        onChange={(checked) => {
          input.setDraft(checked);
          void input.save(checked);
        }}
      />
    );
  }
  if (descriptor.ui.widget === 'select' || descriptor.ui.widget === 'segmented' || descriptor.schema.type === 'enum') {
    return (
      <Select
        disabled={input.disabled}
        value={input.draft === '' ? undefined : String(input.draft)}
        placeholder="Unset"
        options={options.map((option) => ({ value: option.value, label: option.label }))}
        onChange={(value) => {
          input.setDraft(value);
          void input.save(value);
        }}
      />
    );
  }
  if (descriptor.schema.type === 'number' || descriptor.ui.widget === 'number' || descriptor.ui.widget === 'port' || descriptor.ui.widget === 'duration') {
    return (
      <InputNumber
        disabled={input.disabled}
        value={typeof input.draft === 'number' ? input.draft : Number(input.draft)}
        onChange={(value) => input.setDraft(value)}
        onBlur={() => void input.save()}
        {...(descriptor.schema.min !== undefined ? { min: descriptor.schema.min } : {})}
        {...(descriptor.schema.max !== undefined ? { max: descriptor.schema.max } : {})}
      />
    );
  }
  if (descriptor.schema.type === 'object' || descriptor.schema.type === 'array' || descriptor.ui.widget === 'json' || descriptor.ui.widget === 'tags') {
    return (
      <Input.TextArea
        disabled={input.disabled}
        rows={descriptor.schema.type === 'array' ? 3 : 6}
        value={String(input.draft)}
        onChange={(event) => input.setDraft(event.target.value)}
        onBlur={() => void input.save()}
      />
    );
  }
  return (
    <Input
      disabled={input.disabled}
      value={String(input.draft)}
      onChange={(event) => input.setDraft(event.target.value)}
      onBlur={() => void input.save()}
      {...(descriptor.schema.type === 'secret' || descriptor.ui.widget === 'secret' ? { type: 'password' } : {})}
      {...(input.control.redacted ? { placeholder: 'Configured; enter a new value to replace' } : {})}
    />
  );
}

function controlDraft(control: ControlValueResponse): unknown {
  if (control.redacted) {
    return '';
  }
  if (control.descriptor.schema.type === 'object' || control.descriptor.schema.type === 'array') {
    return JSON.stringify(control.effectiveValue ?? control.defaultValue ?? (control.descriptor.schema.type === 'array' ? [] : {}), null, 2);
  }
  return control.effectiveValue ?? control.defaultValue ?? '';
}

function parseControlValue(value: unknown, type: ControlValueResponse['descriptor']['schema']['type']): unknown {
  if (type === 'number') {
    return Number(value);
  }
  if (type === 'boolean') {
    return value === true || value === 'true';
  }
  if (type === 'object' || type === 'array') {
    if (typeof value !== 'string') {
      return value;
    }
    return value.trim() ? JSON.parse(value) : type === 'array' ? [] : {};
  }
  return value;
}
