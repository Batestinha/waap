import { useContext, useEffect, useRef, useState } from 'react';
import { Alert, Button, Collapse, Space, Typography } from 'antd';
import { isLocalizedText } from '../../../../../../packages/plugin-sdk/src/configuration';
import type { PluginTextDefinition } from '../../../../../../packages/plugin-sdk/src/controls-types';
import type { ControlValueResponse } from '../types';
import { errorMessage } from '../api/client';
import { useOperatorDraftActivity } from '../app/editActivity';
import { BuilderTokenTemplateInput, type BuilderTemplateVariable } from './GuidedBuilder';
import { ConfiguredTextContext, ConfiguredTextOwnerContext, OriginalLanguageControl, TranslationPreview, textAt, type TextPath } from './ConfiguredTextContext';
import { asRecord, stringValue } from './value';

export function ConfiguredTextControl({ control }: { control: ControlValueResponse }) {
  const context = useContext(ConfiguredTextContext);
  const storage = control.descriptor.storage;
  if (!context || storage.kind !== 'plugin-scope-config') return null;
  const path = storage.path.split('.');
  const value = textAt(context.config, path);
  if (!isLocalizedText(value)) return <Alert type="error" message="This field has no saved source text." />;
  return <SavedTextEditor id={control.descriptor.id} label={control.descriptor.label} control={control}
    path={[...path, '$text', value.defaultLocale]} values={value.$text} locale={value.defaultLocale}
    variables={control.descriptor.ui.templateVariables ?? []} />;
}

export function ConfiguredTextSlot(props: { owners: ControlValueResponse[]; sectionId?: string; controlId?: string; slotId?: string }) {
  const context = useContext(ConfiguredTextContext);
  const owner = useContext(ConfiguredTextOwnerContext);
  const controlId = props.controlId ?? (props.slotId ? owner : undefined);
  const [open, setOpen] = useState<string[]>([]);
  const [entries, setEntries] = useState<string[]>([]);
  const definitions = props.owners.flatMap(control => (control.descriptor.ui.textDefinitions ?? []).flatMap(definition => {
    const placement = definition.placement;
    return placement && placement.controlId === controlId && placement.slotId === props.slotId
      && (!props.sectionId || placement.sectionId === props.sectionId) ? [{ control, definition }] : [];
  })).sort((a, b) => a.definition.order - b.definition.order);
  const selected = definitions.find(row => row.definition.key === context?.target);
  useEffect(() => {
    if (!selected) return;
    setOpen(previous => [...new Set([...previous, selected.definition.placement!.groupId])]);
    setEntries(previous => [...new Set([...previous, selected.definition.key])]);
    const timer = window.setTimeout(() => document.getElementById(`text-${selected.definition.key}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 100);
    return () => window.clearTimeout(timer);
  }, [context?.target, selected?.definition.key]);
  if (!context || !definitions.length) return null;
  const groups = [...new Set(definitions.map(row => row.definition.placement!.groupId))];
  return <Collapse activeKey={open} onChange={keys => setOpen(Array.isArray(keys) ? keys : [keys])} items={groups.map(groupId => {
    const rows = definitions.filter(row => row.definition.placement!.groupId === groupId);
    return { key: groupId, label: `${rows[0]!.definition.placement!.groupLabel} (${rows.length})`, children: <Space direction="vertical" className="full-width">
      <Typography.Text type="secondary">Applies to all profiles in this community/group.</Typography.Text>
      <Collapse activeKey={entries} onChange={keys => setEntries(Array.isArray(keys) ? keys : [keys])} items={rows.map(({ control, definition }) => ({
        key: definition.key, label: definition.label,
        children: <div id={`text-${definition.key}`}><CatalogTextEditor control={control} definition={definition} /></div>
      }))} />
    </Space> };
  })} />;
}

function CatalogTextEditor({ control, definition }: { control: ControlValueResponse; definition: PluginTextDefinition }) {
  const context = useContext(ConfiguredTextContext)!;
  const storage = control.descriptor.storage;
  if (storage.kind !== 'plugin-scope-config') return null;
  const root = storage.path.split('.');
  const messages = asRecord(textAt(context.config, root));
  const locale = stringValue(messages.defaultLocale, 'en');
  const values = Object.fromEntries(Object.entries(asRecord(messages.catalogs)).map(([language, catalog]) => [language, stringValue(asRecord(catalog)[definition.key])]));
  return <SavedTextEditor id={definition.key} label={definition.label} control={control} path={[...root, 'catalogs', locale, definition.key]}
    values={values} locale={locale} variables={definition.variables.map(token => ({ token, label: token, sampleValue: `[${token}]` }))} />;
}

function SavedTextEditor(props: { id: string; label: string; control: ControlValueResponse; path: TextPath; values: Record<string, string>; locale: string; variables: BuilderTemplateVariable[] }) {
  const context = useContext(ConfiguredTextContext)!;
  const key = `${props.id}:${props.locale}`;
  const retained = context.drafts.get(key);
  const [draft, setDraft] = useState(retained?.value ?? props.values[props.locale] ?? '');
  const baseline = useRef(retained?.baseline ?? props.values[props.locale]);
  const [error, setError] = useState(retained?.error ?? '');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const dirty = draft !== (baseline.current ?? '');
  useOperatorDraftActivity({ dirty, saving });
  useEffect(() => {
    if (dirty || saving || error) return;
    baseline.current = props.values[props.locale];
    setDraft(props.values[props.locale] ?? '');
  }, [props.values[props.locale]]);
  const save = async (retry = false) => {
    if (!dirty || pending.current || error && !retry) return;
    pending.current = true; setSaving(true);
    const storage = props.control.descriptor.storage;
    if (storage.kind !== 'plugin-scope-config') return;
    const rootLength = storage.path.split('.').length;
    const fieldGuards = props.path.flatMap((part, index) => {
      if (typeof part !== 'number') return [];
      const row = asRecord(textAt(context.config, props.path.slice(0, index + 1)));
      const identity = typeof row.id === 'string' ? 'id' : typeof row.key === 'string' ? 'key' : '';
      return identity ? [{ path: [...props.path.slice(rootLength, index + 1), identity], expectedValue: row[identity] as string }] : [];
    });
    try {
      await context.save(context.config, '', { reloadControls: false, fieldEdit: {
        controlId: props.control.descriptor.id, fieldPath: props.path.slice(rootLength), fieldGuards,
        expectedValue: baseline.current ?? null, value: draft, translateFromSource: true
      } });
      baseline.current = draft; setError('');
      if (context.drafts.get(key)?.value === draft) context.drafts.delete(key);
      else { const newer = context.drafts.get(key); if (newer) newer.baseline = draft; }
    } catch (reason) {
      const message = errorMessage(reason); setError(message);
      context.drafts.set(key, { value: context.drafts.get(key)?.value ?? draft, baseline: baseline.current, error: message });
    } finally { pending.current = false; setSaving(false); }
  };
  useEffect(() => { if (!dirty || error) return; const timer = window.setTimeout(() => void save(), 700); return () => window.clearTimeout(timer); }, [draft, dirty, error, saving]);
  const ui = props.control.descriptor.ui;
  return <Space direction="vertical" className="full-width" size="middle">
    <BuilderTokenTemplateInput label={props.label} value={draft} variables={props.variables} conditionVariables={ui.templateConditionVariables ?? props.variables}
      templateDialect={ui.templateDialect === 'conditional-values-v2' ? ui.templateDialect : 'token-substitution-v1'}
      templateActivation={ui.templateActivation} mentions={ui.templateMentions} mentionSupport={Boolean(ui.templateMentions)} multiline
      surface={ui.textSurface} integrationSets={ui.templateIntegrationSets}
      onCommit={() => void save()} onChange={value => { context.drafts.set(key, { value, baseline: baseline.current, error }); setDraft(value); }} />
    {error ? <Alert type="error" message="Draft kept; text has not been saved" description={error}
      action={<Button onClick={() => void save(true)}>Retry</Button>} />
      : <Typography.Text role="status" type="secondary">{saving ? 'Saving and translating…' : dirty ? 'Unsaved changes' : 'Saved'}</Typography.Text>}
    {props.path.at(-2) === '$text' ? <OriginalLanguageControl path={props.path.slice(0, -2)} disabled={dirty || saving} /> : null}
    <TranslationPreview values={props.values} source={props.locale} communityLocale={context.communityLocale} />
  </Space>;
}
