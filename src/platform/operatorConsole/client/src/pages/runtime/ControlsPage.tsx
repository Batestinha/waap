import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, App, Card, Collapse, Form, Select, Space, Typography } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { SchemaForm } from '../../components/SchemaForm';
import type { ControlValueResponse, OperatorConsoleControlFilter } from '../../types';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { queueControlMutation } from '../../api/controlMutations';

type ControlLayout = {
  groups?: Array<{ title: string; collapsed?: boolean; ids: string[] }>;
  presets?: Array<{ id: string; label: string; description: string; values: Record<string, unknown> }>;
  presetActionId?: string;
};

export function ControlsPage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const requiresRuntime = props.page.runtimeContext === 'single-required';
  const controlsPath = requiresRuntime && !runtimeBindingId ? null
    : withQueryParams('/api/v1/operator-console/controls', { runtimeBindingId });
  const state = useOptionalPageData<{ controls: ControlValueResponse[] }>(controlsPath, props.refreshKey, props.onAuthLost);
  return <Card title={props.page.title}>
    {requiresRuntime && !runtimeBindingId
      ? <Alert type="info" showIcon message="Select a bot in the header to edit these settings." />
      : <AsyncBoundary state={state}>{(data) => <ConfiguredControls key={runtimeBindingId ?? 'console'}
          controls={data.controls.filter((control) => controlMatchesFilter(control, props.page.controlFilter))}
          layout={props.page.rendererOptions as ControlLayout | undefined}
          runtimeBindingId={runtimeBindingId} />}</AsyncBoundary>}
  </Card>;
}

function ConfiguredControls(props: { controls: ControlValueResponse[]; layout?: ControlLayout | undefined; runtimeBindingId?: string | undefined }): ReactElement {
  const { message } = App.useApp();
  const [controls, setControls] = useState(props.controls);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setControls(props.controls), [props.controls]);
  const saved = (control: ControlValueResponse) => setControls((current) => current.map((item) => item.descriptor.id === control.descriptor.id ? control : item));
  const presets = props.layout?.presets ?? [];
  const selected = presets.find((preset) => Object.entries(preset.values).every(([id, value]) =>
    controls.some((control) => control.descriptor.id === id && JSON.stringify(control.effectiveValue) === JSON.stringify(value))));
  const selectPreset = async (presetId: string) => {
    if (!props.layout?.presetActionId) return;
    setSaving(true); setError('');
    try {
      const result = await queueControlMutation(props.runtimeBindingId, () => api<{ controls: ControlValueResponse[] }>(
        `/api/v1/operator-console/actions/${encodeURIComponent(props.layout!.presetActionId!)}`, {
          method: 'POST', bodyJson: { presetId, runtimeBindingId: props.runtimeBindingId }
        }));
      setControls(result.controls);
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setSaving(false); }
  };
  const form = (rows: ControlValueResponse[]) => <Form layout="vertical" component="div"><SchemaForm controls={rows}
    {...(props.runtimeBindingId ? { runtimeBindingId: props.runtimeBindingId } : {})}
    showSectionTitles={!props.layout?.groups} onSaved={saved} onChanged={() => undefined} onMessage={(type, text) => void message[type](text)} /></Form>;
  const groups = props.layout?.groups;
  return <Space direction="vertical" size="large" className="full-width">
    {presets.length ? <Space direction="vertical" className="full-width">
      <Typography.Text strong>Preset</Typography.Text>
      <Select aria-label="Preset" value={selected?.id ?? 'custom'} disabled={saving} loading={saving}
        style={{ minWidth: 240 }} onChange={(value) => void selectPreset(value)}
        options={[...presets.map(({ id, label }) => ({ value: id, label })), { value: 'custom', label: 'Custom', disabled: true }]} />
      <Typography.Text type="secondary">{selected?.description ?? 'Your saved timing values. Choose a preset to replace all timing values.'}</Typography.Text>
      {error ? <Alert type="error" showIcon message={error} /> : null}
    </Space> : null}
    {groups ? groups.map((group) => {
      const rows = controls.filter((control) => group.ids.includes(control.descriptor.id));
      return group.collapsed
        ? <Collapse key={group.title} items={[{ key: group.title, label: group.title, children: form(rows) }]} />
        : <section key={group.title}><Typography.Title level={4}>{group.title}</Typography.Title>{form(rows)}</section>;
    }) : form(controls)}
  </Space>;
}

function controlMatchesFilter(control: ControlValueResponse, filter: OperatorConsoleControlFilter | undefined): boolean {
  return !filter || Boolean(filter.ids?.includes(control.descriptor.id) || filter.sections?.includes(control.descriptor.section) || filter.domains?.includes(control.descriptor.domain));
}
