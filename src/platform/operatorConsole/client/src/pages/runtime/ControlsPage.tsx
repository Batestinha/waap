import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, App, Form, SkinLabel } from '@m3/ui';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { Section } from '../../components/modern';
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
      ? <Alert type="info" showIcon message="Choose a bot at the top of the page to edit these settings." />
      : <AsyncBoundary state={state}>{(data) => <ConfiguredControls key={runtimeBindingId ?? 'console'}
          controls={data.controls.filter((control) => controlMatchesFilter(control, props.page.controlFilter))}
          layout={props.page.rendererOptions as ControlLayout | undefined}
          runtimeBindingId={runtimeBindingId} />}</AsyncBoundary>}
  </div>;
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
  const preferenceRows = props.layout?.preferenceRows !== false;
  const form = (rows: ControlValueResponse[]) => {
    const fields = <SchemaForm controls={rows}
      {...(props.runtimeBindingId ? { runtimeBindingId: props.runtimeBindingId } : {})}
      preferenceRows={preferenceRows}
      showSectionTitles={!props.layout?.groups}
      onSaved={saved} onChanged={() => undefined} onMessage={(type, text) => void message[type](text)} />;
    return preferenceRows ? <div className="operator-preferences">{fields}</div>
      : <Form layout="vertical" component="div" className="settings-form">{fields}</Form>;
  };
  const groups = props.layout?.groups;
  const content = <>
    {presets.length ? <Section className="operator-preference-section" title="Speed" flush={preferenceRows} description={selected ? selected.description : 'You have changed individual values below. Pick a preset to replace them all.'}>
      <div className="preset-cards" role="radiogroup" aria-label="Preset">
        {presets.map((preset) => {
          const active = preset.id === selected?.id;
          return <button key={preset.id} type="button" role="radio" aria-checked={active} disabled={saving}
            className={`preset-card ${active ? 'selected' : ''}`} onClick={() => { if (!active) void selectPreset(preset.id); }}>
            <span className="preset-card-title">{active ? <Check size={15} /> : null}<SkinLabel>{preset.label}</SkinLabel></span>
            <span className="preset-card-description">{preset.description}</span>
          </button>;
        })}
        {!selected ? <div className="preset-card selected custom" aria-checked role="radio"><span className="preset-card-title"><Check size={15} />Custom</span><span className="preset-card-description">Your own values.</span></div> : null}
      </div>
      {error ? <Alert type="error" showIcon message={error} /> : null}
    </Section> : null}
    {groups ? groups.map((group) => {
      const rows = controls.filter((control) => group.ids.includes(control.descriptor.id));
      return group.collapsed
        ? <CollapsibleSection key={group.title} title={group.title} description={group.description} preferences={preferenceRows}>{form(rows)}</CollapsibleSection>
        : <Section key={group.title} className={preferenceRows ? "operator-preference-section" : undefined} title={group.title} description={group.description} flush={preferenceRows}>{form(rows)}</Section>;
    }) : <Section flush={preferenceRows}>{form(controls)}</Section>}
  </>;
  return preferenceRows ? <PreferenceSession>{content}</PreferenceSession> : content;
}

function CollapsibleSection(props: { title: string; description?: string | undefined; children: ReactElement; preferences: boolean }): ReactElement {
  const [open, setOpen] = useState(false);
  return <Section className={props.preferences ? "collapsible-section operator-preference-section" : "collapsible-section"} title={<button type="button" className="section-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
    {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}{props.title}
  </button>} description={open ? undefined : props.description}>
    <div hidden={!open}>{props.children}</div>
  </Section>;
}

function controlMatchesFilter(control: ControlValueResponse, filter: OperatorConsoleControlFilter | undefined): boolean {
  return !filter || Boolean(filter.ids?.includes(control.descriptor.id) || filter.sections?.includes(control.descriptor.section) || filter.domains?.includes(control.descriptor.domain));
}
