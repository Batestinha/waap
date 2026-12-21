import { WorkspaceTabs } from '../../components/WorkspaceTabs';
import { useFeedback, Button, ComboBox, Space, BodyText, Heading } from "#ui";
import { createPortal } from 'react-dom';
import { useHeaderSlot } from '../../layout/HeaderSlots';
import type { PluginIntegrationSection, PluginTextVariableSetOffer } from '../../../../../pluginRuntime/manager/pluginIntegrationSettings';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useSearchParams } from 'react-router-dom';

import { Play, ShieldAlert } from "../../components/ActionSymbols";
import { Search } from "#ui/icons";
import { sentenceCase, useIsPhone } from '../../components/modern';
import { pluginSettingsPages, pluginSettingsSections } from '../../../../pluginSettingsLayout';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { hasConfigPath, mergeConfigPaths, mergeTranslatedTextField, valueAtConfigPath } from '../../app/pluginConfigAutosave';
import { queueControlMutation } from '../../api/controlMutations';
import { OperatorControlBuilderHost } from '../../builders/OperatorControlBuilderHost';
import { declaredBuilderIds, showBuilderPanel } from './builderPanels';
import type { OperatorControlBuilderSaveOptions } from '../../builders/operatorControlBuilderRegistry';
import { SchemaForm } from '../../components/SchemaForm';
import { ConfiguredTextContext, configuredTextFields, textAt, type TextDraft } from '../../components/ConfiguredTextContext';
import { ConfiguredTextControl, ConfiguredTextSlot } from '../../components/ConfiguredTextEditors';
import { api, errorMessage } from '../../api/client';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import type { ControlValueResponse, OperatorConsoleActionDescriptor } from '../../types';

export function PluginConfigEditor(props: { workspacePanel?: (control: ControlValueResponse) => ReactElement | undefined; desktopChrome?: boolean; profileReplies?: boolean; inlineIds?: string[]; visibleWhen?: Array<{ path: string; enabledBy: string }> | undefined; memberIdentity?: string | undefined; pluginId: string; pluginName: string; profileId: string; actions: OperatorConsoleActionDescriptor[]; runAction: ReturnType<typeof useOperatorActionRunner>['runAction']; runtimeBindingId: string; refreshKey: number; onAuthLost: () => void; onChanged: () => void; controls: ControlValueResponse[]; reloadControls: () => void; sections?: Array<{ id: string; title: string; controlIds: string[]; page?: string | undefined }>; communityLocale: string; integrations?: PluginIntegrationSection[]; textVariableSets?: PluginTextVariableSetOffer[] }): ReactElement {
  const { toast } = useFeedback();
  const searchSlot = useHeaderSlot('search');
  const searchAction = useHeaderSlot('searchAction');
  const [settingsParams, setSettingsParams] = useSearchParams();
  const pluginControls = useMemo(() => pluginScopeControls(props.controls, props.pluginId), [props.controls, props.pluginId]);
  const integrations = props.integrations ?? [];
  const integrationControls = new Set(integrations.flatMap(section => section.controlIds));
  // Messages with a Messages page are edited there; only those without one appear beside their feature.
  const ownPage = new Set(pluginSettingsSections(pluginControls.map(row => row.descriptor), props.sections).flatMap(section => section.controlIds));
  const inlineTexts = pluginControls.filter(row => !ownPage.has(row.descriptor.id));
  const hasInlineText = (sectionId: string) => inlineTexts.some(row => row.descriptor.ui.textDefinitions?.some(definition => definition.placement?.sectionId === sectionId));
  // The host decides the order of every plugin's settings; a package only says what belongs together.
  const pages = pluginSettingsPages({ pluginId: props.pluginId, pluginName: props.pluginName, integrations,
    controls: pluginControls.map(row => row.descriptor),
    sections: pluginSettingsSections(pluginControls.filter(row => !integrationControls.has(row.descriptor.id)).map(row => row.descriptor), props.sections)
      // The package's sections list every control; a setting an integration owns is shown on the Integrations page only.
      .map(section => ({ ...section, controlIds: section.controlIds.filter(id => !integrationControls.has(id)) })).filter(section => section.controlIds.length || hasInlineText(section.id)) });
  const sections = pages.flatMap(page => page.sections);
  const [search, setSearch] = useState('');
  const phone = useIsPhone();
  const [searchOpen, setSearchOpen] = useState(false);
  const searchField = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (phone && searchOpen) searchField.current?.querySelector('input')?.focus();
  }, [phone, searchOpen]);
  const textDrafts = useRef(new Map<string, TextDraft>());
  const relatedActions = relatedControlActions(pluginControls, props.actions);
  const serverConfig = useMemo(() => pluginConfigFromControls(pluginControls), [pluginControls]);
  const [config, setConfig] = useState<JsonRecord>(() => serverConfig);
  const configRef = useRef(config);
  const lastServerConfigRef = useRef(serverConfig);
  const builderContext = { memberIdentity: props.memberIdentity, runtimeBindingId: props.runtimeBindingId, profileId: props.profileId, pluginId: props.pluginId, communityLocale: props.communityLocale };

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
    return <BodyText type="secondary">This plugin has no settings here.</BodyText>;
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
        method: 'PATCH', bodyJson: { ...edit, runtimeBindingId: props.runtimeBindingId, profileId: props.profileId }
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
          profileId: props.profileId
        }
      }));
      const normalized = configWithControlPaths(nextConfig, pluginConfigFromControls(savedControls), changedControls);
      const updatedConfig = configWithControlPaths(configRef.current, normalized, changedControls);
      configRef.current = updatedConfig;
      setConfig(updatedConfig);
      if (successMessage !== '') {
        toast.success(successMessage ?? 'Plugin configuration saved.');
      }
      if (options.reloadControls === true) {
        props.reloadControls();
        props.onChanged();
      }
    } catch (error) {
      if (!options.inlineSaveErrors) toast.error(errorMessage(error));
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
    const workspacePanel = props.workspacePanel?.(control);
    if (workspacePanel) return <div key={id} id={`control-${id}`} tabIndex={-1}>{workspacePanel}</div>;
    const isBuilder = control.descriptor.ui.widget === 'builder';
    return <div key={id} id={`control-${id}`} tabIndex={-1}>
      {control.descriptor.ui.widget === 'localized-text' ? <ConfiguredTextControl control={control} /> : <>
        {!isBuilder ? <SchemaForm preferenceRows controls={[control]} showSectionTitles={false} sectionOrder="control"
          runtimeBindingId={props.runtimeBindingId} profileId={props.profileId} onChanged={() => {}} onSaved={applySavedControl}
          onMessage={(type, content) => void toast[type](content)} /> : null}
        {showBuilder && control.descriptor.ui.builderId ? <OperatorControlBuilderHost context={builderContext} config={config} controls={props.controls}
          builderControls={[control]} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
          onChanged={builderChanged} onControlReadback={applySavedControl} onConfigSaved={saveBuilderConfig} /> : null}
      </>}
      <ConfiguredTextSlot controlId={id} owners={inlineTexts} />
    </div>;
  };
  // Keep the entire configuration as the autosave baseline. Render only the selected controls.
  if (props.inlineIds) {
    const visible = props.inlineIds.flatMap(id => pluginControls.filter(control => control.descriptor.id === id
      && !control.descriptor.sensitivity.sensitive && !control.redacted
      && !props.visibleWhen?.some(rule => rule.path === pluginConfigPath(control) && valueAtConfigPath(config, rule.enabledBy) !== true)));
    // A boolean with a full-page builder still uses its ordinary switch inside chat settings.
    const compact = (row: ControlValueResponse): ControlValueResponse => {
      const { descriptor } = row;
      if (descriptor.ui.widget !== 'builder' || descriptor.schema.type !== 'boolean') return row;
      const { builderId: _builder, ...ui } = descriptor.ui;
      return { ...row, descriptor: { ...descriptor, ui: { ...ui, widget: 'toggle' } } };
    };
    return <ConfiguredTextContext.Provider value={{ config, controls: props.controls, communityLocale: props.communityLocale,
      target: '', drafts: textDrafts.current, save: saveBuilderConfig, textVariableSets: props.textVariableSets }}>
      <Space direction="vertical" className="full-width plugin-config-editor plugin-config-rows">
        {visible.length ? visible.map(control => renderControl(compact(control))) : <BodyText type="secondary">Settings unavailable for this account.</BodyText>}
      </Space>
    </ConfiguredTextContext.Provider>;
  }
  const sectionFor = (id: string) => sections.find(section => section.controlIds.includes(id));
  const results = props.controls.filter(control => (pluginControls.includes(control) || integrationControls.has(control.descriptor.id)) && !control.redacted && !control.descriptor.sensitivity.sensitive).flatMap(control => {
    const descriptor = control.descriptor;
    const section = sectionFor(descriptor.id);
    const fields = section && !descriptor.ui.textDefinitions?.some(definition => definition.placement)
      ? [{ value: descriptor.id, label: `${section.title} · ${descriptor.label}`, section: section.id, text: '',
        search: `${descriptor.label} ${descriptor.id} ${JSON.stringify(control.effectiveValue)}` }] : [];
    const authored = pluginControls.includes(control) && section && descriptor.storage.kind === 'plugin-profile-config'
      ? configuredTextFields(textAt(config, descriptor.storage.path.split('.')), descriptor.storage.path.split('.'), descriptor.label)
        .map(field => ({ value: `field:${JSON.stringify(field.path)}`, text: `field:${JSON.stringify(field.path)}`,
          label: field.label, section: section.id, search: `${field.label} ${field.text}` })) : [];
    return [...authored, ...fields, ...(descriptor.ui.textDefinitions ?? []).flatMap(definition => {
      const placement = definition.placement;
      const home = ownPage.has(descriptor.id) ? section?.id : placement?.sectionId;
      if (!home) return [];
      const catalogs = asRecord(asRecord(config.messages).catalogs);
      return [{ value: definition.key, label: `${placement?.groupLabel ?? 'Messages'} · ${definition.label}`, section: home, text: definition.key,
        search: `${definition.label} ${definition.key} ${Object.values(catalogs).map(catalog => asRecord(catalog)[definition.key] ?? '').join(' ')}` }];
    })];
  });
  const requested = settingsParams.get('section');
  const seenBuilders = new Set<string>();
  const declaredBuilders = declaredBuilderIds(props.controls.map(control => control.descriptor));
  const sectionItems = sections.filter(section => section.controlIds.some(id => props.controls.some(control => control.descriptor.id === id)) || hasInlineText(section.id)).map(section => {
    const integration = integrations.find(item => item.id === section.id);
    const statusLabel = { missing: 'not installed', incompatible: 'version does not match',
      disabled: 'turned off here', compatible: 'available' };
    const links: Array<{ value: string; label: string }> = [];
    return { key: section.id, links, label: integration ? section.title : sentenceCase(section.title), children: <Space direction="vertical" className="full-width plugin-config-rows" size="small">
      {integration?.features.map(feature => <BodyText key={feature.id} type="secondary">
        {feature.required ? 'Required' : 'Optional'} · {statusLabel[feature.status]}
      </BodyText>)}
      {section.controlIds.flatMap(id => {
        const control = props.controls.find(row => row.descriptor.id === id);
        if (!control) return [];
        const link = { value: id, label: control.descriptor.label };
        if (!pluginControls.includes(control)) {
          links.push(link);
          return [<div key={id} id={`control-${id}`} tabIndex={-1}>
            <SchemaForm preferenceRows controls={[control]} showSectionTitles={false} sectionOrder="control"
              runtimeBindingId={props.runtimeBindingId} profileId={props.profileId} onChanged={() => {}}
              onMessage={(type, content) => void toast[type](content)} />
          </div>];
        }
        // Declared panels stay distinct and cover their builder's config-path repeats (showBuilderPanel).
        const showBuilder = showBuilderPanel(seenBuilders, control.descriptor, declaredBuilders);
        if (!showBuilder && control.descriptor.ui.widget === 'builder') return [];
        links.push(link);
        return [renderControl(control, showBuilder)];
      })}
      <ConfiguredTextSlot sectionId={section.id} owners={inlineTexts} />
    </Space> };
  });
  const tabItems = pages.flatMap(page => {
    const items = page.sections.flatMap(section => sectionItems.filter(item => item.key === section.id));
    if (!items.length) return [];
    // General needs no heading of its own; every other section sharing a page is named, except one that is a single
    // console view or picture: it shows its own title.
    const titledPanel = (item: typeof items[number]) => {
      const ids = page.sections.find(section => section.id === item.key)?.controlIds ?? [];
      const builderId = ids.length === 1 ? props.controls.find(control => control.descriptor.id === ids[0])?.descriptor.ui.builderId : undefined;
      return builderId === 'generic.console-view.v1' || builderId === 'generic.picture.v1';
    };
    const heading = (item: typeof items[number]) => page.id === 'integrations' || items.length > 1 && item.label.toLowerCase() !== page.title.toLowerCase()
      && !(page.id === 'general' && item === items[0]) && !titledPanel(item);
    const jumps = items.flatMap(item => item.links.map(link => ({
      ...link, label: heading(item) ? `${item.label} · ${link.label}` : link.label
    })));
    return [{ key: page.id, label: sentenceCase(page.title), children: <Space direction="vertical" className="full-width" size="large">
      {jumps.length >= 6 && <div className="settings-jump">
        <ComboBox<string> className="full-width" aria-label="Jump to setting" searchable placeholder="Jump to setting…" value={null}
          options={jumps} onChange={id => requestAnimationFrame(() => {
            const field = document.getElementById(`control-${id}`);
            field?.focus({ preventScroll: true });
            field?.scrollIntoView({ block: 'start' });
          })} />
      </div>}
      <div className="operator-groups">
        {items.map(item => <section key={item.key}>
          {heading(item) ? <Heading level={5}>{item.label}</Heading> : null}
          {item.children}
        </section>)}
      </div>
    </Space> }];
  });
  // A link may name a page, a section inside one, or a section's title.
  const requestedPage = pages.find(page => page.id === requested)
    ?? pages.find(page => page.sections.some(section => section.id === requested || section.title === requested));
  const activeTab = tabItems.find(item => item.key === requestedPage?.id)?.key ?? tabItems[0]?.key ?? '';
  const selectTab = (key: string) => {
    const next = new URLSearchParams(settingsParams);
    next.set('section', key);
    next.delete('text');
    setSettingsParams(next, { replace: true });
  };
  const searchControl = <ComboBox searchable aria-label="Search plugin settings" placeholder="Find a setting or message…" className="full-width plugin-config-search" suffixIcon={<Search size={15} />}
        query={search} onQueryChange={setSearch} value={undefined} filter={false}
        options={search.trim() ? results.filter(row => row.search.toLowerCase().includes(search.toLowerCase())).slice(0, 50) : []}
        onChange={value => {
          const row = results.find(result => result.value === value); if (!row) return;
          const next = new URLSearchParams(settingsParams); next.set('section', row.section);
          if (row.text) next.set('text', row.text); else next.delete('text');
          setSettingsParams(next, { replace: true }); setSearch(''); setSearchOpen(false);
          window.setTimeout(() => document.getElementById(`${row.text ? 'text' : 'control'}-${row.value}`)?.scrollIntoView({ block: 'center', behavior: 'auto' }), 150);
        }} />;
  const searchButton = !props.profileReplies && <Button variant="text" icon={<Search size={18} />}
    aria-label="Search all settings" title="Search all settings" aria-expanded={searchOpen}
    onClick={() => { setSearchOpen(!searchOpen); setSearch(''); }} />;
  const headerSearch = phone && props.desktopChrome && searchAction;
  return <ConfiguredTextContext.Provider value={{ config, controls: props.controls, communityLocale: props.communityLocale,
    target: settingsParams.get('text') ?? '', replyPreviews: props.profileReplies, drafts: textDrafts.current, save: saveBuilderConfig, textVariableSets: props.textVariableSets }}>
    <Space direction="vertical" size="middle" className="full-width plugin-config-editor">
      {headerSearch && searchButton && createPortal(searchButton, headerSearch)}
      {phone && (tabItems.length > 1 || (searchButton && !headerSearch)) && <div className="plugin-section-bar">
        {tabItems.length > 1 && <ComboBox<string> className="full-width" aria-label="Settings section" value={activeTab}
          options={tabItems.map(item => ({ value: item.key, label: item.label }))} onChange={selectTab} />}
        {!headerSearch && searchButton}
      </div>}
      {!props.profileReplies && (phone ? searchOpen && <div ref={searchField}>{searchControl}</div>
        : props.desktopChrome && searchSlot ? createPortal(searchControl, searchSlot) : searchControl)}
      <PluginRelatedActions actions={relatedActions} profileId={props.profileId} runAction={props.runAction} />
      {tabItems.length > 1 ? <WorkspaceTabs label="Settings section" externalPicker={phone} className={phone ? 'plugin-config-tabs compact-section' : 'plugin-config-tabs'}
        orientation={phone ? "horizontal" : "vertical"} views={tabItems} value={activeTab} onValueChange={selectTab} /> : <div className="plugin-config-single">{tabItems[0]?.children ?? null}</div>}
    </Space>
  </ConfiguredTextContext.Provider>;
}

function PluginRelatedActions(props: {
  actions: OperatorConsoleActionDescriptor[];
  profileId: string;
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
          destructive={Boolean(action.dangerous)}
          icon={action.dangerous ? <ShieldAlert size={15} /> : <Play size={15} />}
          onClick={() => void props.runAction({
            actionId: action.id,
            body: { ...(action.defaultInput ?? {}), profileId: props.profileId },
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
  return stringValue(storage.kind) === 'plugin-profile-config' ? stringValue(storage.path) : undefined;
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
