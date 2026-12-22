import { WorkspaceTabs } from '../../components/WorkspaceTabs';
import { taskDestination } from '../../../../chatSurfacesContract';
import { PageChrome } from '../../components/PageSearch';
import { PluginAttribution } from '../../components/PluginContribution';
import { pluginPageOwner } from '../../app/pluginPageOwner';
import { ProfilePicker } from '../../components/ProfilePicker';
import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Button, Empty, DialogPanel, ComboBox, Space, BodyText, Heading } from '#ui';
import { Navigate, Link, useLocation, useSearchParams } from 'react-router-dom';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { withQueryParams } from '../../api/client';
import { OperatorControlBuilderHost } from '../../builders/OperatorControlBuilderHost';
import { EntityRow, Section } from '../../components/modern';
import { AsyncBoundary } from '../../components/AsyncState';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { ControlValueResponse, OperatorConsolePageDescriptor } from '../../types';
import type { ConsoleExtensionTarget } from '../../../../../../../packages/plugin-sdk/src/console-extensions';

function contextualExtensionPages(props: Pick<RoutedPageProps, 'manifest'>): OperatorConsolePageDescriptor[] {
  return props.manifest.modules.flatMap(module => module.pages).filter(page => (page.renderer === 'pluginExtension' || page.renderer === 'pluginTool') && page.rendererOptions?.installationExtension !== true);
}

type ExtensionProfile = { pluginInstances?: Array<{ pluginId: string; enabled: boolean }>; enabledToolPlugins?: string[] };
const enabledExtension = (profile: ExtensionProfile | null, pluginId: string) => profile?.enabledToolPlugins?.includes(pluginId)
  ?? profile?.pluginInstances?.some(instance => instance.enabled && instance.pluginId === pluginId);

export function ContextualExtensions(props: Pick<RoutedPageProps, 'manifest' | 'refreshKey' | 'onAuthLost'> & {
  label?: string; target: ConsoleExtensionTarget; targetId: string; runtimeBindingId: string; profileId: string;
}): ReactElement | null {
  const location = useLocation();
  const candidates = contextualExtensionPages(props).filter(page => asArray(page.rendererOptions?.targets).includes(props.target));
  const scope = useOptionalPageData<ExtensionProfile>(
    candidates.length && props.profileId && props.runtimeBindingId ? withQueryParams('/api/v1/scopes/detail', { profileId: props.profileId, runtimeBindingId: props.runtimeBindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const links = candidates.filter(page => enabledExtension(scope.data, stringValue(page.rendererOptions?.pluginId)));
  if (!links.length) return null;
  return <section aria-label={props.label ?? 'Extensions'}><Heading level={5}>{props.label ?? 'Extensions'}</Heading>
    <Space wrap>{links.map(page => {
      const owner = pluginPageOwner(props.manifest, page);
      return <Link key={page.id} className="plugin-frame console-extension-link" to={withQueryParams(page.path, {
        target: props.target, targetId: props.targetId, profileId: props.profileId, runtimeBindingId: props.runtimeBindingId,
        returnTo: location.pathname + location.search
      })}>{page.title}{owner && <PluginAttribution name={owner} />}</Link>;
    })}</Space>
  </section>;
}

const targetLabels: Record<ConsoleExtensionTarget, string> = {
  account: 'Account', person: 'Person', group: 'Group', community: 'Community', profile: 'Bot Profile', installation: 'Installation'
};

export function ConsoleExtensionPicker(props: RoutedPageProps & {
  inlinePanel?: { panel: ControlValueResponse; controls: ControlValueResponse[] };
  pages: OperatorConsolePageDescriptor[]; pluginId: string; profileId: string; runtimeBindingId: string; profileName: string;
}) {
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  // Each settings panel owns its selection. A selection in one editor must never
  // retarget a different editor or inherit a target from a link to another tab.
  const [selection, setSelection] = useState<URLSearchParams>(() => new URLSearchParams());
  const current = props.inlinePanel ? selection : params;
  const [search, setSearch] = useState(current.get('targetSearch') ?? '');
  const [query, setQuery] = useState(search);
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [search]);
  const selectedPage = props.pages.find(item => item.id === (current.get('extension') ?? current.get('tool'))) ?? props.pages[0]!;
  const candidates = props.inlinePanel ? props.pages : [selectedPage];
  const kinds = [...new Set(candidates.flatMap(item => asArray(item.rendererOptions?.targets)).filter((value): value is ConsoleExtensionTarget =>
    typeof value === 'string' && Object.hasOwn(targetLabels, value)))];
  const target = kinds.find(kind => kind === current.get('target')) ?? kinds[0]!;
  const page = candidates.find(item => asArray(item.rendererOptions?.targets).includes(target)) ?? selectedPage;
  const extensionId = stringValue(page.rendererOptions?.extensionId ?? page.rendererOptions?.toolId);
  const choices = useOptionalPageData<Array<{ id: string; label: string }>>(withQueryParams(
    `/api/v1/operator-console/plugins/${encodeURIComponent(props.pluginId)}/extensions/${encodeURIComponent(extensionId)}/targets`,
    { runtimeBindingId: props.runtimeBindingId, profileId: props.profileId, target, search: query }), props.refreshKey, props.onAuthLost);
  const targetContext = JSON.stringify([props.pluginId, props.runtimeBindingId, props.profileId, extensionId, target]);
  const [pickedTarget, setPickedTarget] = useState<{ context: string; option: { id: string; label: string } }>();
  const [pickedContext, setPickedContext] = useState<{ person: string; id: string }>();
  const single = ['account','installation','profile'].includes(target);
  const targetId = current.get('targetId');
  // The searchable select can refresh its options after a pick. Keep the editor mounted for that verified target.
  const selectedTarget = !choices.error && pickedTarget?.context === targetContext && pickedTarget.option.id === targetId
    ? pickedTarget.option : undefined;
  const option = choices.data?.find(row => row.id === targetId) ?? (single ? choices.data?.[0] : selectedTarget);
  const person = target === 'person' ? option?.id : undefined;
  const personContexts = useOptionalPageData<Array<{ id: string; label: string }>>(person ? withQueryParams(
    `/api/v1/operator-console/plugins/${encodeURIComponent(props.pluginId)}/extensions/${encodeURIComponent(extensionId)}/targets`,
    { runtimeBindingId: props.runtimeBindingId, profileId: props.profileId, target, person }) : null, props.refreshKey, props.onAuthLost);
  const selectedContext = personContexts.data?.find(row => pickedContext?.person === person && row.id === pickedContext?.id)
    ?? (personContexts.data?.length === 1 ? personContexts.data[0] : undefined);
  const bot = props.runtimeContext.state?.bots.find(bot => bot.runtimeBindingId === props.runtimeBindingId);
  const targetName = (label: string) => target === 'profile' ? props.profileName : target === 'account'
    ? bot?.whatsAppAccountDisplayName || bot?.label || label : target === 'installation' ? 'Installation' : label;
  function change(key: string, value: string) {
    const next = new URLSearchParams(current);
    const picked = key === 'targetId' ? choices.data?.find(row => row.id === value) : undefined;
    setPickedTarget(picked ? { context: targetContext, option: picked } : undefined);
    setPickedContext(undefined);
    if (key === 'extension') { next.delete('tool'); next.delete('target'); }
    next.delete('targetId');
    next.set(key, value);
    if (key === 'targetId') next.set('targetSearch', query);
    else { next.delete('targetSearch'); setSearch(''); setQuery(''); }
    if (props.inlinePanel) setSelection(next);
    else setParams(next, { replace: true });
  }
  const ready = option && (!person || selectedContext);
  // A profile-first settings panel is already scoped by the workspace's Bot Profile.
  const profileHome = props.inlinePanel && kinds[0] === 'profile' && target === 'profile'
    && kinds.every(kind => kind === 'profile' || kind === 'group' || kind === 'community');
  return <Space direction="vertical" className="full-width">
    {props.inlinePanel ? (!ready && <Heading level={5}>{props.inlinePanel.panel.descriptor.label}</Heading>) : props.pages.length === 1 ? <span>Extension · <strong>{page.title}</strong></span> :
    <ComboBox searchable searchField="label" aria-label="Console extension" value={page.id} options={props.pages.map(tool => ({ value: tool.id, label: tool.title }))}
      onChange={id => change('extension', id)} />}
    {profileHome ? null : kinds.length === 1 ? <span>Target type · {targetLabels[target]}</span> :
    <ComboBox aria-label="Target type" value={target} options={kinds.map(kind => ({ value: kind, label: targetLabels[kind] }))}
      onChange={kind => change('target', kind)} />}
    {profileHome ? null : single && option ? <strong>{targetName(option.label)}</strong> : <ComboBox<string> aria-label={targetLabels[target]} placeholder={`Choose a ${targetLabels[target].toLowerCase()}`}
      searchable={!single} filter={false} onQueryChange={setSearch} loading={choices.loading} value={option?.id ?? null}
      options={choices.data?.map(row => ({ value: row.id, label: targetName(row.label) })) ?? []}
      onChange={id => change('targetId', id)} />}
    {choices.error && <Alert withIcon tone="error" title={choices.error} />}
    {!choices.loading && choices.data?.length === 0 && !query &&
      <BodyText type="secondary">No matching targets are available in this Bot Profile.</BodyText>}
    {personContexts.error ? <Alert withIcon tone="error" title={personContexts.error} /> : null}
    {personContexts.data?.length === 0 && person ? <BodyText type="secondary">This person has no context in this Bot Profile.</BodyText> : null}
    {person && (personContexts.data?.length ?? 0) > 1 ? <ComboBox aria-label="Community context" placeholder="Choose a community context"
      value={selectedContext?.id ?? null} searchable searchField="label" options={personContexts.data?.map(row => ({ value: row.id, label: row.label })) ?? []}
      onChange={id => setPickedContext({ person, id })} /> : null}
    {ready && option && (props.inlinePanel
      ? <WorkspacePanel key={JSON.stringify([extensionId, target, option.id, selectedContext?.id])}
          {...props.inlinePanel} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
          context={{ pluginId: props.pluginId, runtimeBindingId: props.runtimeBindingId, profileId: props.profileId,
            consoleExtension: extensionId, target, targetId: option.id, contextKey: selectedContext?.id }} />
      : <Link to={withQueryParams(page.path, { profileId: props.profileId, runtimeBindingId: props.runtimeBindingId,
      target, targetId: option.id, contextKey: selectedContext?.id, targetLabel: targetName(option.label), returnTo: location.pathname + location.search })}>Open {page.title}</Link>)}
  </Space>;
}

function WorkspacePanel(props: {
  context: Record<string, unknown>; panel: ControlValueResponse; controls: ControlValueResponse[];
  refreshKey: number; onAuthLost: () => void;
}) {
  const [revision, setRevision] = useState(0);
  return <OperatorControlBuilderHost context={props.context} config={{}} controls={props.controls} builderControls={[props.panel]}
    refreshKey={props.refreshKey + revision} onAuthLost={props.onAuthLost} onChanged={() => setRevision(value => value + 1)}
    onConfigSaved={() => { throw new Error('Extension panels must use their declared operations.'); }} />;
}

export function PluginExtensionPage(props: RoutedPageProps): ReactElement {
  return props.page.rendererOptions?.installationExtension === true
    ? <InstallationExtensionPage {...props} />
    : <ContextualExtensionPage {...props} />;
}

export function InstallationExtensionPage(props: RoutedPageProps & { onlyIds?: readonly string[] }): ReactElement {
  const pluginId = stringValue(props.page.rendererOptions?.pluginId);
  const extensionId = stringValue(props.page.rendererOptions?.extensionId);
  const controls = useOptionalPageData<{ controls: ControlValueResponse[] }>(
    props.page.apiPath, props.refreshKey, props.onAuthLost);
  return <div className="m-page">
    <AsyncBoundary state={controls}>{data => data.controls.filter(panel => !props.onlyIds || props.onlyIds.includes(panel.descriptor.id)).map(panel => <OperatorControlBuilderHost
      key={panel.descriptor.id}
      context={{ pluginId, profileId: 'installation', target: 'installation', targetId: 'installation', consoleExtension: extensionId }}
      config={{}} controls={data.controls} builderControls={[panel]} refreshKey={props.refreshKey}
      onAuthLost={props.onAuthLost} onChanged={controls.reload} onConfigSaved={() => { throw new Error('Use plugin settings to edit configuration.'); }}
    />)}</AsyncBoundary>
  </div>;
}

function ContextualExtensionPage(props: RoutedPageProps): ReactElement {
  const [params, setParams] = useSearchParams();
  const profileId = params.get('profileId') ?? '';
  const runtimeBindingId = params.get('runtimeBindingId') ?? '';
  const target = params.get('target') ?? '';
  const targetId = params.get('targetId') ?? '';
  const contextKey = params.get('contextKey') ?? '';
  const options = props.page.rendererOptions;
  const pluginId = stringValue(options?.pluginId);
  const valid = Boolean(profileId && runtimeBindingId && targetId && asArray(options?.targets).includes(target));
  const enabled = useOptionalPageData<ExtensionProfile>(valid
    ? withQueryParams('/api/v1/scopes/detail', { profileId, runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const active = enabledExtension(enabled.data, pluginId);
  const controls = useOptionalPageData<{ controls: ControlValueResponse[] }>(active
    ? withQueryParams('/api/v1/operator-console/controls', { profileId, runtimeBindingId, pluginId }) : null, props.refreshKey, props.onAuthLost);
  // Preserve profile/installation extensions and explicitly selected specialist panels.
  const chats = props.manifest.modules.flatMap(module => module.pages).find(page => page.renderer === 'conversations');
  const locations = asArray(options?.chatLocations).map(asRecord);
  const location = locations.find(slot => asArray(slot.targets).includes(target)
    && (!params.get('panel') || asArray(slot.controlIds).includes(params.get('panel'))));
  if (active && location && chats && target !== 'person' && !(location.placement === 'requests' && target === 'community')) {
    const placement = stringValue(location.placement);
    const info = taskDestination(stringValue(location.task) || undefined, placement, target === 'community');
    return <Navigate replace to={withQueryParams(chats.path, { as: runtimeBindingId, runtimeBindingId, chatId: targetId,
      panel: 'settings', info, pluginSection: stringValue(location.title),
      linkedPlugin: pluginId, linkedTool: stringValue(options?.extensionId ?? options?.toolId), linkedPlacement: placement, linkedPanel: stringValue(location.id) })} />;
  }
  return <Space direction="vertical" className="full-width">
    {valid && <Space wrap>
      <span>Bot Profile · {stringValue(asRecord(enabled.data).name, 'Loading profile…')}</span>
      <span>{targetLabels[target as ConsoleExtensionTarget]} · {params.get('targetLabel') || targetId}</span>
    </Space>}
    {!valid ? <Alert tone="info" title="Open this extension from its account, profile or chat." /> : <AsyncBoundary state={enabled}>{() => active
      ? <AsyncBoundary state={controls}>{data => {
        const panels = asArray(options?.controlIds).flatMap(id => data.controls.filter(control => control.descriptor.id === id));
        if (!panels.length) return <Empty description="This plugin has no available panels." />;
        const tab = params.get('panel');
        const items = panels.map(panel => ({ key: panel.descriptor.id, label: panel.descriptor.label,
          children: <OperatorControlBuilderHost context={{ pluginId, profileId, runtimeBindingId, target, targetId, contextKey, consoleExtension: options?.extensionId ?? options?.toolId }}
            config={{}} controls={data.controls} builderControls={[panel]} refreshKey={props.refreshKey}
            onAuthLost={props.onAuthLost} onChanged={controls.reload} onConfigSaved={() => { throw new Error('Use plugin settings to edit configuration.'); }} />
        }));
        if (items.length === 1) return items[0]!.children;
        return <WorkspaceTabs label="Extension section" value={items.find(item => item.key === tab)?.key ?? items[0]!.key} views={items}
          onValueChange={id => { const next = new URLSearchParams(params); next.set('panel', id); setParams(next); }} />;
      }}</AsyncBoundary> : <Empty description="This plugin is disabled in this profile." />}</AsyncBoundary>}
  </Space>;
}

export function WorkQueuesPage(props: RoutedPageProps): ReactElement {
  const [params, setParams] = useSearchParams();
  const [profilePickerOpen, setProfilePickerOpen] = useState(false);
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const choices = asArray(scopes.data).map(asRecord).filter(row => row.kind !== 'GLOBAL');
  const requestedScope = params.get('profileId');
  const profileId = requestedScope && choices.some(row => row.id === requestedScope) ? requestedScope : stringValue(choices[0]?.id);
  const profile = useOptionalPageData<ExtensionProfile>(
    profileId && runtimeBindingId ? withQueryParams('/api/v1/scopes/detail', { profileId, runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const queues = contextualExtensionPages(props).filter(page => enabledExtension(profile.data, stringValue(page.rendererOptions?.pluginId)))
    .flatMap(page => asArray(page.rendererOptions?.queues).map(asRecord).map(queue => ({ page, queue })));
  if (!runtimeBindingId) return <Empty description="Choose an account with a linked runtime to view its queues." />;
  if (scopes.error) return <Alert tone="error" withIcon title="Unable to load Bot Profiles" detail={scopes.error} />;
  if (scopes.data && !choices.length) return <Empty description="This account has no Bot Profiles." />;
  return <div className="m-page m-page-narrow work-queues">
    {requestedScope && profileId && requestedScope !== profileId && <Alert withIcon tone="warning"
      title={`Requested profile unavailable. Showing ${stringValue(choices[0]?.name, 'the first available profile')}.`} />}
    <PageChrome actions={<Button variant="text" onClick={() => setProfilePickerOpen(true)} aria-label="Choose a Bot Profile">
      <span className="queue-profile-name">{stringValue(choices.find(row => row.id === profileId)?.name, 'Bot Profile')}</span></Button>} />
    {profilePickerOpen && <DialogPanel title="Choose a Bot Profile" open onDismiss={() => setProfilePickerOpen(false)}>
      <ProfilePicker aria-label="Bot Profile" loading={scopes.loading} {...(profileId ? { value: profileId } : {})} placeholder="Choose a Bot Profile"
        options={choices.map(row => ({ value: stringValue(row.id), label: stringValue(row.name) }))}
        onChange={(id: string) => {
          const next = new URLSearchParams(params);
          next.set('profileId', id);
          setParams(next);
          setProfilePickerOpen(false);
        }} />
    </DialogPanel>}

    {profile.error ? <Alert tone="error" withIcon title="Unable to load this profile’s queues" detail={profile.error} /> : null}
    {queues.map(({page, queue}) => <WorkQueue key={page.id + stringValue(queue.id)} {...props} extension={page}
      profileId={profileId} runtimeBindingId={runtimeBindingId} label={stringValue(queue.label)} operation={stringValue(queue.stateOperation)} />)}
    {profile.data && !queues.length ? <Empty description="No enabled plugin declares a work queue in this profile." /> : null}
  </div>;
}

function WorkQueue(props: RoutedPageProps & { extension: OperatorConsolePageDescriptor; profileId: string; runtimeBindingId: string; label: string; operation: string }) {
  const location = useLocation();
  const pluginId = stringValue(props.extension.rendererOptions?.pluginId);
  const state = useOptionalPageData<{ items: Array<{ id: string; label: string; target: string; targetId: string }> }>(
    withQueryParams(`/api/v1/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(props.profileId)}/operations/${encodeURIComponent(props.operation)}`, { runtimeBindingId: props.runtimeBindingId }),
    props.refreshKey, props.onAuthLost);
  const owner = pluginPageOwner(props.manifest, props.extension);
  return <AsyncBoundary state={state}>{data => {
    const items = asArray(data.items).map(asRecord).filter(item => typeof item.id === 'string' && typeof item.label === 'string' && typeof item.targetId === 'string'
      && asArray(props.extension.rendererOptions?.targets).includes(item.target));
    if (!items.length) return <details className="work-queue-quiet">
      <summary><>{props.label}</> · No pending work</summary>
      {owner ? <BodyText type="secondary">From {owner}</BodyText> : null}
    </details>;
    const itemRow = (item: ReturnType<typeof asRecord>) => <EntityRow key={stringValue(item.id)} title={stringValue(item.label)}
      to={withQueryParams(props.extension.path, {
        profileId: props.profileId, runtimeBindingId: props.runtimeBindingId, target: stringValue(item.target), targetId: stringValue(item.targetId),
        returnTo: location.pathname + location.search
      })} />;
    return <Section title={props.label} description={`${items.length} waiting${owner ? ` · From ${owner}` : ''}`} flush>
      <div className="m-list work-queue-items">{itemRow(items[0]!)}</div>
      {items.length > 1 ? <details>
        <summary><>More pending work</> ({items.length - 1})</summary>
        <div className="m-list work-queue-items">{items.slice(1).map(itemRow)}</div>
      </details> : null}
    </Section>;
  }}</AsyncBoundary>;
}
