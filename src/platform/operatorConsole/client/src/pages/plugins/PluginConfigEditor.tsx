import type { PluginIntegrationSection } from '../../../../../pluginRuntime/manager/pluginIntegrationSettings';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { App, Button, Select, Space, Tabs, Typography } from 'antd';
import { Play, Search, ShieldAlert } from 'lucide-react';
import { sentenceCase, useIsPhone } from '../../components/modern';
import { pluginSettingsSections } from '../../../../pluginSettingsLayout';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { hasConfigPath, mergeConfigPaths, mergeTranslatedTextField, valueAtConfigPath } from '../../app/pluginConfigAutosave';
import { queueControlMutation } from '../../api/controlMutations';
import { OperatorControlBuilderHost } from '../../builders/OperatorControlBuilderHost';
import type { OperatorControlBuilderSaveOptions } from '../../builders/operatorControlBuilderRegistry';
import { SchemaForm } from '../../components/SchemaForm';
import { ConfiguredTextContext, configuredTextFields, textAt, type TextDraft } from '../../components/ConfiguredTextContext';
import { ConfiguredTextControl, ConfiguredTextSlot } from '../../components/ConfiguredTextEditors';
import { api, errorMessage } from '../../api/client';
import { asRecord, stringValue, type JsonRecord } from '../../components/value';
import type { ControlValueResponse, OperatorConsoleActionDescriptor } from '../../types';

export function PluginConfigEditor(props: { pluginId: string; scopeId: string; actions: OperatorConsoleActionDescriptor[]; runAction: ReturnType<typeof useOperatorActionRunner>['runAction']; runtimeBindingId: string; refreshKey: number; onAuthLost: () => void; onChanged: () => void; controls: ControlValueResponse[]; reloadControls: () => void; sections?: Array<{ id: string; title: string; controlIds: string[] }>; communityLocale: string; integrations?: PluginIntegrationSection[] }): ReactElement {
  const { message } = App.useApp();
  const [settingsParams, setSettingsParams] = useSearchParams();
  const pluginControls = useMemo(() => pluginScopeControls(props.controls, props.pluginId), [props.controls, props.pluginId]);
  const integrations = props.integrations ?? [];
  const integrationControls = new Set(integrations.flatMap(section => section.controlIds));
  const sections = [
    ...pluginSettingsSections(pluginControls.filter(row => !integrationControls.has(row.descriptor.id)).map(row => row.descriptor), props.sections),
    ...integrations
  ];
  const [search, setSearch] = useState('');
  const phone = useIsPhone();
  const textDrafts = useRef(new Map<string, TextDraft>());
  const relatedActions = relatedControlActions(pluginControls, props.actions);
  const serverConfig = useMemo(() => pluginConfigFromControls(pluginControls), [pluginControls]);
  const [config, setConfig] = useState<JsonRecord>(() => serverConfig);
  const configRef = useRef(config);
  const lastServerConfigRef = useRef(serverConfig);
  const builderContext = { runtimeBindingId: props.runtimeBindingId, scopeId: props.scopeId, pluginId: props.pluginId, communityLocale: props.communityLocale };

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  useEffect(() => {
    const localHasOptimisticChanges = !sameConfigValue(configRef.current, lastServerConfigRef.current);
    lastServerConfigRef.current = serverConfig;
    if (!localHasOptimisticChanges || sameConfigValue(configRef.current, serverConfig)) {
      configRef.current = serverConfig;
      setConfig(serverConfig);
    }
  }, [serverConfig]);

  if (!pluginControls.length && !integrations.length) {
    return <Typography.Text type="secondary">This plugin has no settings here.</Typography.Text>;
  }
  const builderChanged = () => {
    props.reloadControls();
    props.onChanged();
  };
  const saveBuilderConfig = (
    nextConfig: JsonRecord,
    successMessage?: string | undefined,
    options: OperatorControlBuilderSaveOptions = {}
  ) => {
    // Capture what the editor saw before it joins the shared mutation queue.
    // A queued edit must not silently adopt a newer baseline and overwrite it.
    const submittedBaseline = configRef.current;
    return queueControlMutation(props.runtimeBindingId, async () => {
    if (options.fieldEdit) {
      const edit = options.fieldEdit;
      const response = await api<ControlValueResponse>(`/api/v1/operator-console/controls/${encodeURIComponent(edit.controlId)}`, {
        method: 'PATCH', bodyJson: { ...edit, runtimeBindingId: props.runtimeBindingId, scopeId: props.scopeId }
      });
      let next = structuredClone(configRef.current);
      const control = pluginControls.find(row => row.descriptor.id === edit.controlId)!;
      const root = pluginConfigPath(control)!.split('.');
      const path = [...root, ...edit.fieldPath];
      let parent = next as Record<string | number, unknown>;
      for (const part of path.slice(0, -1)) parent = parent[part] as Record<string | number, unknown>;
      parent[path.at(-1)!] = edit.value;
      if (edit.translateFromSource) next = mergeTranslatedTextField(next, root.join('.'), edit.fieldPath, response.effectiveValue);
      configRef.current = next;
      setConfig(next);
      return;
    }
    const currentConfig = submittedBaseline;
    const requestedPaths = options.changedConfigPaths
      ? new Set(options.changedConfigPaths.map((path) => path.trim()).filter(Boolean))
      : undefined;
    const eligibleControls = pluginControls.filter((control) => {
      const path = pluginConfigPath(control);
      return Boolean(
        path &&
        (!requestedPaths || requestedPaths.has(path)) &&
        control.descriptor.configurable &&
        hasConfigPath(nextConfig, path)
      );
    });
    if (requestedPaths && eligibleControls.length !== requestedPaths.size) {
      throw new Error('The builder requested an unknown or non-configurable config path.');
    }
    const changedControls = eligibleControls.filter((control) => {
      const path = pluginConfigPath(control)!;
      return !sameConfigValue(valueAtConfigPath(currentConfig, path), valueAtConfigPath(nextConfig, path));
    });
    if (!changedControls.length) {
      return;
    }
    try {
      const savedControls: ControlValueResponse[] = [];
      // Each control shares one configuration row and revision. Save in order.
      for (const control of changedControls) savedControls.push(await api<ControlValueResponse>(`/api/v1/operator-console/controls/${encodeURIComponent(control.descriptor.id)}`, {
        method: 'PATCH',
        bodyJson: {
          value: valueAtConfigPath(nextConfig, pluginConfigPath(control) ?? ''),
          expectedValue: valueAtConfigPath(currentConfig, pluginConfigPath(control) ?? ''),
          runtimeBindingId: props.runtimeBindingId,
          scopeId: props.scopeId
        }
      }));
      const normalized = configWithControlPaths(nextConfig, pluginConfigFromControls(savedControls), changedControls);
      const updatedConfig = configWithControlPaths(configRef.current, normalized, changedControls);
      configRef.current = updatedConfig;
      setConfig(updatedConfig);
      if (successMessage !== '') {
        message.success(successMessage ?? 'Plugin configuration saved.');
      }
      if (options.reloadControls === true) {
        props.reloadControls();
        props.onChanged();
      }
    } catch (error) {
      message.error(errorMessage(error));
      throw error;
    }
    });
  };
  const applySavedControl = (control: ControlValueResponse) => {
    const next = configWithControlPaths(configRef.current, pluginConfigFromControls([control]), [control]);
    configRef.current = next; setConfig(next);
  };
  const renderControl = (control: ControlValueResponse, showBuilder = true) => {
    const id = control.descriptor.id;
    const isBuilder = control.descriptor.ui.widget === 'builder';
    return <div key={id} id={`control-${id}`}>
      {control.descriptor.ui.widget === 'localized-text' ? <ConfiguredTextControl control={control} /> : <>
        {!isBuilder ? <SchemaForm controls={[control]} showSectionTitles={false} sectionOrder="control"
          runtimeBindingId={props.runtimeBindingId} scopeId={props.scopeId} onChanged={() => {}} onSaved={applySavedControl}
          onMessage={(type, content) => void message[type](content)} /> : null}
        {showBuilder && control.descriptor.ui.builderId ? <OperatorControlBuilderHost context={builderContext} config={config} controls={props.controls}
          builderControls={[control]} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
          onChanged={builderChanged} onConfigSaved={saveBuilderConfig} /> : null}
      </>}
      <ConfiguredTextSlot controlId={id} />
    </div>;
  };
  const sectionFor = (id: string) => sections.find(section => section.controlIds.includes(id));
  const results = props.controls.filter(control => (pluginControls.includes(control) || integrationControls.has(control.descriptor.id)) && !control.redacted && !control.descriptor.sensitivity.sensitive).flatMap(control => {
    const descriptor = control.descriptor;
    const section = sectionFor(descriptor.id);
    const fields = section && !descriptor.ui.textDefinitions?.some(definition => definition.placement)
      ? [{ value: descriptor.id, label: `${section.title} · ${descriptor.label}`, section: section.id, text: '',
        search: `${descriptor.label} ${descriptor.id} ${JSON.stringify(control.effectiveValue)}` }] : [];
    const authored = pluginControls.includes(control) && section && descriptor.storage.kind === 'plugin-scope-config'
      ? configuredTextFields(textAt(config, descriptor.storage.path.split('.')), descriptor.storage.path.split('.'), descriptor.label)
        .map(field => ({ value: `field:${JSON.stringify(field.path)}`, text: `field:${JSON.stringify(field.path)}`,
          label: field.label, section: section.id, search: `${field.label} ${field.text}` })) : [];
    return [...authored, ...fields, ...(descriptor.ui.textDefinitions ?? []).flatMap(definition => {
      const placement = definition.placement;
      if (!placement) return [];
      const catalogs = asRecord(asRecord(config.messages).catalogs);
      return [{ value: definition.key, label: `${placement.groupLabel} · ${definition.label}`, section: placement.sectionId, text: definition.key,
        search: `${definition.label} ${definition.key} ${Object.values(catalogs).map(catalog => asRecord(catalog)[definition.key] ?? '').join(' ')}` }];
    })];
  });
  const active = sections.find(section => section.id === settingsParams.get('section') || section.title === settingsParams.get('section'))?.id ?? sections[0]?.id ?? '';
  const seenBuilders = new Set<string>();
  const tabItems = sections.filter(section => section.controlIds.some(id => props.controls.some(control => control.descriptor.id === id)) || pluginControls.some(control => control.descriptor.ui.textDefinitions?.some(definition => definition.placement?.sectionId === section.id))).map(section => {
    const integration = integrations.find(item => item.id === section.id);
    const statusLabel = { missing: 'Peer unavailable', incompatible: 'Peer version is incompatible',
      disabled: 'Peer disabled in this setting', compatible: 'Peer available' };
    return { key: section.id, label: integration ? section.title : sentenceCase(section.title), children: <Space direction="vertical" className="full-width" size="large">
      {props.pluginId === 'official.community-admin' && section.title.toLowerCase() === 'people and roles' ?
        <Link to={`/bot/access?${new URLSearchParams({ runtimeBindingId: props.runtimeBindingId, scopeId: props.scopeId })}`}>Manage people and roles in Access</Link> : null}
      {integration?.features.map(feature => <Typography.Text key={feature.id} type="secondary">
        {feature.required ? 'Required dependency' : 'Optional feature'} · {statusLabel[feature.status]}
      </Typography.Text>)}
      {section.controlIds.flatMap(id => {
        const control = props.controls.find(row => row.descriptor.id === id);
        if (!control) return [];
        if (!pluginControls.includes(control)) {
          return [<div key={id} id={`control-${id}`}>
            <SchemaForm controls={[control]} showSectionTitles={false} sectionOrder="control"
              runtimeBindingId={props.runtimeBindingId} scopeId={props.scopeId} onChanged={() => {}}
              onMessage={(type, content) => void message[type](content)} />
          </div>];
        }
        // A config-path builder edits the whole config once, so its repeats are dropped. A declared panel (it has its own
        // endpoints, e.g. every generic.console-view.v1 panel) is a distinct view: keep each one (onboarding 0.6.6, 12-01).
        const builder = control.descriptor.ui.builderId;
        const builderKey = builder && control.descriptor.ui.widget === 'builder' && control.descriptor.ui.builderEndpoints ? `${builder}#${control.descriptor.id}` : builder;
        const showBuilder = !builderKey || !seenBuilders.has(builderKey);
        if (!showBuilder && control.descriptor.ui.widget === 'builder') return [];
        if (builderKey) seenBuilders.add(builderKey);
        return [renderControl(control, showBuilder)];
      })}
      <ConfiguredTextSlot sectionId={section.id} />
    </Space> };
  });
  return <ConfiguredTextContext.Provider value={{ config, controls: props.controls, communityLocale: props.communityLocale,
    target: settingsParams.get('text') ?? '', drafts: textDrafts.current, save: saveBuilderConfig }}>
    <Space direction="vertical" size="middle" className="full-width plugin-config-editor">
      <Select showSearch aria-label="Search plugin settings" placeholder="Find a setting or message…" className="full-width plugin-config-search" suffixIcon={<Search size={15} />}
        searchValue={search} onSearch={setSearch} value={undefined} filterOption={false}
        options={search.trim() ? results.filter(row => row.search.toLowerCase().includes(search.toLowerCase())).slice(0, 50) : []}
        onSelect={value => {
          const row = results.find(result => result.value === value); if (!row) return;
          const next = new URLSearchParams(settingsParams); next.set('section', row.section);
          if (row.text) next.set('text', row.text); else next.delete('text');
          setSettingsParams(next, { replace: true }); setSearch('');
          window.setTimeout(() => document.getElementById(`${row.text ? 'text' : 'control'}-${row.value}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 150);
        }} />
      <PluginRelatedActions actions={relatedActions} scopeId={props.scopeId} runAction={props.runAction} />
      {tabItems.length > 1 ? <Tabs className="plugin-config-tabs" tabPosition={phone ? 'top' : 'left'} items={tabItems} activeKey={active} onChange={key => {
        const next = new URLSearchParams(settingsParams); next.set('section', key); next.delete('text'); setSettingsParams(next, { replace: true });
      }} /> : <div className="plugin-config-single">{tabItems[0]?.children ?? null}</div>}
    </Space>
  </ConfiguredTextContext.Provider>;
}

function PluginRelatedActions(props: {
  actions: OperatorConsoleActionDescriptor[];
  scopeId: string;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}): ReactElement | null {
  if (!props.actions.length) {
    return null;
  }
  return (
    <Space wrap>
      {props.actions.map((action) => (
        <Button
          key={action.id}
          danger={Boolean(action.dangerous)}
          icon={action.dangerous ? <ShieldAlert size={15} /> : <Play size={15} />}
          onClick={() => void props.runAction({
            actionId: action.id,
            body: { ...(action.defaultInput ?? {}), scopeId: props.scopeId },
            confirm: action.dangerous === true || action.confirmation?.required === true,
            confirmTitle: action.title,
            confirmContent: action.confirmation?.phrase ? `Confirm ${action.confirmation.phrase}.` : action.description,
            successMessage: `${action.title} completed.`
          })}
        >
          {action.title}
        </Button>
      ))}
    </Space>
  );
}

function relatedControlActions(controls: ControlValueResponse[], actions: OperatorConsoleActionDescriptor[]): OperatorConsoleActionDescriptor[] {
  const relatedActionIds = [...new Set(controls.flatMap((control) => control.descriptor.relatedActionIds))];
  return relatedActionIds
    .map((actionId) => actions.find((action) => action.id === actionId))
    .filter((action): action is OperatorConsoleActionDescriptor => Boolean(action && action.status === 'implemented'));
}

function pluginScopeControls(controls: ControlValueResponse[], pluginId: string): ControlValueResponse[] {
  return controls.filter((control) => {
    const storage = asRecord(control.descriptor.storage);
    const matchesPlugin = stringValue(storage.pluginId ?? storage.namespace) === pluginId || control.descriptor.id.includes(pluginId);
    return matchesPlugin;
  });
}

function pluginConfigFromControls(controls: ControlValueResponse[]): JsonRecord {
  const config: JsonRecord = {};
  for (const control of controls) {
    const path = pluginConfigPath(control);
    if (path) {
      setConfigPath(config, path, control.effectiveValue);
    }
  }
  return config;
}

function pluginConfigPath(control: ControlValueResponse): string | undefined {
  const storage = asRecord(control.descriptor.storage);
  return stringValue(storage.kind) === 'plugin-scope-config' ? stringValue(storage.path) : undefined;
}

function setConfigPath(config: JsonRecord, path: string, value: unknown): void {
  const segments = path.split('.').filter(Boolean);
  let current = config;
  for (const segment of segments.slice(0, -1)) {
    const next = asRecord(current[segment]);
    current[segment] = next;
    current = next;
  }
  const key = segments.at(-1);
  if (key) {
    current[key] = value;
  }
}

function configWithControlPaths(currentConfig: JsonRecord, nextConfig: JsonRecord, controls: ControlValueResponse[]): JsonRecord {
  return mergeConfigPaths(
    currentConfig,
    nextConfig,
    controls.flatMap((control) => pluginConfigPath(control) ?? [])
  );
}

function sameConfigValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
