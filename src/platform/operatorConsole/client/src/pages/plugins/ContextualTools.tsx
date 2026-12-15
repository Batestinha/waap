import { PageStatus, useHeaderSlot } from '../../layout/HeaderSlots';
import { PageChrome } from '../../components/PageSearch';
import { PluginAttribution, PluginContribution } from '../../components/PluginContribution';
import { pluginPageOwner } from '../../app/pluginPageOwner';
import { ProfilePicker } from '../../components/ProfilePicker';
import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Button, Empty, Modal, Select, SkinLabel, Space, Tabs, Typography } from '@m3/ui';
import { Navigate, Link, useLocation, useSearchParams } from 'react-router-dom';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { withQueryParams } from '../../api/client';
import { OperatorControlBuilderHost } from '../../builders/OperatorControlBuilderHost';
import { EntityRow, Section, SettingRow } from '../../components/modern';
import { AsyncBoundary } from '../../components/AsyncState';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { ControlValueResponse, OperatorConsolePageDescriptor } from '../../types';
import type { ConsoleToolTarget } from '../../../../../../../packages/plugin-sdk/src/operator-console-tools';

function toolPages(props: Pick<RoutedPageProps, 'manifest'>): OperatorConsolePageDescriptor[] {
  return props.manifest.modules.flatMap(module => module.pages).filter(page => page.renderer === 'pluginTool');
}

type ToolProfile = { pluginInstances?: Array<{ pluginId: string; enabled: boolean }>; enabledToolPlugins?: string[] };
const enabledTool = (profile: ToolProfile | null, pluginId: string) => profile?.enabledToolPlugins?.includes(pluginId)
  ?? profile?.pluginInstances?.some(instance => instance.enabled && instance.pluginId === pluginId);

export function ContextualTools(props: Pick<RoutedPageProps, 'manifest' | 'refreshKey' | 'onAuthLost'> & {
  label?: string; target: ConsoleToolTarget; targetId: string; runtimeBindingId: string; scopeId: string;
}): ReactElement | null {
  const location = useLocation();
  const candidates = toolPages(props).filter(page => asArray(page.rendererOptions?.targets).includes(props.target));
  const scope = useOptionalPageData<ToolProfile>(
    candidates.length && props.scopeId && props.runtimeBindingId ? withQueryParams('/api/v1/scopes/detail', { scopeId: props.scopeId, runtimeBindingId: props.runtimeBindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const links = candidates.filter(page => enabledTool(scope.data, stringValue(page.rendererOptions?.pluginId)));
  if (!links.length) return null;
  return <section aria-label={props.label ?? 'Tools'}><Typography.Title level={5}>{props.label ?? 'Tools'}</Typography.Title>
    <Space wrap>{links.map(page => {
      const owner = pluginPageOwner(props.manifest, page);
      return <Link key={page.id} className="plugin-frame plugin-tool-link" to={withQueryParams(page.path, {
        target: props.target, targetId: props.targetId, scopeId: props.scopeId, runtimeBindingId: props.runtimeBindingId,
        returnTo: location.pathname + location.search
      })}>{page.title}{owner && <PluginAttribution name={owner} />}</Link>;
    })}</Space>
  </section>;
}

const targetLabels: Record<ConsoleToolTarget, string> = {
  account: 'Account', person: 'Person', group: 'Group', community: 'Community', profile: 'Bot Profile', installation: 'Installation'
};

export function PluginToolsPicker(props: RoutedPageProps & {
  pages: OperatorConsolePageDescriptor[]; pluginId: string; scopeId: string; runtimeBindingId: string; profileName: string;
}) {
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get('targetSearch') ?? '');
  const [query, setQuery] = useState(search);
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [search]);
  const page = props.pages.find(item => item.id === params.get('tool')) ?? props.pages[0]!;
  const kinds = asArray(page.rendererOptions?.targets).filter((value): value is ConsoleToolTarget =>
    typeof value === 'string' && Object.hasOwn(targetLabels, value));
  const target = kinds.find(kind => kind === params.get('target')) ?? kinds[0]!;
  const toolId = stringValue(page.rendererOptions?.toolId);
  const choices = useOptionalPageData<Array<{ id: string; label: string }>>(withQueryParams(
    `/api/v1/operator-console/plugins/${encodeURIComponent(props.pluginId)}/tools/${encodeURIComponent(toolId)}/targets`,
    { runtimeBindingId: props.runtimeBindingId, scopeId: props.scopeId, target, search: query }), props.refreshKey, props.onAuthLost);
  const [pickedContext, setPickedContext] = useState<{ person: string; id: string }>();
  const single = ['account','installation','profile'].includes(target);
  const option = choices.data?.find(row => row.id === params.get('targetId')) ?? (single ? choices.data?.[0] : undefined);
  const person = target === 'person' ? option?.id : undefined;
  const personContexts = useOptionalPageData<Array<{ id: string; label: string }>>(person ? withQueryParams(
    `/api/v1/operator-console/plugins/${encodeURIComponent(props.pluginId)}/tools/${encodeURIComponent(toolId)}/targets`,
    { runtimeBindingId: props.runtimeBindingId, scopeId: props.scopeId, target, person }) : null, props.refreshKey, props.onAuthLost);
  const selectedContext = personContexts.data?.find(row => pickedContext?.person === person && row.id === pickedContext?.id)
    ?? (personContexts.data?.length === 1 ? personContexts.data[0] : undefined);
  const bot = props.runtimeContext.state?.bots.find(bot => bot.runtimeBindingId === props.runtimeBindingId);
  const targetName = (label: string) => target === 'profile' ? props.profileName : target === 'account'
    ? bot?.whatsAppAccountDisplayName || bot?.label || label : target === 'installation' ? 'Installation' : label;
  function change(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (key === 'tool') next.delete('target');
    next.delete('targetId');
    next.set(key, value);
    if (key === 'targetId') next.set('targetSearch', query);
    else { next.delete('targetSearch'); setSearch(''); setQuery(''); }
    setParams(next, { replace: true });
  }
  return <Space direction="vertical" className="full-width">
    {props.pages.length === 1 ? <span>Tool · <strong>{page.title}</strong></span> :
    <Select showSearch optionFilterProp="label" aria-label="Plugin tool" value={page.id} options={props.pages.map(tool => ({ value: tool.id, label: tool.title }))}
      onChange={id => change('tool', id)} />}
    {kinds.length === 1 ? <span>Target type · {targetLabels[target]}</span> :
    <Select aria-label="Target type" value={target} options={kinds.map(kind => ({ value: kind, label: targetLabels[kind] }))}
      onChange={kind => change('target', kind)} />}
    {single && option ? <strong>{targetName(option.label)}</strong> : <Select<string> aria-label={targetLabels[target]} placeholder={`Choose a ${targetLabels[target].toLowerCase()}`}
      showSearch={!single} filterOption={false} onSearch={setSearch} loading={choices.loading} value={option?.id ?? null}
      options={choices.data?.map(row => ({ value: row.id, label: targetName(row.label) })) ?? []}
      onChange={id => change('targetId', id)} />}
    {choices.error && <Alert showIcon type="error" message={choices.error} />}
    {personContexts.error ? <Alert showIcon type="error" message={personContexts.error} /> : null}
    {personContexts.data?.length === 0 && person ? <Typography.Text type="secondary">This person has no context in this Bot Profile.</Typography.Text> : null}
    {person && (personContexts.data?.length ?? 0) > 1 ? <Select aria-label="Community context" placeholder="Choose a community context"
      value={selectedContext?.id ?? null} showSearch optionFilterProp="label" options={personContexts.data?.map(row => ({ value: row.id, label: row.label })) ?? []}
      onChange={id => setPickedContext({ person, id })} /> : null}
    {option && (!person || selectedContext) && <Link to={withQueryParams(page.path, { scopeId: props.scopeId, runtimeBindingId: props.runtimeBindingId,
      target, targetId: option.id, contextKey: selectedContext?.id, targetLabel: targetName(option.label), returnTo: location.pathname + location.search })}>Open {page.title}</Link>}
  </Space>;
}

export function PluginToolPage(props: RoutedPageProps): ReactElement {
  const [params, setParams] = useSearchParams();
  const scopeId = params.get('scopeId') ?? '';
  const runtimeBindingId = params.get('runtimeBindingId') ?? '';
  const target = params.get('target') ?? '';
  const targetId = params.get('targetId') ?? '';
  const contextKey = params.get('contextKey') ?? '';
  const options = props.page.rendererOptions;
  const pluginId = stringValue(options?.pluginId);
  const valid = Boolean(scopeId && runtimeBindingId && targetId && asArray(options?.targets).includes(target));
  const enabled = useOptionalPageData<ToolProfile>(valid
    ? withQueryParams('/api/v1/scopes/detail', { scopeId, runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const active = enabledTool(enabled.data, pluginId);
  const controls = useOptionalPageData<{ controls: ControlValueResponse[] }>(active
    ? withQueryParams('/api/v1/operator-console/controls', { scopeId, runtimeBindingId, pluginId }) : null, props.refreshKey, props.onAuthLost);
  // Preserve profile/installation tools and explicitly selected specialist panels.
  const chats = props.manifest.modules.flatMap(module => module.pages).find(page => page.renderer === 'conversations');
  const locations = asArray(options?.chatLocations).map(asRecord);
  const location = locations.find(slot => asArray(slot.targets).includes(target)
    && (!params.get('panel') || asArray(slot.controlIds).includes(params.get('panel'))));
  if (active && location && chats && target !== 'person' && !(location.placement === 'requests' && target === 'community')) {
    const placement = stringValue(location.placement);
    const info = placement === 'requests' ? 'members' : placement === 'media' && target === 'group' ? 'chat-settings' : placement;
    return <Navigate replace to={withQueryParams(chats.path, { as: runtimeBindingId, runtimeBindingId, chatId: targetId,
      panel: 'settings', info, pluginSection: stringValue(location.title),
      linkedPlugin: pluginId, linkedTool: stringValue(options?.toolId), linkedPlacement: placement })} />;
  }
  return <Space direction="vertical" className="full-width">
    {valid && <Space wrap>
      <span>Bot Profile · {stringValue(asRecord(enabled.data).name, 'Loading profile…')}</span>
      <span>{targetLabels[target as ConsoleToolTarget]} · {params.get('targetLabel') || targetId}</span>
    </Space>}
    {!valid ? <Alert type="info" message="Open this tool from its account, profile or chat." /> : <AsyncBoundary state={enabled}>{() => active
      ? <AsyncBoundary state={controls}>{data => {
        const panels = asArray(options?.controlIds).flatMap(id => data.controls.filter(control => control.descriptor.id === id));
        if (!panels.length) return <Empty description="This plugin has no available panels." />;
        const tab = params.get('panel');
        return <Tabs activeKey={panels.find(panel => panel.descriptor.id === tab)?.descriptor.id ?? panels[0]!.descriptor.id}
          onChange={id => { const next = new URLSearchParams(params); next.set('panel', id); setParams(next); }}
          items={panels.map(panel => ({ key: panel.descriptor.id, label: panel.descriptor.label,
            children: <OperatorControlBuilderHost context={{ pluginId, scopeId, runtimeBindingId, target, targetId, contextKey, consoleTool: options?.toolId }}
              config={{}} controls={data.controls} builderControls={[panel]} refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost} onChanged={controls.reload} onConfigSaved={() => { throw new Error('Use plugin settings to edit configuration.'); }} />
          }))} />;
      }}</AsyncBoundary> : <Empty description="This plugin is disabled in this profile." />}</AsyncBoundary>}
  </Space>;
}

export function WorkQueuesPage(props: RoutedPageProps): ReactElement {
  const statusBar = useHeaderSlot('status');
  const [params, setParams] = useSearchParams();
  const [profilePickerOpen, setProfilePickerOpen] = useState(false);
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const choices = asArray(scopes.data).map(asRecord).filter(row => row.kind !== 'GLOBAL');
  const requestedScope = params.get('scopeId');
  const scopeId = requestedScope && choices.some(row => row.id === requestedScope) ? requestedScope : stringValue(choices[0]?.id);
  const profile = useOptionalPageData<ToolProfile>(
    scopeId && runtimeBindingId ? withQueryParams('/api/v1/scopes/detail', { scopeId, runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const queues = toolPages(props).filter(page => enabledTool(profile.data, stringValue(page.rendererOptions?.pluginId)))
    .flatMap(page => asArray(page.rendererOptions?.queues).map(asRecord).map(queue => ({ page, queue })));
  if (!runtimeBindingId) return <Empty description="Choose an account with a linked runtime to view its queues." />;
  if (scopes.error) return <Alert type="error" showIcon message="Unable to load Bot Profiles" description={scopes.error} />;
  if (scopes.data && !choices.length) return <Empty description="This account has no Bot Profiles." />;
  return <div className="m-page m-page-narrow work-queues">
    {requestedScope && scopeId && requestedScope !== scopeId && <Alert showIcon type="warning"
      message={`Requested profile unavailable. Showing ${stringValue(choices[0]?.name, 'the first available profile')}.`} />}
    <PageChrome actions={<Button type="text" onClick={() => setProfilePickerOpen(true)} aria-label="Choose a Bot Profile">
      <span className="queue-profile-name">{stringValue(choices.find(row => row.id === scopeId)?.name, 'Bot Profile')}</span>
    </Button>} />
    {profilePickerOpen && <Modal title="Choose a Bot Profile" open footer={null} onCancel={() => setProfilePickerOpen(false)}>
      <ProfilePicker aria-label="Bot Profile" loading={scopes.loading} {...(scopeId ? { value: scopeId } : {})} placeholder="Choose a Bot Profile"
        options={choices.map(row => ({ value: stringValue(row.id), label: stringValue(row.name) }))}
        onChange={(id: string) => {
          const next = new URLSearchParams(params);
          next.set('scopeId', id);
          setParams(next);
          setProfilePickerOpen(false);
        }} />
    </Modal>}
    {statusBar && scopeId && <PageStatus>{stringValue(choices.find(row => row.id === scopeId)?.name)} · {queues.length} work queues</PageStatus>}
    {profile.error ? <Alert type="error" showIcon message="Unable to load this profile’s queues" description={profile.error} /> : null}
    {queues.map(({page, queue}) => <WorkQueue key={page.id + stringValue(queue.id)} {...props} tool={page}
      scopeId={scopeId} runtimeBindingId={runtimeBindingId} label={stringValue(queue.label)} operation={stringValue(queue.stateOperation)} />)}
    {profile.data && !queues.length ? <Empty description="No enabled plugin declares a work queue in this profile." /> : null}
  </div>;
}

function WorkQueue(props: RoutedPageProps & { tool: OperatorConsolePageDescriptor; scopeId: string; runtimeBindingId: string; label: string; operation: string }) {
  const location = useLocation();
  const pluginId = stringValue(props.tool.rendererOptions?.pluginId);
  const state = useOptionalPageData<{ items: Array<{ id: string; label: string; target: string; targetId: string }> }>(
    withQueryParams(`/api/v1/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(props.scopeId)}/operations/${encodeURIComponent(props.operation)}`, { runtimeBindingId: props.runtimeBindingId }),
    props.refreshKey, props.onAuthLost);
  const owner = pluginPageOwner(props.manifest, props.tool);
  return <AsyncBoundary state={state}>{data => {
    const items = asArray(data.items).map(asRecord).filter(item => typeof item.id === 'string' && typeof item.label === 'string' && typeof item.targetId === 'string'
      && asArray(props.tool.rendererOptions?.targets).includes(item.target));
    if (!items.length) return <details className="work-queue-quiet">
      <summary><SkinLabel>{props.label}</SkinLabel> · No pending work</summary>
      {owner ? <Typography.Text type="secondary">From {owner}</Typography.Text> : null}
    </details>;
    const itemRow = (item: ReturnType<typeof asRecord>) => <EntityRow key={stringValue(item.id)} title={stringValue(item.label)}
      to={withQueryParams(props.tool.path, {
        scopeId: props.scopeId, runtimeBindingId: props.runtimeBindingId, target: stringValue(item.target), targetId: stringValue(item.targetId),
        returnTo: location.pathname + location.search
      })} />;
    return <Section title={props.label} description={`${items.length} waiting${owner ? ` · From ${owner}` : ''}`} flush>
      <div className="m-list work-queue-items">{itemRow(items[0]!)}</div>
      {items.length > 1 ? <details>
        <summary><SkinLabel>More pending work</SkinLabel> ({items.length - 1})</summary>
        <div className="m-list work-queue-items">{items.slice(1).map(itemRow)}</div>
      </details> : null}
    </Section>;
  }}</AsyncBoundary>;
}
