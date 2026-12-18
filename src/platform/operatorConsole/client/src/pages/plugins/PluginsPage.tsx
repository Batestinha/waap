import {
  Field, useFeedback, Alert, Button, Card, Switch, Checkbox, DirectoryItem, DrawerPanel, ActionMenu, Empty, Form,
  Input, RecordList, ListDetail, ListSearch, DialogPanel, ComboBox, Space, Tag, WorkspaceCollection, BodyText, Heading,
  BodyParagraph, TextLink, ListRowContent, ListRow, SearchField,
} from "#ui";

import { ActionIcon } from '../../components/ActionIcon';
import { storeExpansion } from '../../../../brand';
import { authenticationLocale } from '../../api/browser-auth';
import { ItemDetails } from '../../components/ItemDetails';
import { EntityRow, Section } from '../../components/modern';
import { PageSearch } from '../../components/PageSearch';
import { useHeaderSlot } from '../../layout/HeaderSlots';
import { PageViewSelector } from '../../components/PageViewSelector';
import { PageActions } from '../../components/PageActions';
import { installedPluginsPath, waapsPath } from '../../../../pluginNavigation';
import { PluginUpdateControls } from './PluginUpdateControls';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PluginRelationshipList, PluginRelationshipSummary } from './PluginRelationships';
import { PluginSideloadForm } from '../developer/PluginSideloadForm';

import { ArrowDownAZ, ArrowUpZA, CheckCircle2, Package, ShieldAlert, ShieldCheck, SlidersHorizontal, Users } from "../../components/ActionSymbols";
import { Download, Plus, Settings, Trash2 } from "#ui/icons";
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { api, errorMessage, withQueryParams } from '../../api/client';
import type { PluginStoreResponse, PluginStoreRuntimeActivationSummary } from '../../types';

const TRUST_LEVELS = ['VERIFIED', 'LOCAL_DEV', 'UNSAFE'];
const PLUGIN_NAME_ORDER = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function pluginTitle(plugin: JsonRecord): string {
  return stringValue(plugin.name, stringValue(plugin.pluginId));
}

export function PluginsPage(props: RoutedPageProps & { mode: 'catalog' | 'installed' }): ReactElement {
  const store = usePageData<PluginStoreResponse>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const desktop = Boolean(useHeaderSlot('search'));
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | undefined>();
  const [search, setSearch] = useSearchParams();
  const sortDescending = search.get('sort') === 'desc';
  const selectedPluginId = search.get('plugin') ?? '';
  const returnTo = search.get('returnTo');
  const machineRead = props.page.rendererOptions?.machineRead === true;
  const management = !machineRead && props.mode === 'installed';
  const requestedView = search.get('view');
  const view = !management ? 'store' : requestedView === 'updates' || requestedView === 'sources' ? requestedView : 'installed';
  const packagesChanged = () => { store.reload(); props.reloadManifest?.(); };
  if (!machineRead && !management && (['installed', 'updates', 'sources'].includes(requestedView ?? '') || search.has('sideload'))) {
    return <Navigate replace to={installedPluginsPath + '?' + search} />;
  }
  const sideload = asRecord(props.page.rendererOptions?.sideload);
  const updates = asRecord(props.page.rendererOptions?.updates);
  const sideloadQuery = stringValue(sideload.queryKey);
  const updateQuery = (values: Record<string, string | null>) => {
    const next = new URLSearchParams(search);
    for (const [key,value] of Object.entries(values)) value === null ? next.delete(key) : next.set(key,value);
    setSearch(next);
  };
  return <AsyncBoundary state={store}>{data => {
    const plugins = asArray(data.plugins).map(asRecord).sort((left, right) => {
      const byName = PLUGIN_NAME_ORDER.compare(pluginTitle(left), pluginTitle(right));
      return (sortDescending ? -byName : byName) || stringValue(left.pluginId).localeCompare(stringValue(right.pluginId));
    });
    const pluginNames = new Map(plugins.map(plugin => [stringValue(plugin.pluginId), pluginTitle(plugin)]));
    const packages = management ? plugins.filter(plugin => plugin.installed === true) : plugins;
    const filtered = packages.filter(plugin => (view !== 'updates' || plugin.updateAvailable === true)
      && (!category || plugin.category === category)
      && [plugin.name, asRecord(plugin.author).name, plugin.description, plugin.pluginId, ...asArray(plugin.tags)].join(' ').toLowerCase().includes(query.toLowerCase()));
    const categories = [...new Set(packages.map(plugin => stringValue(plugin.category)).filter(Boolean))];
    const readableSettings = new Map(machineRead ? props.manifest.modules.flatMap(module => module.pages)
      .filter(page => page.renderer === 'pluginSettings').map(page => [page.rendererOptions?.pluginId, page] as const) : []);
    const selected = plugins.find(plugin => plugin.pluginId === selectedPluginId);
    if (!machineRead && selectedPluginId && selected && Boolean(selected.installed) !== management) {
      const next = new URLSearchParams(search);
      next.delete('view');
      if (selected.installed) return <Navigate replace to={installedPluginsPath + '?' + next} />;
      return <Alert tone="info" title="This plugin is not installed." action={<Link to={waapsPath + '?' + next}>View in WAAPS</Link>} />;
    }
    const split = !machineRead && Boolean(selectedPluginId);
    const detail = split ? <Space direction="vertical" size="large" className="full-width">
      {management && returnTo && returnTo.split('?')[0] === waapsPath && <Link to={returnTo}>Back to WAAPS</Link>}
      <PluginDetailPage key={selectedPluginId} management={management} pluginId={selectedPluginId} pluginNames={pluginNames} store={data} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onChanged={packagesChanged} workspacePages={props.manifest.modules.find(module => module.id === `plugin:${selectedPluginId}`)?.pages ?? []} runtimeBindingId={props.runtimeContext.selectedRuntimeBindingId} />
    </Space> : undefined;
    const storeCard = (plugin: JsonRecord) => {
          const pluginId = stringValue(plugin.pluginId);
          const settingsPage = readableSettings.get(pluginId);
          return <Card className="plugin-store-card" key={pluginId}>
            <div className="plugin-store-identity"><PluginIcon plugin={plugin} /><div><Heading level={4} style={{margin:0}}>{pluginTitle(plugin)}</Heading><PluginAuthorLine plugin={plugin} /></div></div>
            <BodyParagraph className="plugin-store-description" type="secondary">{stringValue(plugin.description)}</BodyParagraph>
            <PluginRelationshipSummary dependencies={plugin.dependencies} integrations={plugin.integrations} names={pluginNames} />
            {plugin.supersededBy ? <BodyParagraph>Replaced by {stringValue(plugin.replacementName, stringValue(plugin.supersededBy))}</BodyParagraph> : null}
            <span className="plugin-store-status" data-tone={plugin.compatible === false ? 'error' : plugin.updateAvailable ? 'warning' : plugin.installed ? 'ok' : undefined}>
              {plugin.compatible === false ? 'Not compatible' : plugin.updateAvailable ? `Update to ${stringValue(plugin.latestCompatibleVersion, 'latest')} available`
                : plugin.installed ? 'Installed' : `Version ${stringValue(plugin.latestCompatibleVersion, stringValue(plugin.latestVersion))}`}</span>
            {machineRead && settingsPage && search.get('scopeId') ?
              <Link to={`${settingsPage.path}?${new URLSearchParams({ scopeId: search.get('scopeId')! })}`}>View settings</Link> : null}
          </Card>;
    };
    const catalogFilters = [
      { key: 'category', label: category || 'Category', children: [
        { key: 'all', label: 'All categories', onClick: () => setCategory(undefined) },
        ...categories.map(value => ({ key: value, label: value, onClick: () => setCategory(value) })),
      ] },
      { key: 'sort', label: sortDescending ? 'Sort by name A to Z' : 'Sort by name Z to A',
        icon: sortDescending ? <ArrowUpZA size={17} /> : <ArrowDownAZ size={17} />,
        onClick: () => updateQuery({ sort: sortDescending ? null : 'desc' }) },
    ];
    const sideloadAction = management && sideloadQuery ? [{
      key: 'sideload', label: 'Sideload plugin…', icon: <Plus size={16} />,
      onClick: () => updateQuery({ [sideloadQuery]: '1' }),
    }] : [];
    const filterButton = <ActionMenu actions={[...catalogFilters, ...sideloadAction]}>
      <Button variant="text" icon={<SlidersHorizontal size={17} />} aria-label={category ? `Plugin filters: ${category}` : 'Plugin filters'} />
    </ActionMenu>;
    const directory = <Space direction="vertical" size={management ? 12 : "large"} className={management ? "full-width plugin-management" : "full-width"}>
      {!management && <h3 className="m-section-title">{storeExpansion[typeof document === 'undefined' ? 'en' : authenticationLocale()]}</h3>}
      {management && <PageViewSelector label="Plugin directory view" value={view} onChange={key => updateQuery({ view: key })} options={[
        { value: 'installed', label: `Installed (${packages.length})` },
        { value: 'updates', label: `Updates (${plugins.filter(plugin => plugin.updateAvailable).length})` },
        { value: 'sources', label: 'Sources' },
      ]} />}
      {view === 'updates' && !machineRead && updates.policyPath && updates.updateAllPath ? <PluginUpdateControls plugins={plugins}
        policyPath={stringValue(updates.policyPath)} updateAllPath={stringValue(updates.updateAllPath)} refreshKey={props.refreshKey}
        onAuthLost={props.onAuthLost} onUpdated={packagesChanged} /> : null}
      {view === 'sources' ? <RegistriesPanel data={data} onChanged={store.reload} /> : <>
        {management && data.runtimeActivation?.failed ? <Alert withIcon tone="error" title="A plugin could not activate" detail="Open Operations → Attention → Health for runtime status." /> : null}
        {(desktop ? <PageSearch query={query} onQuery={setQuery} label="Search plugins" actions={filterButton} />
          : <header className="plugin-store-toolbar" aria-label="Plugin list tools">
            <ListSearch aria-label="Search plugins" placeholder="Search plugins"
              value={query} onChange={event => setQuery(event.target.value)} />
            {filterButton}
          </header>)}

        {!filtered.length ? <Empty description={view === 'updates' && !packages.some(plugin => plugin.updateAvailable)
          ? 'No updates available' : 'No plugins match this view'} /> :
          split ? <PluginDirectory onChanged={packagesChanged} catalog={!management} plugins={filtered} selection={selectedPluginId} search={search} /> :
          management ? <PluginInventory plugins={filtered} skipped={data.skippedRuntimePlugins} search={search} /> :
          machineRead ? <div className="plugin-store-grid">{filtered.map(storeCard)}</div> :
          <PluginDirectory onChanged={packagesChanged} catalog={!management} plugins={filtered} selection={selectedPluginId} search={search} />}
      </>}
      {management && sideloadQuery ? <DrawerPanel title="Sideload plugin" open={Boolean(sideloadQuery && search.get(sideloadQuery) === '1')} onDismiss={() => updateQuery({[sideloadQuery]:null})} width={560} unmountOnClose>
        <PluginSideloadForm apiPath={stringValue(sideload.apiPath)} onInstalled={() => { updateQuery({[sideloadQuery]:null}); packagesChanged(); }} />
      </DrawerPanel> : null}
    </Space>;
    return <ListDetail className="plugin-directory-workspace pref-page" list={directory} detail={detail} selected={split} />;
  }}</AsyncBoundary>;
}

function pluginDetailHref(plugin: JsonRecord, search: URLSearchParams): string {
  const next = new URLSearchParams(search);
  next.set('plugin', stringValue(plugin.pluginId));
  next.delete('view');
  return `${plugin.installed ? installedPluginsPath : waapsPath}?${next}`;
}

function PluginDirectory({ catalog, plugins, selection, search, onChanged }: {
  onChanged: () => void;
  catalog: boolean; plugins: JsonRecord[]; selection: string; search: URLSearchParams;
}) {
  const navigate = useNavigate();
  const { dialogs, toast } = useFeedback();
  const [pending, setPending] = useState(false);
  function confirmInstallation(plugin: JsonRecord) {
    const installed = plugin.installed === true;
    const pluginId = stringValue(plugin.pluginId);
    const name = pluginTitle(plugin);
    dialogs.confirm({
      title: installed ? `Remove ${name}?` : `Install ${name}?`,
      content: installed
        ? 'Removal keeps stored data. If a Bot Profile requires this plugin, review its dependencies in Manage first. Affected bots may restart.'
        : 'Installation grants the plugin its declared permissions and may restart affected bots. Open the plugin page to review permissions first.',
      confirm: { label: installed ? 'Remove' : 'Install', destructive: installed, onPress: async () => {
        setPending(true);
        try {
          const result = await api<JsonRecord>(installed ? '/api/v1/plugins/remove' : '/api/v1/plugins/install', {
            method: 'POST', bodyJson: installed ? { pluginId, force: false, purgeData: false } : { pluginId }
          });
          if (result.kind === 'removing') toast.warning('Removal pending. Open the plugin for details.');
          else toast.success(installed ? 'Plugin removed.' : 'Plugin installed.');
          onChanged();
        } catch (error) {
          toast.error(errorMessage(error));
        } finally {
          setPending(false);
        }
      } }
    });
  }
  const titles = new Map<string, number>();
  for (const plugin of plugins) {
    const title = pluginTitle(plugin);
    titles.set(title, (titles.get(title) ?? 0) + 1);
  }
  const row = (plugin: JsonRecord) => {
    const id = stringValue(plugin.pluginId);
    const target = new URLSearchParams(search);
    if (catalog && plugin.installed) {
      const directory = new URLSearchParams(search);
      for (const key of ['plugin', 'tab', 'returnTo']) directory.delete(key);
      target.set('returnTo', waapsPath + (directory.size ? '?' + directory : ''));
    }
    const href = pluginDetailHref(plugin, target);
    const version = stringValue(plugin.installedVersion ?? plugin.latestCompatibleVersion ?? plugin.latestVersion);
    const duplicate = (titles.get(pluginTitle(plugin)) ?? 0) > 1;
    const source = stringValue(plugin.installedSourceKind);
    const identity = [stringValue(asRecord(plugin.author).name), sourceLabels[source] ?? source, version, duplicate ? id : ''].filter(Boolean).join(' · ');
    const label = [plugin.installed ? 'Manage' : 'View', pluginTitle(plugin), duplicate && identity].filter(Boolean).join(' ');
    return <DirectoryItem key={id} roving label={`Actions for ${pluginTitle(plugin)}`} actions={[
      { key: 'open', label, onClick: () => navigate(href) },
    ]}><div className="pref-plugin-row"><Link className="plugin-directory-entry" data-roving-item to={href}
      aria-label={label}
      aria-current={id === selection ? 'page' : undefined}>
      <span className="plugin-directory-label"><strong>{pluginTitle(plugin)}</strong>
        {identity && <span className="plugin-origin">{identity}</span>}
        {(stringValue(plugin.description) || !identity) && <span className="plugin-description-preview">{stringValue(plugin.description) || stringValue(asRecord(plugin.author).name)}</span>}
        {plugin.compatible === false ? <span>Not compatible</span> : plugin.updateAvailable === true
          ? <span>Update available</span> : plugin.removalPending ? <span>Removal pending</span> : null}
      </span>
    </Link>
      {catalog && <Switch aria-label={`Installed: ${pluginTitle(plugin)}`} checked={plugin.installed === true}
        disabled={pending || Boolean(plugin.removalPending) || (!plugin.installed && Boolean(plugin.supersededBy || plugin.installBlockedReason || plugin.compatible === false))}
        onChange={() => confirmInstallation(plugin)} />}
    </div></DirectoryItem>;
  };
  return <WorkspaceCollection className="plugin-compact-directory">{plugins.map(row)}</WorkspaceCollection>;
}

function PluginIcon({plugin}:{plugin:JsonRecord}):ReactElement {
  return <span className="plugin-store-icon"><Package size={26} />{plugin.iconUrl ? <img src={stringValue(plugin.iconUrl)} alt="" referrerPolicy="no-referrer" onError={event => { event.currentTarget.style.display='none'; }} /> : null}</span>;
}

const sourceLabels: Record<string, string> = {
  BUNDLED: 'Bundled', ARCHIVE: 'Archive', DIRECTORY: 'Directory', GIT: 'Git', NPM: 'npm'
};
const trustLabels: Record<string, string> = {
  VERIFIED: 'Verified', OFFICIAL: 'Official', LOCAL_DEV: 'Local dev', UNSAFE: 'Unsafe'
};

// These are package checks. Activation is reported per runtime, never per package.
function packageReadiness(plugin: JsonRecord, blocked: boolean, checked: boolean) {
  if (plugin.removalPending) return { label: 'Removing', tone: 'warning' };
  if (plugin.installationStatus === 'FAILED') return { label: 'Failed', tone: 'critical' };
  if (plugin.compatible === false) return { label: 'Incompatible', tone: 'critical' };
  if (blocked) return { label: 'Blocked', tone: 'critical' };
  if (checked && plugin.compatible === true) return { label: 'Ready', tone: 'ok' };
  return { label: 'Unknown', tone: 'muted' };
}

function PluginInventory({plugins, skipped, search}: {
  plugins: JsonRecord[]; skipped: unknown; search: URLSearchParams
}): ReactElement {
  const navigate = useNavigate();
  const reasons = new Map(asArray(skipped).map(asRecord).map(row => [stringValue(row.pluginId), stringValue(row.reason)]));
  return <ul data-ui="workspace-collection" className="m-list plugin-inventory" aria-label="Installed plugins">
    {plugins.map(plugin => {
      const id = stringValue(plugin.pluginId);
      const name = pluginTitle(plugin);
      const source = stringValue(plugin.installedSourceKind);
      const trust = stringValue(plugin.installedTrustLevel ?? plugin.trust);
      const count = plugin.enabledScopeCount;
      const status = packageReadiness(plugin, reasons.has(id), Array.isArray(skipped));
      const query = new URLSearchParams(search);
      query.set('plugin', id);
      query.delete('tab');
      const path = installedPluginsPath + '?' + query;
      return <li key={id} data-row-hover onContextMenu={event => {
        event.preventDefault();
        event.currentTarget.querySelector<HTMLButtonElement>('[data-plugin-row-menu]')?.click();
      }} onKeyDown={event => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        event.preventDefault();
        event.currentTarget.querySelector<HTMLButtonElement>('[data-plugin-row-menu]')?.click();
      }}>
        <div className="plugin-store-identity">
          <PluginIcon plugin={plugin} />
          <div>
            <Link className="inventory-manage" data-roving-item to={path} aria-label={'Manage ' + name}><h4>{name}</h4></Link>
            <div className="inventory-version">
              <span>{stringValue(plugin.installedVersion, 'Version unknown')}</span>
              {plugin.updateAvailable === true && <Link tabIndex={-1} to={path}>Update to {stringValue(plugin.latestCompatibleVersion, 'latest')}</Link>}
              {source && <span>· {sourceLabels[source] ?? source}</span>}
            </div>
            {Boolean(plugin.supersededBy) && <div>Replaced by {stringValue(plugin.replacementName, stringValue(plugin.supersededBy))}</div>}
          </div>
        </div>
        <div className="inventory-facts">
          <Link tabIndex={-1} className="inventory-status" data-tone={status.tone} to={path + '&tab=health'}
            aria-label={name + ' package health, ' + status.label} title={reasons.get(id) || 'Package compatibility and load policy'}>
            {status.label}
          </Link>
          <span className="inventory-trust" data-trust={trust} title="Package trust">
            {trust === 'OFFICIAL' || trust === 'VERIFIED' ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
            {trustLabels[trust] ?? (trust || 'Unknown trust')}
          </span>
          <span title="Enabled in Bot Profiles"><Users size={15} />
            {typeof count === 'number' ? count : '—'} {count === 1 ? 'profile' : 'profiles'}
          </span>
        </div>
        <div className="inventory-actions">
          <ActionMenu actions={[
            { key: 'manage', label: 'Manage ' + name, onClick: () => navigate(path) },
            { key: 'health', label: 'Package health', onClick: () => navigate(path + '&tab=health') },
          ]}>
            <Button variant="text" icon={<ActionIcon name="overflow" />} tabIndex={-1} data-plugin-row-menu aria-label={'Actions for ' + name} aria-keyshortcuts="Shift+F10" />
          </ActionMenu>
        </div>
        {reasons.get(id) && <div className="inventory-issue">{reasons.get(id)}</div>}
      </li>;
    })}
  </ul>;
}

export function PluginRuntimeActivationPanel(props: {
  summary?: PluginStoreRuntimeActivationSummary | undefined;
}): ReactElement {
  const summary = props.summary;
  if (!summary || summary.desiredRevision === null) {
    return (
      <Card title="Plugin runtime activation">
        <Alert
          withIcon
          tone="info"
          title="Activation tracking is waiting for a plugin runtime to start."
          detail="Installed packages are visible here, but no desired runtime revision has been recorded yet."
        />
      </Card>
    );
  }

  const noConsumers = summary.consumers.length === 0;
  const notRunning = summary.consumers.filter((consumer) => !consumer.running).length;
  const noneRunning = !noConsumers && notRunning === summary.consumers.length;
  const alert = summary.failed
    ? {
        type: 'error' as const,
        message: 'A plugin runtime failed to activate this revision.',
        description: 'The failed process did not partially merge the plugin graph. Review the error below while the supervisor retries activation.'
      }
    : summary.pending
      ? {
          type: 'warning' as const,
          message: 'Plugin changes are being applied.',
          description: 'One or more runtime processes have not loaded the desired revision yet.'
        }
      : noConsumers || noneRunning
        ? {
            type: 'info' as const,
            message: noConsumers ? 'No plugin runtime consumers have reported yet.' : 'No plugin runtime is running.',
            description: 'The desired revision will be loaded when an account runtime or standalone worker starts.'
          }
        : {
            type: 'success' as const,
            message: 'Plugin runtimes are up to date.',
            description: notRunning
              ? 'Every running runtime has loaded the desired revision. Runtimes that are not running load it when they start.'
              : 'Every reported runtime consumer has loaded the desired revision.'
          };

  return (
    <Card title="Plugin runtime activation" extra={<Tag>Revision {summary.desiredRevision}</Tag>}>
      <Space direction="vertical" size="middle" className="full-width">
        <Alert withIcon tone={alert.type} title={alert.message} detail={alert.description} />
        <BodyText type="secondary">
          {summary.reason || 'Plugin inventory changed'}
          {summary.requestedAt ? ` · requested ${formatActivationTime(summary.requestedAt)}` : ''}
          {summary.activateAfter ? ` · eligible ${formatActivationTime(summary.activateAfter)}` : ''}
        </BodyText>
        <RecordList
          records={summary.consumers}
          emptyMessage={'No runtime consumers have reported.'}
          renderRow={(consumer) => (
            <ListRow extra={<StatusTag value={consumer.running ? consumer.state : 'NOT RUNNING'} />}>
              <ListRowContent
                title={consumer.label}
                description={(
                  <Space direction="vertical" size={2}>
                    <BodyText type="secondary" copyable={{ text: consumer.consumerKey }}>
                      {consumer.consumerKey}
                    </BodyText>
                    <BodyText type="secondary">
                      Loaded revision {consumer.loadedRevision ?? 'none'} · target revision {consumer.targetRevision}
                      {consumer.pending ? ` · waiting for revision ${summary.desiredRevision}` : ''}
                    </BodyText>
                    {consumer.running ? null : (
                      <BodyText type="secondary">
                        Not running · last seen {formatActivationTime(consumer.heartbeatAt)}
                        {consumer.loadedRevision !== summary.desiredRevision
                          ? ` · loads revision ${summary.desiredRevision} when it starts`
                          : ''}
                      </BodyText>
                    )}
                    {consumer.lastError ? <BodyText type="danger">{consumer.lastError}</BodyText> : null}
                  </Space>
                )}
              />
            </ListRow>
          )}
        />
      </Space>
    </Card>
  );
}

function formatActivationTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function RegistriesPanel(props: { data: Record<string, unknown>; onChanged: () => void }): ReactElement {
  const { toast } = useFeedback();
  const [addOpen, setAddOpen] = useState(false);
  const registries = asArray(props.data.registries).map(asRecord);
  return (
    <Space direction="vertical" size="large" className="full-width">
      <PageActions primary={{ id: 'add-source', label: 'Add plugin source', icon: <Plus size={18} />, run: () => setAddOpen(true) }} />
      {addOpen && <DialogPanel title="Add plugin source" open onDismiss={() => setAddOpen(false)}>
      <Form
        layout="vertical"
        onValidSubmit={async (values) => {
          try {
            await api('/api/v1/plugin-store/registries', { method: 'POST', bodyJson: { ...values, enabled: true } });
            toast.success('Plugin source added.');
            setAddOpen(false);
            props.onChanged();
          } catch (error) {
            toast.error(errorMessage(error));
          }
        }}
      >
        <Field name="name" label="Name"><Input /></Field>
        <Field name="url" label="Index URL" rules={[{ required: true }]}><Input /></Field>
        <Field name="trustLabel" label="Trust label"><Input /></Field>
        <Button type="submit" icon={<Plus size={15} />}>Add plugin source</Button>
      </Form>
      </DialogPanel>}
      <WorkspaceCollection>
        {registries.map((registry, index) => <PluginRegistryCard key={stringValue(registry.id, String(index))} registry={registry} onChanged={props.onChanged} />)}
        {!registries.length ? <BodyText type="secondary">No plugin sources configured.</BodyText> : null}
      </WorkspaceCollection>
    </Space>
  );
}

function PluginRegistryCard(props: { registry: JsonRecord; onChanged: () => void }): ReactElement {
  const { toast, dialogs } = useFeedback();
  const id = stringValue(props.registry.id);
  const mutable = props.registry.mutable !== false;
  const sourceName = !mutable && id === 'official' ? 'WAAPS' : stringValue(props.registry.name);
  const [name, setName] = useState(sourceName);
  const [url, setUrl] = useState(stringValue(props.registry.url));
  const [trustLabel, setTrustLabel] = useState(stringValue(props.registry.trustLabel));
  const [enabled, setEnabled] = useState(props.registry.enabled !== false);
  useEffect(() => {
    setName(sourceName);
    setUrl(stringValue(props.registry.url));
    setTrustLabel(stringValue(props.registry.trustLabel));
    setEnabled(props.registry.enabled !== false);
  }, [props.registry, sourceName]);
  const patch = async (bodyJson: JsonRecord) => {
    if (!id || !mutable) return;
    try {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}`, { method: 'PATCH', bodyJson });
      toast.success('Plugin source saved.');
      props.onChanged();
    } catch (error) {
      if (typeof bodyJson.enabled === 'boolean') setEnabled(props.registry.enabled !== false);
      toast.error(errorMessage(error));
    }
  };
  const check = async () => {
    try {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}/check`, { method: 'POST' });
      toast.success('Plugin source checked.');
      props.onChanged();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  const remove = () => dialogs.confirm({
    title: 'Delete plugin source',
    content: `Delete ${name || url || id}?`,
    confirm: { destructive: true, onPress: async () => {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}`, { method: 'DELETE' });
      props.onChanged();
    } },
  });
  const title = name || url || id;
  return <ItemDetails title={title} label="Source settings" actions={[
    { key: 'check-source', label: 'Check source', icon: <CheckCircle2 size={16} />, onClick: () => void check() },
    ...(mutable ? [{ key: 'delete-source', label: 'Delete source…', danger: true, icon: <Trash2 size={16} />, onClick: remove }] : []),
  ]} details={<>
      <Form layout="vertical" className="compact-form-grid">
        <Field label="Name"><Input disabled={!mutable} value={name} onChange={(event) => setName(event.target.value)} onBlur={() => void patch({ name: name.trim() || null })} /></Field>
        <Field label="URL"><Input disabled={!mutable} value={url} onChange={(event) => setUrl(event.target.value)} onBlur={() => url.trim() ? void patch({ url: url.trim() }) : undefined} /></Field>
        <Field label="Trust label"><Input disabled={!mutable} value={trustLabel} onChange={(event) => setTrustLabel(event.target.value)} onBlur={() => void patch({ trustLabel: trustLabel.trim() || null })} /></Field>
        <Switch aria-label={`Enable source ${name || id}`} disabled={!mutable} checked={enabled} onChange={next => { setEnabled(next); void patch({ enabled: next }); }} />
        <span>{enabled ? 'Enabled' : 'Disabled'}</span>
      </Form>
      {props.registry.lastError ? <BodyText type="danger">{stringValue(props.registry.lastError)}</BodyText> : null}
  </>}>
    <EntityRow title={title} subtitle={url || (enabled ? 'Enabled' : 'Disabled')}
      trailing={<StatusTag value={props.registry.ok ? 'OK' : props.registry.lastStatus ?? 'not checked'} />} />
  </ItemDetails>;
}

/** The author a plugin declares about itself; WAAP never substitutes anything else. */
function PluginAuthorLine(props: { plugin: Record<string, unknown>; linked?: boolean; bare?: boolean }): ReactElement {
  const author = asRecord(props.plugin.author);
  const name = stringValue(author.name);
  if (!name) return <BodyText type="warning">Author not declared</BodyText>;
  const url = stringValue(author.url);
  const shown = props.linked && url.startsWith('https://') ? <TextLink href={url} target="_blank" rel="noopener noreferrer">{name}</TextLink> : name;
  return props.bare ? <BodyText>{shown}</BodyText> : <BodyText type="secondary">by {shown}</BodyText>;
}

function PluginDetailPage(props: {
  management: boolean; pluginNames: Map<string, string>; workspacePages: import('../../types').OperatorConsolePageDescriptor[];
  runtimeBindingId: string; pluginId: string; store: JsonRecord; refreshKey: number; onAuthLost: () => void; onChanged: () => void
}): ReactElement {
  const [params, setParams] = useSearchParams();
  const settings = props.workspacePages.find(page => page.renderer === 'pluginSettings');
  const returnTo = installedPluginsPath + '?' + params;
  const detail = useOptionalPageData<Record<string, unknown>>(props.pluginId ? `/api/v1/plugin-store/${encodeURIComponent(props.pluginId)}` : null, props.refreshKey, props.onAuthLost);
  const storePlugin = pluginFromStore(props.store, props.pluginId);
  const title = stringValue(storePlugin.name ?? props.pluginId, 'Plugin');
  return (
    <section className="plugin-detail-page">
      <div className="plugin-store-identity"><PluginIcon plugin={storePlugin} /><div><Heading level={2} style={{marginBottom:0}}>{title}</Heading><PluginAuthorLine plugin={storePlugin} linked /><BodyParagraph>{stringValue(storePlugin.description)}</BodyParagraph></div></div>
      {props.management && <Space wrap>{props.workspacePages.filter(page => page.renderer !== 'pluginSettings' && page.renderer !== 'pluginTool' &&
          (page.renderer !== 'pluginExtension' || page.rendererOptions?.installationExtension === true)).map(page => <Link key={page.id} to={page.rendererOptions?.installationExtension === true ? page.path : `${page.path}?${new URLSearchParams({runtimeBindingId:props.runtimeBindingId})}`}><Button>{page.title}</Button></Link>)}</Space>}
      <Space wrap>{['homepageUrl','docsUrl','changelogUrl','supportUrl'].filter(key => storePlugin[key]).map(key => <TextLink key={key} href={stringValue(storePlugin[key])} target="_blank" rel="noopener noreferrer">{({homepageUrl:'Website',docsUrl:'Documentation',changelogUrl:'Changelog',supportUrl:'Support'} as Record<string,string>)[key]}</TextLink>)}</Space>
      <div className="plugin-store-screenshots">{asArray(storePlugin.screenshots).map(url => <img key={String(url)} src={String(url)} alt={`${title} preview`} referrerPolicy="no-referrer" />)}</div>
      <AsyncBoundary state={detail}>
        {(data) => {
          const plugin = { ...asRecord(data.plugin), ...pluginFromStore(props.store, props.pluginId) };
          if (!plugin.pluginId) return <Empty description="Plugin unavailable" />;
          const packagePanel = <PluginPackagePanel management={props.management} names={props.pluginNames} plugin={plugin} detail={data} openDetails={params.get('tab') === 'health'} onChanged={() => {
            props.onChanged();
            detail.reload();
          }} />;
          if (!props.management) return packagePanel;
          const profiles = asArray(data.enabledProfiles).map(asRecord);
          return <>
            <Section boxed title="Used by">
              {settings && <Link to={withQueryParams(settings.path, {
                runtimeBindingId: props.runtimeBindingId, scopeId: params.get('scopeId'), returnTo
              })}>Configure in Bots</Link>}
              <RecordList records={profiles} emptyMessage={'No profiles have enabled this plugin.'}
                pager={profiles.length > 8 ? { pageSize: 8 } : undefined}
                renderRow={profile => {
                  const label = [stringValue(profile.name, 'Bot Profile'), stringValue(profile.botName)].filter(Boolean).join(' · ');
                  const runtimeBindingId = stringValue(profile.runtimeBindingId) || props.runtimeBindingId;
                  return <ListRow>{settings && runtimeBindingId && profile.kind !== 'GLOBAL'
                    ? <Link to={withQueryParams(settings.path, { runtimeBindingId, scopeId: stringValue(profile.id), returnTo })}>{label}</Link>
                    : label}</ListRow>;
                }} />
            </Section>
            {packagePanel}
          </>;
        }}
      </AsyncBoundary>
    </section>
  );
}

function PluginPackagePanel(props: { management: boolean; names: Map<string, string>; plugin: JsonRecord; detail: JsonRecord; onChanged: () => void; openDetails?: boolean }): ReactElement {
  const { toast, dialogs } = useFeedback();
  const pluginId = stringValue(props.plugin.pluginId);
  const [trustLevel, setTrustLevel] = useState(stringValue(props.plugin.installedTrustLevel ?? props.plugin.trust, 'UNSAFE'));
  const [forceRemove, setForceRemove] = useState(false);
  const [purgeData, setPurgeData] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [removalSearch, setRemovalSearch] = useState('');
  const removalStatus = asRecord(props.detail.removalStatus);
  const pendingConsumers = asArray(removalStatus.pendingConsumers).map(asRecord);
  const pendingAccounts = asArray(removalStatus.pendingAccounts).map(asRecord);
  const normalizedRemovalSearch = removalSearch.trim().toLowerCase();
  const visiblePendingConsumers = pendingConsumers.filter((consumer) => !normalizedRemovalSearch || [
    stringValue(consumer.consumerKey),
    stringValue(consumer.expectedProcessInstanceId),
    stringValue(consumer.observedProcessInstanceId),
    stringValue(consumer.detail)
  ].some((value) => value.toLowerCase().includes(normalizedRemovalSearch)));
  useEffect(() => setTrustLevel(stringValue(props.plugin.installedTrustLevel ?? props.plugin.trust, 'UNSAFE')), [props.plugin]);
  useEffect(() => setPurgeData(props.plugin.removalPurgeData === true), [props.plugin]);
  const run = async (endpoint: string, bodyJson: JsonRecord, success = 'Plugin action completed.') => {
    try {
      const result = await api<JsonRecord>(endpoint, { method: 'POST', bodyJson });
      if (result.kind === 'removing') {
        const consumers = asArray(result.pendingConsumers).length;
        const accounts = asArray(result.pendingAccounts).length;
        toast.warning(`Plugin removal is pending ${consumers} runtime drain acknowledgement(s) and ${accounts} account cleanup acknowledgement(s).`);
      } else {
        toast.success(success);
      }
      props.onChanged();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  const remove = () => dialogs.confirm({
    title: props.plugin.removalPending === true ? 'Continue plugin removal' : 'Remove plugin',
    content: props.plugin.removalPending === true
      ? `Check whether ${pluginId} has drained and finalize its removal?`
      : `Remove ${pluginId}${forceRemove ? ' and disable it and its dependents in affected Bot Profiles' : ''}?`,
    confirm: { destructive: true, onPress: () => run('/api/v1/plugins/remove', {
      pluginId,
      force: forceRemove,
      purgeData: props.plugin.removalPending === true ? props.plugin.removalPurgeData === true : purgeData
    }, 'Plugin removed.') },
  });
  const abandon = (consumers: JsonRecord[]) => dialogs.confirm({
    title: `Abandon ${consumers.length} runtime drain acknowledgement${consumers.length === 1 ? '' : 's'}?`,
    content: 'This audited recovery action is only safe after verifying that every exact process listed is no longer able to write plugin data.',
    confirm: { label: 'Abandon drain proof', destructive: true, onPress: () => run('/api/v1/plugins/removal/abandon-batch', {
      pluginId,
      consumers: consumers.map((consumer) => ({
        consumerKey: stringValue(consumer.consumerKey),
        processInstanceId: stringValue(consumer.expectedProcessInstanceId)
      })),
      confirmation: 'CONFIRM'
    }, 'Selected runtime drain acknowledgements abandoned.') },
  });
  const safety = asRecord(props.detail.safetyReview);
  const skipped = asArray(props.detail.skippedRuntimePlugins);
  const commands = asArray(props.plugin.commands).map(String);
  const dangerous = stringList(safety.dangerousActions ?? props.plugin.dangerousActions);
  const permissions = stringList(safety.requiredPermissions ?? props.plugin.requiredPermissions);
  const version = stringValue(props.plugin.installedVersion ?? props.plugin.latestCompatibleVersion ?? props.plugin.latestVersion);
  const installBlocked = props.plugin.installed === true || props.plugin.compatible === false || Boolean(props.plugin.installBlockedReason);
  const trust = stringValue(safety.trustLevel ?? props.plugin.installedTrustLevel ?? props.plugin.trust);
  // USER 12-14: a store page, not a record. The one thing to do now, what the plugin adds and may do, in sentences;
  // managing it and its technical facts on demand.
  return (
    <div className="plugin-product">
      <section className="plugin-get" aria-label="Get this plugin">
        <div className="plugin-get-status">
          {props.plugin.supersededBy ? <span>Replaced by {stringValue(props.plugin.replacementName, stringValue(props.plugin.supersededBy))}</span>
            : props.plugin.installed ? <span><CheckCircle2 size={16} aria-hidden="true" /> Installed · version {stringValue(props.plugin.installedVersion)}</span>
              : <span>Not installed · version {version}{props.plugin.compatible === false ? ' · not compatible with this WAAP' : ''}</span>}
          {props.plugin.installBlockedReason ? <span className="plugin-get-blocked">{stringValue(props.plugin.installBlockedReason)}</span> : null}
          {props.plugin.compatible === false && props.plugin.installed ? <span className="plugin-get-blocked">Not compatible with this WAAP version.</span> : null}
        </div>
        <PageActions
          primary={!props.management && !props.plugin.supersededBy ? {
            id: 'install', label: props.plugin.installed ? 'Installed' : 'Install', icon: <Download size={18} />, disabled: installBlocked,
            run: () => void run('/api/v1/plugins/install', { pluginId }, 'Plugin installed.'),
          } : props.management && props.plugin.updateAvailable === true ? {
            id: 'update', label: 'Update to ' + stringValue(props.plugin.latestCompatibleVersion, 'latest'), icon: <ActionIcon name="refresh" />,
            run: () => void run('/api/v1/plugins/update', { pluginId }, 'Plugin updated.'),
          } : undefined}
          secondary={props.management ? [{
            id: 'verify', label: 'Verify', icon: <CheckCircle2 size={16} />,
            run: () => void run('/api/v1/plugins/verify', { pluginId }, 'Plugin verified.'),
          }, { id: 'manage', label: 'Manage plugin', icon: <Settings size={16} />, run: () => setManageOpen(true) }] : []}
        />
      </section>
      {commands.length ? <Section boxed title="What it adds">
        <p className="plugin-about-text">{commands.length === 1 ? 'One command: ' : `${commands.length} commands: `}{commands.map((command, index) =>
          <span key={command}>{index ? ', ' : ''}<code>{command}</code></span>)}.</p>
      </Section> : null}
      <Section boxed title="What it may do">
        <p className="plugin-about-text">
          {trust ? <>Trust level <strong>{trustLabels[trust] ?? trust.toLowerCase()}</strong>. </> : null}
          {permissions.length ? <>It asks for {permissions.join(', ')}. </> : 'It asks for no special permissions. '}
          {dangerous.length ? <span className="plugin-about-warning">It can {dangerous.join(', ')}.</span> : null}
        </p>
      </Section>
      <Section boxed title="Works with">
        {Array.isArray(props.detail.updateDependencyStatus)
          ? <>
              <p className="plugin-about-text">Now (version {stringValue(props.plugin.installedVersion)}):</p>
              <PluginRelationshipList dependencies={props.detail.dependencyStatus} integrations={props.detail.integrationStatus} names={props.names} />
              <p className="plugin-about-text">After the update to {stringValue(props.plugin.latestCompatibleVersion)}:</p>
              <PluginRelationshipList dependencies={props.detail.updateDependencyStatus} integrations={props.detail.updateIntegrationStatus} names={props.names} />
            </>
          : <PluginRelationshipList dependencies={props.detail.dependencyStatus} integrations={props.detail.integrationStatus} names={props.names} />}
      </Section>
      {props.management && manageOpen ? <DialogPanel title="Manage plugin" open onDismiss={() => setManageOpen(false)}>
        <div className="plugin-more-body">
          <label className="plugin-more-row"><span>Trust level</span>
            <ComboBox value={trustLevel} style={{ minWidth: 160 }} options={TRUST_LEVELS.map((value) => ({ value, label: trustLabels[value] ?? value }))} onChange={setTrustLevel} />
            <Button onClick={() => void run('/api/v1/plugins/trust', { pluginId, trustLevel }, 'Plugin trust saved.')}>Set trust</Button></label>
          <div className="plugin-more-row plugin-more-remove">
            <Checkbox checked={forceRemove} onChange={(event) => setForceRemove(event.target.checked)}>Also disable this plugin and its dependents in Bot Profiles</Checkbox>
            <Checkbox checked={purgeData} onChange={(event) => setPurgeData(event.target.checked)}>Purge data</Checkbox>
            <Button destructive icon={<Trash2 size={15} />} onClick={remove}>Remove</Button>
          </div>
        </div>
      </DialogPanel> : null}
      <details className="plugin-more" open={props.openDetails || undefined}>
        <summary><>Technical details</></summary>
        <dl className="plugin-facts">
          <div><dt>Plugin ID</dt><dd><code>{pluginId}</code></dd></div>
          <div><dt>Author</dt><dd><PluginAuthorLine plugin={props.plugin} linked bare /></dd></div>
          <div><dt>Checksum</dt><dd>{(safety.hasChecksum ?? props.plugin.hasChecksum) ? 'Present' : 'Missing'}</dd></div>
          {props.plugin.installed ? <>
            <div><dt>Last verified</dt><dd>{stringValue(props.plugin.lastVerifiedAt, 'Not recently verified')}</dd></div>
            <div><dt>Runtime</dt><dd>{skipped.length ? 'Skipped at start (see below)' : 'Running'}</dd></div>
            <div><dt>Bot Profiles using it</dt><dd>{asArray(props.detail.enabledScopes).length}</dd></div>
            <div><dt>Core API</dt><dd>{stringValue(props.detail.coreApiVersion)}</dd></div>
          </> : null}
        </dl>
        {props.plugin.installed ? <><ResourceList rows={skipped} /><ResourceList rows={asArray(props.detail.databases)} /></> : null}
      </details>
      {props.management && props.plugin.removalPending === true ? (
        <Section boxed title={`Removal is waiting · ${pendingConsumers.length} pending`}>
          <Space direction="vertical" size="middle" className="full-width">
            <Alert
              withIcon
              tone={removalStatus.readyToFinalize === true ? 'success' : 'warning'}
              title={removalStatus.readyToFinalize === true
                ? 'All durable drain proofs are satisfied.'
                : 'Plugin removal is waiting for exact runtime or account acknowledgements.'}
              detail={removalStatus.readyToFinalize === true
                ? 'Use Continue plugin removal to finalize the non-running package cleanup.'
                : `${pendingConsumers.length} runtime process(es) and ${pendingAccounts.length} account cleanup(s) remain.`}
            />
            {pendingConsumers.length > 0 ? (
              <>
                <SearchField
                  allowClear
                  placeholder="Search consumer or process ID"
                  value={removalSearch}
                  onChange={(event) => setRemovalSearch(event.target.value)}
                />
                <Button
                  destructive
                  icon={<ShieldAlert size={15} />}
                  disabled={visiblePendingConsumers.length === 0}
                  onClick={() => abandon(visiblePendingConsumers)}
                >
                  Abandon all {visiblePendingConsumers.length} filtered drain proofs
                </Button>
                <RecordList
                  records={visiblePendingConsumers}
                  pager={visiblePendingConsumers.length > 10 ? { pageSize: 10 } : undefined}
                  emptyMessage={'No pending runtime drain proofs match this search.'}
                  renderRow={(consumer) => (
                    <ListRow
                      actions={[
                        <Button
                          key="abandon"
                          destructive
                          size="small"
                          icon={<ShieldAlert size={14} />}
                          onClick={() => abandon([consumer])}
                        >
                          Abandon proof
                        </Button>
                      ]}
                    >
                      <ListRowContent
                        title={stringValue(consumer.consumerKey, 'Unknown runtime consumer')}
                        description={(
                          <Space direction="vertical" size={2}>
                            <BodyText copyable={{ text: stringValue(consumer.expectedProcessInstanceId) }}>
                              Expected process {stringValue(consumer.expectedProcessInstanceId)}
                            </BodyText>
                            {consumer.observedProcessInstanceId ? (
                              <BodyText type="secondary">
                                Current process {stringValue(consumer.observedProcessInstanceId)} · {stringValue(consumer.observedState, 'unknown state')}
                              </BodyText>
                            ) : null}
                            <BodyText type="secondary">{stringValue(consumer.detail)}</BodyText>
                          </Space>
                        )}
                      />
                    </ListRow>
                  )}
                />
              </>
            ) : null}
            {pendingAccounts.length > 0 ? <ResourceList rows={pendingAccounts} /> : null}
          </Space>
        </Section>
      ) : null}
    </div>
  );
}

function pluginFromStore(store: Record<string, unknown>, pluginId: string): JsonRecord {
  return asArray(store.plugins).map(asRecord).find((plugin) => stringValue(plugin.pluginId) === pluginId) ?? {};
}

function stringList(value: unknown): string[] {
  return asArray(value).map(String).filter(Boolean);
}
