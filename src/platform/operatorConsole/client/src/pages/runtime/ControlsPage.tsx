import { headerLabel } from '../../components/headerLabel';
import { useFeedback } from "#ui";
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, Button, Form, DialogPanel } from '#ui';
import { Gauge } from "../../components/ActionSymbols";
import { Check } from "#ui/icons";
import { PageChrome } from '../../components/PageSearch';
import { ExpanderRow, Section } from '../../components/modern';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { SchemaForm } from '../../components/SchemaForm';
import { PreferenceSession } from '../../components/PreferenceSession';
import type { ControlValueResponse, OperatorConsoleControlFilter } from '../../types';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { queueControlMutation } from '../../api/controlMutations';

type ControlLayout = {
  groups?: Array<{ title: string; collapsed?: boolean; description?: string; ids: string[] }>;
  presets?: Array<{ id: string; label: string; description: string; values: Record<string, unknown> }>;
  presetActionId?: string;
  preferenceRows?: boolean;
};

export function ControlsPage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.page.runtimeContext === 'hidden' ? undefined : props.runtimeContext.selectedRuntimeBindingId || undefined;
  const requiresRuntime = props.page.runtimeContext === 'single-required';
  const controlsPath = requiresRuntime && !runtimeBindingId ? null
    : withQueryParams('/api/v1/operator-console/controls', { runtimeBindingId });
  const state = useOptionalPageData<{ controls: ControlValueResponse[] }>(controlsPath, props.refreshKey, props.onAuthLost);
  return <div className="m-page m-page-narrow controls-page">
    {requiresRuntime && !runtimeBindingId
      ? <Alert tone="info" withIcon title="Choose a bot at the top of the page to edit these settings." />
      : <AsyncBoundary state={state}>{(data) => <ConfiguredControls key={runtimeBindingId ?? 'console'}
          controls={data.controls.filter((control) => controlMatchesFilter(control, props.page.controlFilter))}
          layout={props.page.rendererOptions as ControlLayout | undefined}
          runtimeBindingId={runtimeBindingId} />}</AsyncBoundary>}
  </div>;
}

function isMessageGroup(group: { ids: string[] }): boolean {
  return group.ids.some(id => /^runtime\.transport\.(trafficLimits\.)?privateMessageSafety\./.test(id));
}

function ConfiguredControls(props: { controls: ControlValueResponse[]; layout?: ControlLayout | undefined; runtimeBindingId?: string | undefined }): ReactElement {
  const { toast } = useFeedback();
  const [controls, setControls] = useState(props.controls);
  const [saving, setSaving] = useState(false);
  const [presetOpen, setPresetOpen] = useState(false);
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
      setPresetOpen(false);
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setSaving(false); }
  };
  const preferenceRows = props.layout?.preferenceRows !== false;
  const form = (rows: ControlValueResponse[]) => {
    const fields = <SchemaForm controls={rows}
      {...(props.runtimeBindingId ? { runtimeBindingId: props.runtimeBindingId } : {})}
      preferenceRows={preferenceRows}
      showSectionTitles={!props.layout?.groups}
      onSaved={saved} onChanged={() => undefined} onMessage={(type, text) => void toast[type](text)} />;
    return preferenceRows ? <div className="operator-preferences">{fields}</div>
      : <Form layout="vertical" asGroup className="settings-form">{fields}</Form>;
  };
  const groups = props.layout?.groups;
  // Group by policy, including its advanced controls and limits, without
  // moving or remounting editors when the available width changes.
  const columns = groups && groups.some(isMessageGroup) ? [
    groups.filter(group => !isMessageGroup(group)),
    groups.filter(isMessageGroup),
  ].filter(column => column.length) : undefined;
  const renderGroup = (group: NonNullable<ControlLayout['groups']>[number]) => {
    const rows = controls.filter(control => group.ids.includes(control.descriptor.id));
    const title = presets.length ? headerLabel(group.title) : group.title;
    return group.collapsed
      ? <CollapsibleSection key={group.title} title={title} description={group.description} preferences={preferenceRows}>{form(rows)}</CollapsibleSection>
      : <Section key={group.title} className={preferenceRows ? "operator-preference-section" : undefined} title={title}
          description={group.description} flush={preferenceRows}>{form(rows)}</Section>;
  };
  const content = <>
    {presets.length > 0 && <PageChrome actions={<Button variant="text" icon={<Gauge size={17} />}
      aria-label={`Speed preset: ${selected?.label ?? 'Custom'}`} title="Speed Preset" onClick={() => setPresetOpen(true)} />} />}
    {presetOpen && <DialogPanel title="Speed preset" open onDismiss={() => setPresetOpen(false)}>
      <p>{selected?.description ?? 'Choose a preset to replace your custom pacing values.'}</p>
      <div className="pacing-preset-list" role="group" aria-label="Speed presets">
        {presets.map(preset => {
          const active = preset.id === selected?.id;
          return <button key={preset.id} type="button" aria-pressed={active} disabled={saving}
            onClick={() => { if (!active) void selectPreset(preset.id); }}>
            <span><strong><>{preset.label}</></strong><span>{preset.description}</span></span>
            {active ? <Check size={17} aria-hidden /> : null}
          </button>;
        })}
      </div>
      {error && <Alert tone="error" withIcon title={error} />}
    </DialogPanel>}
    {columns ? <div className="operator-groups">
      {columns.map(column => <div key={column[0]?.title} className="operator-group-column">{column.map(renderGroup)}</div>)}
    </div> : groups ? <div className="operator-groups">{groups.map(renderGroup)}</div>
      : <Section flush={preferenceRows}>{form(controls)}</Section>}
  </>;
  return preferenceRows ? <PreferenceSession pacing={presets.length > 0}>{content}</PreferenceSession> : content;
}

function CollapsibleSection(props: { title: string; description?: string | undefined; children: ReactElement; preferences: boolean }): ReactElement {
  return <Section boxed className={props.preferences ? "collapsible-section operator-preference-section" : "collapsible-section"}>
    <ExpanderRow title={<span>{props.title}<span className="m-row-subtitle">{props.description}</span></span>}>
      {props.children}
    </ExpanderRow>
  </Section>;
}

function controlMatchesFilter(control: ControlValueResponse, filter: OperatorConsoleControlFilter | undefined): boolean {
  return !filter || Boolean(filter.ids?.includes(control.descriptor.id) || filter.sections?.includes(control.descriptor.section) || filter.domains?.includes(control.descriptor.domain));
}
