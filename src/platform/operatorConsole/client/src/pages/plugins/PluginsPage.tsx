import {
  Field, useFeedback, Alert, Button, Card, Switch, Checkbox, DrawerPanel, ActionMenu, Empty, Form,
  Input, RecordList, ListSearch, DialogPanel, ComboBox, Space, Tag, WorkspaceCollection, BodyText, Heading,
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
import { PluginIcon } from './PluginArtwork';
import { Storefront, pluginTitle, pluginSource } from './Storefront';
import { PluginUpdateControls } from './PluginUpdateControls';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PluginRelationshipList, PluginRelationshipSummary } from './PluginRelationships';
import { PluginSideloadForm } from '../developer/PluginSideloadForm';

import { ArrowDownAZ, ArrowUpZA, CheckCircle2, ShieldAlert, ShieldCheck, SlidersHorizontal, Users } from "../../components/ActionSymbols";
import { Plus, Trash2 } from "#ui/icons";
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { api, errorMessage, runOperatorAction, withQueryParams } from '../../api/client';
import type { PluginStoreResponse, PluginStoreRuntimeActivationSummary } from '../../types';

const TRUST_LEVELS = ['VERIFIED', 'LOCAL_DEV', 'UNSAFE'];
const PLUGIN_NAME_ORDER = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

export function PluginsPage(props: RoutedPageProps & { mode: 'catalog' | 'installed' }): ReactElement {
  const store = usePageData<PluginStoreResponse>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const { dialogs, toast } = useFeedback();
  const hasSearch = Boolean(useHeaderSlot('searchAction'));
  const [params, setSearch] = useSearchParams();
  const sortDescending = params.get('sort') === 'desc';
  const selectedPluginId = params.get('plugin') ?? '';
  const machineRead = props.page.rendererOptions?.machineRead === true;
  // Router transitions can lag behind consecutive input events. Keep control of
  // the field locally until the URL has caught up, then follow history again.
  const routeQuery = params.get('q') ?? '';
  const [draftQuery, setDraftQuery] = useState<string | null>(null);
  const query = draftQuery ?? routeQuery;
  const search = useMemo(() => {
    const next = new URLSearchParams(params);
    if (query) next.set('q', query);
    else next.delete('q');
    return next;
  }, [params, query]);
  useEffect(() => {
    if (draftQuery === null) return;
    if (draftQuery === routeQuery) { setDraftQuery(null); return; }
    const timer = window.setTimeout(() => setSearch(search, { replace: true }), 180);
    return () => window.clearTimeout(timer);
  }, [draftQuery, routeQuery, search, setSearch]);
  const category = search.get('category');
  const requestedView = search.get('view');
  const platform = !machineRead && props.mode === 'installed';
  const installedPage = props.manifest.modules.flatMap(module => module.pages).find(page => page.path === installedPluginsPath);
  const canManage = platform || (!machineRead && Boolean(installedPage));
  const view = machineRead ? 'store' : platform && requestedView === 'sources' ? 'sources'
    : canManage && requestedView === 'updates' ? 'updates'
    : platform || (canManage && requestedView === 'installed') ? 'installed' : 'store';
  const management = view !== 'store';
  const packagesChanged = () => { store.reload(); props.reloadManifest?.(); };
  if (!machineRead && !platform && canManage && (requestedView === 'sources' || search.has('sideload'))) {
    return <Navigate replace to={installedPluginsPath + '?' + search} />;
  }
  const sideload = asRecord(props.page.rendererOptions?.sideload);
  const updates = asRecord((platform ? props.page : installedPage)?.rendererOptions?.updates);
  const sideloadQuery = stringValue(sideload.queryKey);
  const updateQuery = (values: Record<string, string | null>) => {
    if ('q' in values) setDraftQuery(null);
    const next = new URLSearchParams(search);
    for (const [key,value] of Object.entries(values)) value === null ? next.delete(key) : next.set(key,value);
    setSearch(next);
  };
  const setCategory = (value?: string) => updateQuery({ category: value ?? null });
  const setQuery = (value: string) => setDraftQuery(value);
  return <AsyncBoundary state={store}>{data => {
    const plugins = asArray(data.plugins).map(asRecord).sort((left, right) => {
      const byName = PLUGIN_NAME_ORDER.compare(pluginTitle(left), pluginTitle(right));
      return (sortDescending ? -byName : byName) || stringValue(left.pluginId).localeCompare(stringValue(right.pluginId));
    });
    const sources = asArray(data.registries).map(asRecord).filter(source => source.enabled === true);
    const completeCatalog = sources.length > 0 && sources.every(source => source.ok === true);
    const pluginNames = new Map(plugins.map(plugin => [stringValue(plugin.pluginId), pluginTitle(plugin)]));
    const packages = management ? plugins.filter(plugin => plugin.installed === true) : plugins;
    const filtered = packages.filter(plugin => (view !== 'updates' || plugin.updateAvailable === true)
      && (!category || plugin.category === category)
      && [plugin.name, asRecord(plugin.author).name, plugin.description, plugin.pluginId, ...asArray(plugin.tags)].join(' ').toLowerCase().includes(query.toLowerCase()));
    const categories = [...new Set(packages.map(plugin => stringValue(plugin.category)).filter(Boolean))].sort(PLUGIN_NAME_ORDER.compare);
    const readableSettings = new Map(machineRead ? props.manifest.modules.flatMap(module => module.pages)
      .filter(page => page.renderer === 'pluginSettings').map(page => [page.rendererOptions?.pluginId, page] as const) : []);
    const selected = plugins.find(plugin => plugin.pluginId === selectedPluginId);
    if (management && selectedPluginId && selected && !selected.installed) {
      const next = new URLSearchParams(search);
      next.delete('view');
      return <Alert tone="info" title="This plugin is not installed." action={<Link to={waapsPath + '?' + next}>View in WAAPS</Link>} />;
    }
    if (!machineRead && selectedPluginId) return <div className="pref-page waaps-detail">
      <PluginDetailPage completeCatalog={completeCatalog} storefront={!platform} canManage={canManage} key={selectedPluginId} management={management} pluginId={selectedPluginId} pluginNames={pluginNames} store={data} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onChanged={packagesChanged} workspacePages={props.manifest.modules.find(module => module.id === `plugin:${selectedPluginId}`)?.pages ?? []} runtimeBindingId={props.runtimeContext.selectedRuntimeBindingId} />
    </div>;
    const storeCard = (plugin: JsonRecord) => {
          const pluginId = stringValue(plugin.pluginId);
          const settingsPage = readableSettings.get(pluginId);
          return <Card className="plugin-store-card" key={pluginId}>
            <div className="plugin-store-identity"><PluginIcon plugin={plugin} /><div><Heading level={4} style={{margin:0}}>{pluginTitle(plugin)}</Heading><PluginAuthorLine plugin={plugin} /></div></div>
            <BodyParagraph className="plugin-store-description" type="secondary">{stringValue(plugin.description)}</BodyParagraph>
            <PluginRelationshipSummary completeCatalog={completeCatalog} dependencies={plugin.dependencies} integrations={plugin.integrations} names={pluginNames} />
            {plugin.supersededBy ? <BodyParagraph>Replaced by {stringValue(plugin.replacementName, stringValue(plugin.supersededBy))}</BodyParagraph> : null}
            <span className="plugin-store-status" data-tone={plugin.compatible === false ? 'error' : plugin.updateAvailable ? 'warning' : plugin.installed ? 'ok' : undefined}>
              {plugin.compatible === false ? 'Not compatible' : plugin.updateAvailable ? `Update to ${stringValue(plugin.latestCompatibleVersion, 'latest')} available`
                : plugin.installed ? 'Installed' : `Version ${stringValue(plugin.latestCompatibleVersion, stringValue(plugin.latestVersion))}`}</span>
            {machineRead && settingsPage && search.get('profileId') ?
              <Link to={`${settingsPage.path}?${new URLSearchParams({ profileId: search.get('profileId')! })}`}>View settings</Link> : null}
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
    const showCategories = !machineRead && (category || (!management && categories.length > 1));
    const filterButton = <ActionMenu actions={[...catalogFilters, ...sideloadAction]}>
      <Button variant="text" icon={<SlidersHorizontal size={17} />} title="Plugin filters" aria-label={category ? `Plugin filters: ${category}` : 'Plugin filters'} />
    </ActionMenu>;
    const directory = <Space direction="vertical" size={management ? 12 : "large"} className={management ? "full-width plugin-management" : "full-width"}>
      {!management && <h3 className="m-section-title">{storeExpansion[typeof document === 'undefined' ? 'en' : authenticationLocale()]}</h3>}
      {!machineRead && !platform && canManage && <PageViewSelector scope="workspace" label="WAAPS" value={view}
        onChange={key => updateQuery({ view: key === 'store' ? null : key, q: null, category: null })}
        options={[{ value: 'store', label: 'Explore' }, { value: 'installed', label: 'Installed' }, { value: 'updates', label: 'Updates' }]} />}
      {platform && <PageViewSelector label="Plugin directory view" value={view} onChange={key => updateQuery({ view: key, q: null, category: null })} options={[
        { value: 'installed', label: `Installed (${packages.length})` },
        { value: 'updates', label: `Updates (${plugins.filter(plugin => plugin.updateAvailable).length})` },
        { value: 'sources', label: 'Sources' },
      ]} />}
      {view === 'updates' && !machineRead && updates.policyPath && updates.updateAllPath ? <PluginUpdateControls liveReload={data.runtimeActivation?.consumers.some(row => row.liveReload) === true} plugins={plugins}
        policyPath={stringValue(updates.policyPath)} updateAllPath={stringValue(updates.updateAllPath)} refreshKey={props.refreshKey}
        onAuthLost={props.onAuthLost} onUpdated={packagesChanged} /> : null}
      {view === 'sources' ? <RegistriesPanel data={data} onChanged={store.reload} /> : <>
        {management && (data.runtimeActivation?.pending || data.runtimeActivation?.failed) && <PluginRuntimeActivationPanel summary={data.runtimeActivation} />}
        {management && data.runtimeActivation?.failed && !machineRead && <Button onClick={() => dialogs.confirm({
          title: 'Retry plugin activation across all accounts?',
          content: data.runtimeActivation?.consumers.some(row => row.liveReload)
            ? 'Plugin requests may wait briefly.' : 'Older runtimes may restart.',
          confirm: { label: 'Retry activation', onPress: async () => {
            try {
              await runOperatorAction('plugin.reload', { confirm: true, runtimeBindingId: props.runtimeContext.selectedRuntimeBindingId });
              toast.success('Plugin activation requested.');
              store.reload();
            } catch (error) { toast.error(errorMessage(error)); }
          } }
        })}>Retry activation</Button>}
        {(hasSearch ? <PageSearch query={query} onQuery={setQuery} label="Search plugins" actions={showCategories ? undefined : filterButton} />
          : <header className="plugin-store-toolbar" aria-label="Plugin list tools">
            <ListSearch aria-label="Search plugins" placeholder="Search plugins"
              value={query} onChange={event => setQuery(event.target.value)} />
            {filterButton}
          </header>)}

        {showCategories && <div role="group" aria-label="Plugin Categories" className="waaps-categories">
          <button type="button" aria-pressed={!category} onClick={() => setCategory()}>All</button>
          {categories.map(value => <button key={value} type="button" aria-pressed={category === value} onClick={() => setCategory(value)}>{value}</button>)}
          {hasSearch && filterButton}
        </div>}
        {!filtered.length ? <Empty description={view === 'updates' && !packages.some(plugin => plugin.updateAvailable)
          ? 'No updates available' : !packages.length ? management ? 'No installed plugins' : 'No plugins available' : 'No plugins match this view'} /> :
          management ? <PluginInventory plugins={filtered} skipped={data.skippedRuntimePlugins} search={search} storefront={!platform} /> :
          machineRead ? <div className="plugin-store-grid">{filtered.map(storeCard)}</div> :
          <Storefront plugins={filtered} search={search} browse={!category && !query} />}
      </>}
      {management && sideloadQuery ? <DrawerPanel title="Sideload plugin" open={Boolean(sideloadQuery && search.get(sideloadQuery) === '1')} onDismiss={() => updateQuery({[sideloadQuery]:null})} width={560} unmountOnClose>
        <PluginSideloadForm apiPath={stringValue(sideload.apiPath)} onInstalled={() => { updateQuery({[sideloadQuery]:null}); packagesChanged(); }} />
      </DrawerPanel> : null}
    </Space>;
    return <div className={management || machineRead ? "pref-page" : "waaps-store"}>{directory}</div>;
  }}</AsyncBoundary>;
}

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

function PluginInventory({plugins, skipped, search, storefront}: {
  storefront: boolean;
  plugins: JsonRecord[]; skipped: unknown; search: URLSearchParams
}): ReactElement {
  const navigate = useNavigate();
  const reasons = new Map(asArray(skipped).map(asRecord).map(row => [stringValue(row.pluginId), stringValue(row.reason)]));
  return <ul data-ui="workspace-collection" className="m-list plugin-inventory" aria-label="Installed plugins">
    {plugins.map(plugin => {
      const id = stringValue(plugin.pluginId);
      const name = pluginTitle(plugin);
      const source = pluginSource(plugin);
      const trust = stringValue(plugin.installedTrustLevel ?? plugin.trust);
      const count = plugin.enabledScopeCount;
      const status = packageReadiness(plugin, reasons.has(id), Array.isArray(skipped));
      const query = new URLSearchParams(search);
      query.set('plugin', id);
      query.delete('tab');
      const path = (storefront ? waapsPath : installedPluginsPath) + '?' + query;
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
              {source && <span>· {source}</span>}
            </div>
            {Boolean(plugin.supersededBy) && <div>Replaced by {stringValue(plugin.replacementName, stringValue(plugin.supersededBy))}</div>}
          </div>
        </div>
        <div className="inventory-facts">
          <Link className="inventory-status" data-tone={status.tone} to={path + '&tab=health'}
            aria-label={name + ' package health, ' + status.label} title={reasons.get(id) || 'Package compatibility and load policy'}>
            {status.label}
          </Link>
          <span className="inventory-trust" data-trust={trust} title="Package trust">
            {trust === 'OFFICIAL' || trust === 'VERIFIED' ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
            {trustLabels[trust] ?? (trust || 'Unknown trust')}
          </span>
          {typeof count === 'number' && <span title="Enabled in Bot Profiles"><Users size={15} />
            {count} {count === 1 ? 'profile' : 'profiles'}
          </span>}
        </div>
        <div className="inventory-actions">
          <ActionMenu actions={[
            { key: 'manage', label: 'Manage ' + name, onClick: () => navigate(path) },
            { key: 'health', label: 'Package health', onClick: () => navigate(path + '&tab=health') },
          ]}>
            <Button variant="text" icon={<ActionIcon name="overflow" />} data-plugin-row-menu aria-label={'Actions for ' + name} aria-keyshortcuts="Shift+F10" />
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
        description: 'Review the loaded revision and the error for each affected runtime below.'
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
                      Loaded revision {consumer.loadedRevision ?? 'none'} · target revision {consumer.pending ? summary.desiredRevision : consumer.targetRevision}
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
  storefront: boolean;
  canManage: boolean;
  management: boolean; completeCatalog: boolean; pluginNames: Map<string, string>; workspacePages: import('../../types').OperatorConsolePageDescriptor[];
  runtimeBindingId: string; pluginId: string; store: PluginStoreResponse; refreshKey: number; onAuthLost: () => void; onChanged: () => void
}): ReactElement {
  const [params, setParams] = useSearchParams();
  const settings = props.workspacePages.find(page => page.renderer === 'pluginSettings');
  const returnTo = (props.storefront ? waapsPath : installedPluginsPath) + '?' + params;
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
          const packagePanel = <PluginPackagePanel activation={props.store.runtimeActivation} completeCatalog={props.completeCatalog} canManage={props.canManage} management={props.management} names={props.pluginNames} plugin={plugin} detail={data} openDetails={params.get('tab') === 'health'} onChanged={() => {
            props.onChanged();
            detail.reload();
          }} />;
          if (!props.management) return packagePanel;
          const profiles = asArray(data.enabledProfiles).map(asRecord);
          return <>
            {packagePanel}
            <Section boxed title="Used By">
              {settings && <Link to={withQueryParams(settings.path, {
                runtimeBindingId: props.runtimeBindingId, profileId: params.get('profileId'), returnTo
              })}>Configure in Bots</Link>}
              <RecordList records={profiles} emptyMessage={'No profiles have enabled this plugin.'}
                pager={profiles.length > 8 ? { pageSize: 8 } : undefined}
                renderRow={profile => {
                  const label = [stringValue(profile.name, 'Bot Profile'), stringValue(profile.botName)].filter(Boolean).join(' · ');
                  const runtimeBindingId = stringValue(profile.runtimeBindingId) || props.runtimeBindingId;
                  return <ListRow>{settings && runtimeBindingId && profile.kind !== 'GLOBAL'
                    ? <Link to={withQueryParams(settings.path, { runtimeBindingId, profileId: stringValue(profile.id), returnTo })}>{label}</Link>
                    : label}</ListRow>;
                }} />
            </Section>
          </>;
        }}
      </AsyncBoundary>
    </section>
  );
}

function PluginPackagePanel(props: { activation?: PluginStoreRuntimeActivationSummary | undefined; canManage: boolean; management: boolean; completeCatalog: boolean; names: Map<string, string>; plugin: JsonRecord; detail: JsonRecord; onChanged: () => void; openDetails?: boolean }): ReactElement {
  const { toast, dialogs } = useFeedback();
  const pluginId = stringValue(props.plugin.pluginId);
  const notice = props.activation?.consumers.some(row => row.liveReload)
    ? 'Plugin requests may wait briefly while WhatsApp stays connected.' : 'Affected bots may restart.';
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
        toast.warning(`Removal pending. Waiting for ${consumers} ${consumers === 1 ? 'runtime' : 'runtimes'} and ${accounts} ${accounts === 1 ? 'account' : 'accounts'} to finish cleanup.`);
      } else {
        toast.success(success);
      }
      props.onChanged();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  const [params, setParams] = useSearchParams();
  const openManagement = () => {
    const next = new URLSearchParams(params);
    next.set('view', 'installed');
    next.set('returnTo', waapsPath + '?' + params);
    setParams(next);
  };
  const purge = props.plugin.removalPending === true ? props.plugin.removalPurgeData === true : purgeData;
  const remove = () => dialogs.confirm({
    title: props.plugin.removalPending === true ? 'Continue Removal?' : 'Remove ' + pluginTitle(props.plugin) + '?',
    content: props.plugin.removalPending === true
      ? `Check whether ${pluginId} has drained and finalize its removal?`
      : `${notice} ${forceRemove ? 'This disables the plugin and its dependents in affected Bot Profiles. ' : ''}${purge ? 'Plugin data will be permanently deleted.' : 'Plugin data will be kept.'}`,
    confirm: { label: 'Remove', destructive: true, onPress: () => run('/api/v1/plugins/remove', {
      pluginId,
      force: forceRemove,
      purgeData: purge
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
  const databases = asArray(props.detail.databases);
  const commands = asArray(props.plugin.commands).map(String);
  const dangerous = stringList(safety.dangerousActions ?? props.plugin.dangerousActions);
  const permissions = stringList(safety.requiredPermissions ?? props.plugin.requiredPermissions);
  const version = stringValue(props.plugin.installedVersion ?? props.plugin.latestCompatibleVersion ?? props.plugin.latestVersion);
  const installBlocked = Boolean(props.plugin.removalPending) || props.plugin.installed === true || props.plugin.compatible === false || Boolean(props.plugin.installBlockedReason);
  const trust = stringValue(safety.trustLevel ?? props.plugin.installedTrustLevel ?? props.plugin.trust);
  return (
    <div className="plugin-product">
      <section className="plugin-get" aria-label="Get this plugin">
        <div className="plugin-get-status">
          {props.plugin.removalPending ? <span className="pref-warning">Removal pending</span>
            : props.plugin.installationStatus === 'FAILED' ? <span className="pref-error">Installation failed</span>
            : props.plugin.supersededBy ? <span>Replaced by {stringValue(props.plugin.replacementName, stringValue(props.plugin.supersededBy))}</span>
            : props.plugin.installed ? <span><CheckCircle2 size={16} aria-hidden="true" /> Installed{version && ' · version ' + version}</span>
              : <span>Not installed{version && ' · version ' + version}{props.plugin.compatible === false ? ' · not compatible with this WAAP' : ''}</span>}
          {pluginSource(props.plugin) && <span>{pluginSource(props.plugin)}</span>}
          {props.plugin.installBlockedReason ? <span className="plugin-get-blocked">{stringValue(props.plugin.installBlockedReason)}</span> : null}
          {props.plugin.compatible === false && props.plugin.installed ? <span className="plugin-get-blocked">Not compatible with this WAAP version.</span> : null}
        </div>
        <div className="plugin-get-actions">
          {!props.management && props.plugin.installed && props.canManage
            ? <Button onClick={openManagement}>Manage</Button>
            : !props.management && !props.plugin.supersededBy && !props.plugin.installed
              ? <Button variant="primary" disabled={installBlocked} onClick={() => dialogs.confirm({
                  title: 'Install ' + pluginTitle(props.plugin) + '?',
                  content: 'Installation grants the declared permissions. ' + notice,
                  confirm: { label: 'Install', onPress: () => run('/api/v1/plugins/install', { pluginId }, 'Plugin installed.') },
                })}>Install</Button>
              : null}
          {props.management && <>
            {props.plugin.updateAvailable === true && !props.plugin.removalPending && <Button variant="primary"
              onClick={() => dialogs.confirm({
                title: 'Update ' + pluginTitle(props.plugin) + '?', content: notice,
                confirm: { label: 'Update', onPress: () => run('/api/v1/plugins/update', { pluginId }, 'Plugin updated.') },
              })}>Update to {stringValue(props.plugin.latestCompatibleVersion, 'latest')}</Button>}
            <Button onClick={() => void run('/api/v1/plugins/verify', { pluginId }, 'Plugin verified.')}>Verify</Button>
            <Button aria-label="Manage Plugin…" onClick={() => setManageOpen(true)}>Manage Plugin…</Button>
          </>}
        </div>
      </section>
      {props.activation?.consumers.filter(row => row.running && row.versions).map(row =>
        <BodyText key={row.consumerKey} type="secondary">{row.label} · Loaded {row.versions?.[pluginId] ?? 'none'} · Requested {props.plugin.removalPending ? 'removal' : stringValue(props.plugin.installedVersion, 'none')}</BodyText>)}
      {commands.length ? <Section boxed title="What It Adds">
        <p className="plugin-about-text">{commands.length === 1 ? 'One command: ' : `${commands.length} commands: `}{commands.map((command, index) =>
          <span key={command}>{index ? ', ' : ''}<code>{command}</code></span>)}.</p>
      </Section> : null}
      <Section boxed title="What It May Do">
        <p className="plugin-about-text">
          {trust ? <>Trust level <strong>{trustLabels[trust] ?? trust.toLowerCase()}</strong>. </> : null}
          {permissions.length ? <>It asks for {permissions.join(', ')}. </> : 'It asks for no special permissions. '}
          {dangerous.length ? <span className="plugin-about-warning">It can {dangerous.join(', ')}.</span> : null}
        </p>
      </Section>
      <Section boxed title="Works With">
        {Array.isArray(props.detail.updateDependencyStatus)
          ? <>
              <p className="plugin-about-text">Now (version {stringValue(props.plugin.installedVersion)}):</p>
              <PluginRelationshipList completeCatalog={props.completeCatalog} dependencies={props.detail.dependencyStatus} integrations={props.detail.integrationStatus} names={props.names} />
              <p className="plugin-about-text">After the update to {stringValue(props.plugin.latestCompatibleVersion)}:</p>
              <PluginRelationshipList completeCatalog={props.completeCatalog} dependencies={props.detail.updateDependencyStatus} integrations={props.detail.updateIntegrationStatus} names={props.names} />
            </>
          : <PluginRelationshipList completeCatalog={props.completeCatalog} dependencies={props.detail.dependencyStatus} integrations={props.detail.integrationStatus} names={props.names} />}
      </Section>
      {props.management && manageOpen ? <DialogPanel title="Manage Plugin" open onDismiss={() => { setManageOpen(false); setForceRemove(false); setPurgeData(props.plugin.removalPurgeData === true); }}>
        <div className="plugin-more-body">
          <label className="plugin-more-row"><span>Trust level</span>
            <ComboBox value={trustLevel} style={{ minWidth: 160 }} options={TRUST_LEVELS.map((value) => ({ value, label: trustLabels[value] ?? value }))} onChange={setTrustLevel} />
            <Button onClick={() => void run('/api/v1/plugins/trust', { pluginId, trustLevel }, 'Plugin trust saved.')}>Set Trust</Button></label>
          <div className="plugin-more-row plugin-more-remove">
            <Checkbox checked={forceRemove} onChange={(event) => setForceRemove(event.target.checked)}>Also disable this plugin and its dependents in Bot Profiles</Checkbox>
            <Checkbox checked={purgeData} onChange={(event) => setPurgeData(event.target.checked)}>Purge Data</Checkbox>
            <Button destructive icon={<Trash2 size={15} />} onClick={remove}>Remove…</Button>
          </div>
        </div>
      </DialogPanel> : null}
      <details className="pref-expander" open={props.openDetails || undefined}>
        <summary>Technical Details</summary>
        <dl className="plugin-facts">
          <div><dt>Plugin ID</dt><dd><code>{pluginId}</code></dd></div>
          <div><dt>Author</dt><dd><PluginAuthorLine plugin={props.plugin} linked bare /></dd></div>
          <div><dt>Checksum</dt><dd>{(safety.hasChecksum ?? props.plugin.hasChecksum) ? 'Present' : 'Missing'}</dd></div>
          {props.plugin.installed ? <>
            <div><dt>Last verified</dt><dd>{stringValue(props.plugin.lastVerifiedAt, 'Not recently verified')}</dd></div>
            {skipped.length > 0 && <div><dt>Runtime</dt><dd>Skipped at start</dd></div>}
            <div><dt>Bot Profiles using it</dt><dd>{asArray(props.detail.enabledScopes).length}</dd></div>
            <div><dt>Core API</dt><dd>{stringValue(props.detail.coreApiVersion)}</dd></div>
          </> : null}
        </dl>
        {props.plugin.installed === true && skipped.length > 0 && <div><ResourceList rows={skipped} /></div>}
        {props.plugin.installed === true && databases.length > 0 && <div><ResourceList rows={databases} /></div>}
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
