import { PageChrome } from '../../components/PageSearch';
import { PageViewSelector } from '../../components/PageViewSelector';
import { ProfilePicker } from '../../components/ProfilePicker';
import { ConsoleExtensionPicker, InstallationExtensionPage } from '../plugins/ConsoleExtensions';
import type { PluginIntegrationSection, PluginTextVariableSetOffer } from '../../../../../pluginRuntime/manager/pluginIntegrationSettings';
import { Alert, Button, Modal, SkinLabel, Select, Space, Typography } from '@m3/ui';
import { ChevronLeft, Package, Settings2 } from 'lucide-react';
import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { AsyncBoundary } from '../../components/AsyncState';
import { EmptyState, SettingRow, useIsPhone } from '../../components/modern';
import type { ControlValueResponse } from '../../types';
import { PluginConfigEditor } from '../plugins/PluginConfigEditor';
import { ProfilePluginToggle } from '../plugins/ProfilePluginToggle';
import { installedPluginsPath } from '../../../../pluginNavigation';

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
      {[...new Set(settings.map(s => s.section))].map(section => <section key={section} className="m-section">
        <h3 className="m-section-title">{section}</h3>
        <div className="m-setting-rows">{settings.filter(s => s.section === section).map(s => <SettingRow key={s.label} label={s.label}>
          <Typography.Text>{s.value === undefined ? 'Inherited' : typeof s.value === 'boolean' ? (s.value ? 'On' : 'Off') : String(s.value)}</Typography.Text>
        </SettingRow>)}</div>
      </section>)}
      {!settings.length ? <Typography.Text>No readable plugin settings for this entry.</Typography.Text> : null}
    </Space>;
  }}</AsyncBoundary>;
}

function EditablePluginSettings(props: RoutedPageProps) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const phone = useIsPhone();
  const [contextOpen, setContextOpen] = useState(false);
  const requestedRuntime = params.get('runtimeBindingId') || '';
  const packagePages = props.manifest.modules.find(module => module.id === `plugin:${props.page.rendererOptions?.pluginId}`)?.pages ?? [];
  const extensions = packagePages.filter(page => page.renderer === 'pluginExtension' || page.renderer === 'pluginTool');
  const installationExtensions = extensions.filter(page => page.rendererOptions?.installationExtension === true);
  const profileExtensions = extensions.filter(page => page.rendererOptions?.installationExtension !== true);
  const configurationIds = new Set(profileExtensions.flatMap(page => asArray(page.rendererOptions?.configurationControlIds)));
  const toolControls = new Set(extensions.flatMap(page => asArray(page.rendererOptions?.controlIds)).filter(id => !configurationIds.has(id)));
  const installedPanels = new Set<string>();
  const installationSettings = installationExtensions.flatMap(page => {
    const ids = asArray(page.rendererOptions?.configurationControlIds).map(String).filter(id => !installedPanels.has(id));
    ids.forEach(id => installedPanels.add(id));
    return ids.length ? [<InstallationExtensionPage key={page.id} {...props} page={page} onlyIds={ids} />] : [];
  });
  const requestedTab = params.get('tab');
  const tab = (requestedTab === 'tools' || requestedTab === 'extensions') && extensions.length ? 'extensions' : 'settings';
  // Keep the originating package when selecting a profile from Configure in Bots.
  const returnTo = params.get('returnTo');
  const choose = (values: Record<string, string>, options?: { replace: boolean }) =>
    setParams({ ...values, ...(tab === 'settings' ? {} : { tab }), ...(returnTo ? { returnTo } : {}) }, options);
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
  const profileReplies = options.profileOnly === true;
  const pluginId = stringValue(options.pluginId);
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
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
  const scopeOptions = [...(allowAccountDefault ? [{ value: '', label: 'Bot defaults · all chats' }] : []),
    ...scopeRows.map(scope => ({ value: stringValue(scope.id), label: stringValue(scope.name, 'Unnamed Bot Profile') }))];
  const activeProfile = scopeOptions.find(option => option.value === scopeId)?.label;
  const isPlugin = Boolean(pluginId && pluginId !== CORE_PLUGIN_ID);
  if (isPlugin && ['package', 'info', 'health'].includes(requestedTab ?? '')) {
    return <Navigate replace to={withQueryParams(installedPluginsPath, {
      plugin: pluginId, tab: requestedTab === 'health' ? 'health' : 'package', runtimeBindingId, scopeId
    })} />;
  }
  const profilesPage = props.manifest.modules.flatMap(module => module.pages).find(page => page.id === props.page.navParentId);
  const plugins = props.manifest.modules.filter(module => module.id.startsWith('plugin:'))
    .flatMap(module => module.pages.filter(page => page.renderer === 'pluginSettings'))
    .sort((a,b) => a.title.localeCompare(b.title));
  const profilePicker = <div className="plugin-config-scope m-setting-rows">
        <SettingRow label="Bot Profile" help={allowAccountDefault ? 'Bot defaults apply everywhere unless a Bot Profile overrides them.' : profileReplies ? 'These replies apply to conversations that use this Bot Profile.' : 'Each Bot Profile keeps its own plugin settings.'}>
          <ProfilePicker aria-label="Bot Profile" value={scopeId || (allowAccountDefault ? '' : null)}
            placeholder="Choose a Bot Profile" options={scopeOptions}
            onChange={value => { choose({ runtimeBindingId, scopeId: value ?? '' }); setContextOpen(false); }} />
        </SettingRow>
      </div>;
  const changeView = (key: string) => {
    const next = new URLSearchParams(params);
    if (key === 'settings') next.delete('tab'); else next.set('tab', key);
    setParams(next, { replace: true });
  };
  const profileSwitch = selectedSettings.data && scopeId && validScope ? <div className="plugin-profile-toggle">
    <SettingRow label={activeProfile ? `Use in ${activeProfile}` : 'Use in this Bot Profile'}
      help={phone ? undefined : instance?.enabled ? 'On: chats using this profile get this plugin.' : 'Off: the settings below are kept but not used.'}>
      <ProfilePluginToggle pluginId={pluginId} scopeId={scopeId} pluginName={props.page.title}
        profileName={activeProfile ?? 'this profile'} active={instance?.enabled === true} runAction={lifecycle.runAction} />
    </SettingRow>
  </div> : null;
  const settings = <div className="m-page">
    {installationSettings}
    {!runtimeBindingId ? <Alert type="info" showIcon message="Choose a bot at the top of the page." /> : <>
      {scopeId && scopes.data && !validScope ? <Alert type="warning" showIcon message="This Bot Profile is unavailable. Choose a profile from the library." /> : null}
      {!phone && profileSwitch}
      {validScope ? <AsyncBoundary state={controls}>{data => <PluginConfigEditor desktopChrome key={`${pluginId}:${runtimeBindingId}:${scopeId}`}
        pluginId={pluginId} pluginName={props.page.title} profileReplies={profileReplies} scopeId={scopeId} runtimeBindingId={runtimeBindingId} sections={sections} {...(data.integrations ? { integrations: data.integrations } : {})} {...(data.textVariableSets ? { textVariableSets: data.textVariableSets } : {})}
        communityLocale={data.locale ?? 'en'} actions={props.manifest.modules.flatMap(module => module.actions ?? [])} runAction={actions.runAction} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
        workspacePanel={panel => {
          if (!configurationIds.has(panel.descriptor.id)) return undefined;
          const pages = profileExtensions.filter(page => asArray(page.rendererOptions?.configurationControlIds).includes(panel.descriptor.id));
          return <AsyncBoundary state={selectedSettings}>{() => instance?.enabled === true
            ? <ConsoleExtensionPicker {...props} pages={pages} inlinePanel={{ panel, controls: data.controls }}
                pluginId={pluginId} runtimeBindingId={runtimeBindingId} scopeId={scopeId} profileName={activeProfile ?? scopeId} />
            : <Alert type="info" message="This plugin is disabled in this profile." />}</AsyncBoundary>;
        }}
        onChanged={() => {}} controls={data.controls.filter(control => !toolControls.has(control.descriptor.id))} reloadControls={controls.reload} />}</AsyncBoundary>
        : !scopeId ? <EmptyState icon={<Package size={22} />} title={profileReplies ? "Choose whose replies to edit" : "Choose where these settings apply"} description={profileReplies ? "Select a Bot Profile to see its replies and notices." : "Plugins are set up separately for each Bot Profile, and apply to chats using that profile."} /> : null}
    </>}
  </div>;
  return <div className="m-page plugin-config-page">
    {(isPlugin || options.accountSetting !== true && runtimeBindingId) && <PageChrome actions={
      <Button type="text" title={activeProfile} icon={<Settings2 size={16} />} onClick={() => setContextOpen(true)}
        aria-label={isPlugin ? 'Choose plugin or Bot Profile' : 'Choose a Bot Profile'}>
        {!phone && <span className="plugin-scope-name">{activeProfile ?? <SkinLabel>{isPlugin ? 'Choose scope' : 'Bot Profile'}</SkinLabel>}</span>}
      </Button>
    } />}
    {contextOpen && <Modal title={isPlugin ? 'Plugin and Bot Profile' : 'Choose a Bot Profile'}
      open footer={null} onCancel={() => setContextOpen(false)}>
      {isPlugin && <>
        {profilesPage && <Button icon={<ChevronLeft size={15} />} onClick={() => navigate(withQueryParams(profilesPage.path,
          { runtimeBindingId, scopeId }))}>Profile plugins</Button>}
        <Select className="plugin-config-switch" aria-label="Plugin" showSearch value={props.page.path}
          options={plugins.map(page => ({ label: page.title, value: page.path }))}
          filterOption={(query, option) => [option?.label, option?.value].join(' ').toLowerCase().includes(query.trim().toLowerCase())}
          onChange={path => navigate(withQueryParams(path, { runtimeBindingId, scopeId }))} />
      </>}
      {profilePicker}
    </Modal>}
    {phone && (profileSwitch || isPlugin && extensions.length > 0) && <div className="plugin-profile-bar">
      {profileSwitch}
      {isPlugin && extensions.length > 0 && <Button onClick={() => changeView(tab === 'extensions' ? 'settings' : 'extensions')}
        icon={tab === 'extensions' ? <ChevronLeft size={16} /> : undefined}>{tab === 'extensions' ? 'Settings' : 'Extensions'}</Button>}
    </div>}
    {!phone && isPlugin && extensions.length > 0 && <PageViewSelector label="Plugin view" value={tab} onChange={changeView}
      options={[{ value: 'settings', label: 'Settings' }, { value: 'extensions', label: 'Extensions' }]} />}
    {tab === 'extensions' && isPlugin ? <Space direction="vertical" className="full-width">
        {installationExtensions.map(page => <Link key={page.id} to={page.path}>{page.title}</Link>)}
        {profileExtensions.length > 0 && (!scopeId ? <Alert type="info" message="Choose a Bot Profile to open its extensions." /> :
          !validScope ? <Alert type="warning" message="Choose an available Bot Profile." /> :
          <AsyncBoundary state={selectedSettings}>{() => instance?.enabled === true
            ? <ConsoleExtensionPicker key={runtimeBindingId + ':' + scopeId} {...props} pages={profileExtensions} pluginId={pluginId}
                runtimeBindingId={runtimeBindingId} scopeId={scopeId} profileName={scopeOptions.find(row => row.value === scopeId)?.label ?? scopeId} />
            : <Alert type="info" message="This plugin is disabled in this profile." />}</AsyncBoundary>)}
      </Space> : settings}
  </div>;
}
