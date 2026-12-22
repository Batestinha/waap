import { useBotLibrary } from './CrewRuleEditor';
import { PageChrome } from '../../components/PageSearch';
import { PageViewSelector } from '../../components/PageViewSelector';
import { ProfilePicker } from '../../components/ProfilePicker';
import { ConsoleExtensionPicker, InstallationExtensionPage } from '../plugins/ConsoleExtensions';
import type { PluginIntegrationSection, PluginTextVariableSetOffer } from '../../../../../pluginRuntime/manager/pluginIntegrationSettings';
import { Alert, Button, DialogPanel, ComboBox, Space, BodyText, Heading } from '#ui';
import { Package, Settings2 } from "../../components/ActionSymbols";
import { ChevronLeft } from "#ui/icons";
import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { AsyncBoundary } from '../../components/AsyncState';
import { EmptyState, SettingRow, SettingsSection, useIsPhone } from '../../components/modern';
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
  const profileId = params.get('profileId') ?? '';
  const pluginId = typeof props.page.rendererOptions?.pluginId === 'string' ? props.page.rendererOptions.pluginId : '';
  const read = useOptionalPageData<{ settingsPluginName?: string; settings?: Array<{ section: string; label: string; value?: boolean | number | string }> }>(
    profileId ? '/api/v1/plugin-store?' + new URLSearchParams({ profileId, ...(pluginId ? { pluginId } : {}) }) : null, props.refreshKey, props.onAuthLost);
  if (!profileId) return <EmptyState title="Choose a Bot Profile to view plugin settings." />;
  return <AsyncBoundary state={read}>{data => {
    const settings = data.settings ?? [];
    return <Space className="full-width" direction="vertical"><Heading level={2}>{data.settingsPluginName ?? 'Plugin settings'}</Heading>
      {[...new Set(settings.map(s => s.section))].map(section => <SettingsSection key={section} title={section}>
        {settings.filter(s => s.section === section).map(s => <SettingRow key={s.label} label={s.label}>
          <BodyText>{s.value === undefined ? 'Inherited' : typeof s.value === 'boolean' ? (s.value ? 'On' : 'Off') : String(s.value)}</BodyText>
        </SettingRow>)}
      </SettingsSection>)}
      {!settings.length ? <BodyText>No readable plugin settings for this entry.</BodyText> : null}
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
  const profileId = params.get('profileId') ?? '';
  const library=useBotLibrary(props.refreshKey);
  const unit=library.data?.units.managed.find(u=>u.profiles.some(pr=>pr.id===profileId));
  const affected=unit?.members.filter(m=>m.profileId===profileId).map(m=>m.name);
  const options = asRecord(props.page.rendererOptions);
  const allowAccountDefault = options.allowAccountDefault === true;
  const pluginId = stringValue(options.pluginId);
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const scopeRows = asArray(scopes.data).map(asRecord).filter(scope => scope.kind !== 'GLOBAL');
  const validScope = !profileId && allowAccountDefault || Boolean(profileId && scopeRows.some(scope => scope.id === profileId));
  const controls = useOptionalPageData<{ controls: ControlValueResponse[]; locale?: string; integrations?: PluginIntegrationSection[]; textVariableSets?: PluginTextVariableSetOffer[] }>(runtimeBindingId && validScope
    ? withQueryParams('/api/v1/operator-console/controls', { runtimeBindingId, ...(profileId ? { profileId } : {}), pluginId }) : null, props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(controls.reload, runtimeBindingId);
  const selectedSettings = useOptionalPageData<Record<string, unknown>>(
    runtimeBindingId && validScope && profileId && pluginId !== CORE_PLUGIN_ID
      ? withQueryParams('/api/v1/scopes/detail', { runtimeBindingId, profileId }) : null,
    props.refreshKey, props.onAuthLost
  );
  const instance = asArray(selectedSettings.data?.pluginInstances).map(asRecord).find(row => row.pluginId === pluginId);
  const lifecycle = useOperatorActionRunner(() => { selectedSettings.reload(); controls.reload(); }, runtimeBindingId);
  const sections = asArray(options.settingsSections).map(asRecord).map(section => ({ id: stringValue(section.id, stringValue(section.title).toLowerCase().replace(/[^a-z0-9]+/g, '-')), title: stringValue(section.title), controlIds: asArray(section.controlIds).map(String),
    ...(stringValue(section.page) ? { page: stringValue(section.page) } : {}) }));
  const scopeOptions = [...(allowAccountDefault ? [{ value: '', label: 'Bot defaults · all chats' }] : []),
    ...scopeRows.map(scope => ({ value: stringValue(scope.id), label: stringValue(scope.name, 'Unnamed Bot Profile') }))];
  const activeProfile = scopeOptions.find(option => option.value === profileId)?.label;
  const isPlugin = Boolean(pluginId && pluginId !== CORE_PLUGIN_ID);
  if (isPlugin && ['package', 'info', 'health'].includes(requestedTab ?? '')) {
    return <Navigate replace to={withQueryParams(installedPluginsPath, {
      plugin: pluginId, tab: requestedTab === 'health' ? 'health' : 'package', runtimeBindingId, profileId
    })} />;
  }
  const profilesPage = props.manifest.modules.flatMap(module => module.pages).find(page => page.id === props.page.navParentId);
  const plugins = props.manifest.modules.filter(module => module.id.startsWith('plugin:'))
    .flatMap(module => module.pages.filter(page => page.renderer === 'pluginSettings'))
    .sort((a,b) => a.title.localeCompare(b.title));
  const profilePicker = <div className="plugin-config-scope m-setting-rows">
        <SettingRow label="Bot Profile" help={allowAccountDefault ? 'Bot defaults apply everywhere unless a Bot Profile overrides them.' : 'Each Bot Profile keeps its own plugin settings.'}>
          <ProfilePicker aria-label="Bot Profile" value={profileId || (allowAccountDefault ? '' : null)}
            placeholder="Choose a Bot Profile" options={scopeOptions}
            onChange={value => { choose({ runtimeBindingId, profileId: value ?? '' }); setContextOpen(false); }} />
        </SettingRow>
      </div>;
  const changeView = (key: string) => {
    const next = new URLSearchParams(params);
    if (key === 'settings') next.delete('tab'); else next.set('tab', key);
    setParams(next, { replace: true });
  };
  const profileSwitch = selectedSettings.data && profileId && validScope ? <div className="plugin-profile-toggle">
    <SettingRow label={activeProfile ? `Use in ${activeProfile}` : 'Use in this Bot Profile'}
      help={phone ? undefined : instance?.enabled ? 'On: chats using this profile get this plugin.' : 'Off: the settings below are kept but not used.'}>
      <ProfilePluginToggle pluginId={pluginId} profileId={profileId} pluginName={props.page.title}
        profileName={activeProfile ?? 'this profile'} active={instance?.enabled === true} runAction={lifecycle.runAction} />
    </SettingRow>
  </div> : null;
  const settings = <div className="m-page">
    {unit && <SettingRow label={unit.name} help={affected?.length ? 'Applies to '+affected.join(', ') : 'No bots currently use this profile'}>
      <BodyText>{unit.responsible}</BodyText>
    </SettingRow>}
    {installationSettings}
    {!runtimeBindingId ? <Alert tone="info" withIcon title="Choose a bot at the top of the page." /> : <>
      {profileId && scopes.data && !validScope ? <Alert tone="warning" withIcon title="This Bot Profile is unavailable. Choose a profile from the library." /> : null}
      {!phone && profileSwitch}
      {validScope ? <AsyncBoundary state={controls}>{data => <PluginConfigEditor desktopChrome key={`${pluginId}:${runtimeBindingId}:${profileId}`}
        pluginId={pluginId} pluginName={props.page.title} profileId={profileId} runtimeBindingId={runtimeBindingId} sections={sections} {...(data.integrations ? { integrations: data.integrations } : {})} {...(data.textVariableSets ? { textVariableSets: data.textVariableSets } : {})}
        communityLocale={data.locale ?? 'en'} actions={props.manifest.modules.flatMap(module => module.actions ?? [])} runAction={actions.runAction} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
        workspacePanel={panel => {
          if (!configurationIds.has(panel.descriptor.id)) {
            const endpoints = Object.values(panel.descriptor.ui.builderEndpoints ?? {});
            if (isPlugin && profileId && endpoints.some(url => url.includes('/:unitId/operations/'))) {
              if (selectedSettings.loading && !selectedSettings.data) return <BodyText>Checking Bot Profile…</BodyText>;
              if (selectedSettings.data?.servesSettingsUnit === false) return <Alert tone="info"
                title={panel.descriptor.label} detail="Choose a Bot Profile this bot serves to use this panel." />;
            }
            return undefined;
          }
          const pages = profileExtensions.filter(page => asArray(page.rendererOptions?.configurationControlIds).includes(panel.descriptor.id));
          return <AsyncBoundary state={selectedSettings}>{() => instance?.enabled === true
            ? <ConsoleExtensionPicker {...props} pages={pages} inlinePanel={{ panel, controls: data.controls }}
                pluginId={pluginId} runtimeBindingId={runtimeBindingId} profileId={profileId} profileName={activeProfile ?? profileId} />
            : <Alert tone="info" title="This plugin is disabled in this profile." />}</AsyncBoundary>;
        }}
        onChanged={() => {}} controls={data.controls.filter(control => !toolControls.has(control.descriptor.id))} reloadControls={controls.reload} />}</AsyncBoundary>
        : !profileId ? <EmptyState icon={<Package size={22} />} title="Choose where these settings apply" description="Plugins are set up separately for each Bot Profile, and apply to chats using that profile." /> : null}
    </>}
  </div>;
  return <div className="m-page plugin-config-page">
    {(isPlugin || options.accountSetting !== true && runtimeBindingId) && <PageChrome actions={
      <Button variant="text" title={activeProfile} icon={<Settings2 size={16} />} onClick={() => setContextOpen(true)}
        aria-label={isPlugin ? 'Choose plugin or Bot Profile' : 'Choose a Bot Profile'}>
        {!phone && <span className="plugin-scope-name">{activeProfile ?? <>{isPlugin ? 'Choose scope' : 'Bot Profile'}</>}</span>}
      </Button>
    } />}
    {contextOpen && <DialogPanel title={isPlugin ? 'Plugin and Bot Profile' : 'Choose a Bot Profile'}
      open onDismiss={() => setContextOpen(false)}>
      {isPlugin && <>
        {profilesPage && <Button icon={<ChevronLeft size={15} />} onClick={() => navigate(withQueryParams(profilesPage.path,
          { runtimeBindingId, profileId }))}>Profile plugins</Button>}
        <ComboBox className="plugin-config-switch" aria-label="Plugin" searchable value={props.page.path}
          options={plugins.map(page => ({ label: page.title, value: page.path }))}
          filter={(query, option) => [option?.label, option?.value].join(' ').toLowerCase().includes(query.trim().toLowerCase())}
          onChange={path => navigate(withQueryParams(path, { runtimeBindingId, profileId }))} />
      </>}
      {profilePicker}
    </DialogPanel>}
    {phone && (profileSwitch || isPlugin && extensions.length > 0) && <div className="plugin-profile-bar">
      {profileSwitch}
      {isPlugin && extensions.length > 0 && <Button onClick={() => changeView(tab === 'extensions' ? 'settings' : 'extensions')}
        icon={tab === 'extensions' ? <ChevronLeft size={16} /> : undefined}>{tab === 'extensions' ? 'Settings' : 'Extensions'}</Button>}
    </div>}
    {!phone && isPlugin && extensions.length > 0 && <PageViewSelector label="Plugin view" value={tab} onChange={changeView}
      options={[{ value: 'settings', label: 'Settings' }, { value: 'extensions', label: 'Extensions' }]} />}
    {tab === 'extensions' && isPlugin ? <Space direction="vertical" className="full-width">
        {installationExtensions.map(page => <Link key={page.id} to={page.path}>{page.title}</Link>)}
        {profileExtensions.length > 0 && (!profileId ? <Alert tone="info" title="Choose a Bot Profile to open its extensions." /> :
          !validScope ? <Alert tone="warning" title="Choose an available Bot Profile." /> :
          <AsyncBoundary state={selectedSettings}>{() => instance?.enabled === true
            ? <ConsoleExtensionPicker key={runtimeBindingId + ':' + profileId} {...props} pages={profileExtensions} pluginId={pluginId}
                runtimeBindingId={runtimeBindingId} profileId={profileId} profileName={scopeOptions.find(row => row.value === profileId)?.label ?? profileId} />
            : <Alert tone="info" title="This plugin is disabled in this profile." />}</AsyncBoundary>)}
      </Space> : settings}
  </div>;
}
