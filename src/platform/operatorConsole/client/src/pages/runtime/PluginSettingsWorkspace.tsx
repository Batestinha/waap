import { ProfilePicker } from '../../components/ProfilePicker';
import { PluginToolsPicker } from '../plugins/ContextualTools';
import type { PluginIntegrationSection, PluginTextVariableSetOffer } from '../../../../../pluginRuntime/manager/pluginIntegrationSettings';
import { Alert, Button, Descriptions, Space, Tabs, Typography } from 'antd';
import { ChevronLeft, Package } from 'lucide-react';
import type { ReactElement } from 'react';
import { useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { AsyncBoundary } from '../../components/AsyncState';
import { EmptyState, SettingRow } from '../../components/modern';
import type { ControlValueResponse } from '../../types';
import { PluginConfigEditor } from '../plugins/PluginConfigEditor';
import { PluginDetailPage } from '../plugins/PluginsPage';

const CORE_PLUGIN_ID = 'core';

/** Plugin metadata supplies the owner and ordered sections; no product branching. */
export function PluginSettingsWorkspace(props: RoutedPageProps) {
  return props.page.rendererOptions?.machineRead === true ? <ReadPluginSettings {...props} /> : <EditablePluginSettings {...props} />;
}

/** Read-only view for the monitoring login: only settings the plugin marked machine-readable. */
function ReadPluginSettings(props: RoutedPageProps) {
  const [params] = useSearchParams();
  const scopeId = params.get('scopeId') ?? '';
  const pluginId = typeof props.page.rendererOptions?.pluginId === 'string' ? props.page.rendererOptions.pluginId : '';
  const read = useOptionalPageData<{ settingsPluginName?: string; settings?: Array<{ section: string; label: string; value?: boolean | number | string }> }>(
    scopeId ? '/api/v1/plugin-store?' + new URLSearchParams({ scopeId, ...(pluginId ? { pluginId } : {}) }) : null, props.refreshKey, props.onAuthLost);
  if (!scopeId) return <EmptyState title="Choose a Bot Profile to view plugin settings." />;
  return <AsyncBoundary state={read}>{data => {
    const settings = data.settings ?? [];
    return <Space className="full-width" direction="vertical"><Typography.Title level={2}>{data.settingsPluginName ?? 'Plugin settings'}</Typography.Title>
      {[...new Set(settings.map(s => s.section))].map(section => <Descriptions column={1} key={section} title={section}
        items={settings.filter(s => s.section === section).map(s => ({ key: s.label, label: s.label,
          children: s.value === undefined ? 'Inherited' : String(s.value) }))} />)}
      {!settings.length ? <Typography.Text>No readable plugin settings for this entry.</Typography.Text> : null}
    </Space>;
  }}</AsyncBoundary>;
}

function EditablePluginSettings(props: RoutedPageProps) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const requestedRuntime = params.get('runtimeBindingId') || '';
  // "info" is the earlier name of the Package tab.
  const packagePages = props.manifest.modules.find(module => module.id === `plugin:${props.page.rendererOptions?.pluginId}`)?.pages ?? [];
  const tools = packagePages.filter(page => page.renderer === 'pluginTool');
  const toolControls = new Set(tools.flatMap(page => asArray(page.rendererOptions?.controlIds)));
  const requestedTab = params.get('tab');
  const tab = requestedTab === 'tools' && tools.length ? 'tools' : requestedTab === 'health' ? 'health' : requestedTab === 'package' || requestedTab === 'info' ? 'package' : 'settings';
  // Choosing a bot or shared setting keeps the open tab.
  const choose = (values: Record<string, string>, options?: { replace: boolean }) =>
    setParams({ ...values, ...(tab === 'settings' ? {} : { tab }) }, options);
  const runtimeBindingId = requestedRuntime || props.runtimeContext.selectedRuntimeBindingId;
  const lastUrlRuntime = useRef<string | undefined>(undefined);
  const previousSelection = useRef(props.runtimeContext.selectedRuntimeBindingId);
  useEffect(() => {
    if (!props.runtimeContext.state) return;
    if (requestedRuntime && requestedRuntime !== lastUrlRuntime.current && props.runtimeContext.state.bots.some(bot => bot.runtimeBindingId === requestedRuntime)) {
      lastUrlRuntime.current = requestedRuntime;
      previousSelection.current = requestedRuntime;
      props.runtimeContext.setSelectedRuntimeBindingId(requestedRuntime);
      return;
    }
    const selected = props.runtimeContext.selectedRuntimeBindingId;
    if (selected && selected !== previousSelection.current) {
      previousSelection.current = selected;
      lastUrlRuntime.current = selected;
      choose({ runtimeBindingId: selected });
    }
  }, [requestedRuntime, props.runtimeContext, setParams]);
  const scopeId = params.get('scopeId') ?? '';
  const options = asRecord(props.page.rendererOptions);
  const allowAccountDefault = options.allowAccountDefault === true;
  const pluginId = stringValue(options.pluginId);
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const store = useOptionalPageData<Record<string, unknown>>(pluginId && pluginId !== CORE_PLUGIN_ID ? '/api/v1/plugin-store' : null, props.refreshKey, props.onAuthLost);
  const scopeRows = asArray(scopes.data).map(asRecord).filter(scope => scope.kind !== 'GLOBAL');
  const validScope = !scopeId && allowAccountDefault || Boolean(scopeId && scopeRows.some(scope => scope.id === scopeId));
  const controls = useOptionalPageData<{ controls: ControlValueResponse[]; locale?: string; integrations?: PluginIntegrationSection[]; textVariableSets?: PluginTextVariableSetOffer[] }>(runtimeBindingId && validScope
    ? withQueryParams('/api/v1/operator-console/controls', { runtimeBindingId, ...(scopeId ? { scopeId } : {}), pluginId }) : null, props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(controls.reload, runtimeBindingId);
  const selectedSettings = useOptionalPageData<Record<string, unknown>>(
    runtimeBindingId && validScope && scopeId && pluginId !== CORE_PLUGIN_ID
      ? withQueryParams('/api/v1/scopes/detail', { runtimeBindingId, scopeId }) : null,
    props.refreshKey, props.onAuthLost
  );
  const instance = asArray(selectedSettings.data?.pluginInstances).map(asRecord).find(row => row.pluginId === pluginId);
  const lifecycle = useOperatorActionRunner(() => { selectedSettings.reload(); controls.reload(); }, runtimeBindingId);
  const sections = asArray(options.settingsSections).map(asRecord).map(section => ({ id: stringValue(section.id, stringValue(section.title).toLowerCase().replace(/[^a-z0-9]+/g, '-')), title: stringValue(section.title), controlIds: asArray(section.controlIds).map(String),
    ...(stringValue(section.page) ? { page: stringValue(section.page) } : {}) }));
  const plugin = asArray(asRecord(store.data).plugins).map(asRecord).find(row => stringValue(row.pluginId) === pluginId);
  const scopeOptions = [...(allowAccountDefault ? [{ value: '', label: 'Bot defaults · all chats' }] : []),
    ...scopeRows.map(scope => ({ value: stringValue(scope.id), label: stringValue(scope.name, 'Unnamed Bot Profile') }))];
  const pluginNames = new Map(asArray(asRecord(store.data).plugins).map(asRecord).map(row => [stringValue(row.pluginId), stringValue(row.name, stringValue(row.pluginId))]));
  const profilePicker = <div className="plugin-config-scope m-setting-rows">
        <SettingRow label="Bot Profile" help={allowAccountDefault ? 'Bot defaults apply everywhere unless a Bot Profile overrides them.' : 'Each Bot Profile keeps its own plugin settings.'}>
          <ProfilePicker aria-label="Bot Profile" value={scopeId || (allowAccountDefault ? '' : null)}
            placeholder="Choose a Bot Profile" options={scopeOptions}
            onChange={value => choose({ runtimeBindingId, scopeId: value ?? '' })} />
        </SettingRow>
      </div>;
  const settings = <div className="m-page">
    {!runtimeBindingId ? <Alert type="info" showIcon message="Choose a bot at the top of the page." /> : <>
      {options.accountSetting !== true && profilePicker}
      {scopeId && scopes.data && !validScope ? <Alert type="warning" showIcon message="This Bot Profile is unavailable. Choose a profile from the library." /> : null}
      {selectedSettings.data && scopeId ? <SettingRow label="Plugin enabled">
        <Space>
          <Typography.Text>{instance?.enabled ? 'Enabled' : 'Disabled'}</Typography.Text>
          <Button danger={instance?.enabled === true} onClick={() => {
            const enabled = !instance?.enabled;
            void lifecycle.runAction({
              actionId: enabled ? 'plugin.enable' : 'plugin.disable',
              body: { pluginId, scopeId }, confirm: true,
              confirmTitle: `${enabled ? 'Enable' : 'Disable'} ${props.page.title} for ${scopeOptions.find(option => option.value === scopeId)?.label ?? 'this profile'}?`,
              successMessage: enabled ? 'Plugin enabled.' : 'Plugin disabled.'
            });
          }}>{instance?.enabled ? 'Disable' : 'Enable'}</Button>
        </Space>
      </SettingRow> : null}
      {validScope ? <AsyncBoundary state={controls}>{data => <PluginConfigEditor key={`${pluginId}:${runtimeBindingId}:${scopeId}`}
        pluginId={pluginId} pluginName={props.page.title} scopeId={scopeId} runtimeBindingId={runtimeBindingId} sections={sections} {...(data.integrations ? { integrations: data.integrations } : {})} {...(data.textVariableSets ? { textVariableSets: data.textVariableSets } : {})}
        communityLocale={data.locale ?? 'en'} actions={props.manifest.modules.flatMap(module => module.actions ?? [])} runAction={actions.runAction} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
        onChanged={() => {}} controls={data.controls.filter(control => !toolControls.has(control.descriptor.id))} reloadControls={controls.reload} />}</AsyncBoundary>
        : !scopeId ? <EmptyState icon={<Package size={22} />} title="Choose where these settings apply" description="Plugins are set up separately for each Bot Profile, and apply to chats using that profile." /> : null}
    </>}
  </div>;
  return <div className="m-page plugin-config-page">
    {plugin ? <header className="plugin-config-header">
      <span className="plugin-store-icon"><Package size={26} />{plugin.iconUrl ? <img src={stringValue(plugin.iconUrl)} alt="" referrerPolicy="no-referrer" onError={event => { event.currentTarget.style.display = 'none'; }} /> : null}</span>
      <div className="plugin-config-identity">
        <strong>{stringValue(plugin.name, props.page.title)}</strong>
        <span>{[plugin.installedVersion ? `Version ${stringValue(plugin.installedVersion)}` : '', stringValue(plugin.description)].filter(Boolean).join(' · ')}</span>
      </div>
      <Button icon={<ChevronLeft size={15} />} onClick={() => navigate('/plugins/wabs')}>All plugins</Button>
    </header> : null}
    {pluginId && pluginId !== CORE_PLUGIN_ID ? <Tabs activeKey={tab} onChange={key => {
      const next = new URLSearchParams(params); key === 'settings' ? next.delete('tab') : next.set('tab', key); setParams(next, { replace: true });
    }} items={[
      { key: 'settings', label: 'Bot Profile', children: settings },
      ...(tools.length ? [{ key: 'tools', label: 'Tools', children: <Space direction="vertical" className="full-width">
        {profilePicker}
        {!scopeId ? <Alert type="info" message="Choose a Bot Profile to open its tools." /> :
          !validScope ? <Alert type="warning" message="Choose an available Bot Profile." /> :
          <AsyncBoundary state={selectedSettings}>{() => instance?.enabled === true
            ? <PluginToolsPicker key={runtimeBindingId + ':' + scopeId} {...props} pages={tools} pluginId={pluginId}
                runtimeBindingId={runtimeBindingId} scopeId={scopeId} profileName={scopeOptions.find(row => row.value === scopeId)?.label ?? scopeId} />
            : <Alert type="info" message="This plugin is disabled in this profile." />}</AsyncBoundary>}
      </Space> }] : []),
      // Reopening a tab reads the package again, so an update or verification shows in both.
      ...(['package', 'health'] as const).map(view => ({ key: view, label: view === 'package' ? 'Package' : 'Safety & Health', destroyInactiveTabPane: true,
        children: <AsyncBoundary state={store}>{data => <PluginDetailPage view={view} pluginId={pluginId} pluginNames={pluginNames} store={data}
        refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onChanged={store.reload} runtimeBindingId={runtimeBindingId}
        workspacePages={props.manifest.modules.find(module => module.id === `plugin:${pluginId}`)?.pages ?? []} />}</AsyncBoundary> }))
    ]} /> : settings}
  </div>;
}
