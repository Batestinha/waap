import type { ReactElement } from 'react';
import { Alert, Button, Empty, Select, Space, Tabs, Typography } from 'antd';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { withQueryParams } from '../../api/client';
import { OperatorControlBuilderHost } from '../../builders/OperatorControlBuilderHost';
import { AsyncBoundary } from '../../components/AsyncState';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { ControlValueResponse, OperatorConsolePageDescriptor } from '../../types';
import type { ConsoleToolTarget } from '../../../../../../../packages/plugin-sdk/src/operator-console-tools';

function toolPages(props: Pick<RoutedPageProps, 'manifest'>): OperatorConsolePageDescriptor[] {
  return props.manifest.modules.flatMap(module => module.pages).filter(page => page.renderer === 'pluginTool');
}

export function ContextualTools(props: Pick<RoutedPageProps, 'manifest' | 'refreshKey' | 'onAuthLost'> & {
  label?: string; target: ConsoleToolTarget; targetId: string; runtimeBindingId: string; scopeId: string;
}): ReactElement | null {
  const location = useLocation();
  const candidates = toolPages(props).filter(page => asArray(page.rendererOptions?.targets).includes(props.target));
  const scope = useOptionalPageData<{ pluginInstances?: Array<{ pluginId: string; enabled: boolean }> }>(
    candidates.length && props.scopeId && props.runtimeBindingId ? withQueryParams('/api/v1/scopes/detail', { scopeId: props.scopeId, runtimeBindingId: props.runtimeBindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const links = candidates.filter(page => scope.data?.pluginInstances?.some(instance => instance.enabled && instance.pluginId === page.rendererOptions?.pluginId));
  if (!links.length) return null;
  return <section aria-label={props.label ?? 'Tools'}><Typography.Title level={5}>{props.label ?? 'Tools'}</Typography.Title><Space wrap>{links.map(page =>
    <Link key={page.id} to={withQueryParams(page.path, { target: props.target, targetId: props.targetId, scopeId: props.scopeId,
      runtimeBindingId: props.runtimeBindingId, returnTo: location.pathname + location.search })}>{page.title}</Link>
  )}</Space></section>;
}

export function PluginToolPage(props: RoutedPageProps): ReactElement {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const scopeId = params.get('scopeId') ?? '';
  const runtimeBindingId = params.get('runtimeBindingId') ?? '';
  const target = params.get('target') ?? '';
  const targetId = params.get('targetId') ?? '';
  const options = props.page.rendererOptions;
  const pluginId = stringValue(options?.pluginId);
  const valid = Boolean(scopeId && runtimeBindingId && targetId && asArray(options?.targets).includes(target));
  const enabled = useOptionalPageData<{ pluginInstances?: Array<{ pluginId: string; enabled: boolean }> }>(valid
    ? withQueryParams('/api/v1/scopes/detail', { scopeId, runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const active = enabled.data?.pluginInstances?.some(instance => instance.enabled && instance.pluginId === pluginId);
  const controls = useOptionalPageData<{ controls: ControlValueResponse[] }>(active
    ? withQueryParams('/api/v1/operator-console/controls', { scopeId, runtimeBindingId, pluginId }) : null, props.refreshKey, props.onAuthLost);
  const back = params.get('returnTo') ?? '';
  const safeBack = props.manifest.modules.flatMap(module => module.pages).some(page => back.split('?')[0] === page.path);
  return <Space direction="vertical" className="full-width">
    <Button onClick={() => navigate(safeBack ? back : '/plugins/wabs')}>Back</Button>
    {!valid ? <Alert type="info" message="Open this tool from its account, profile or chat." /> : <AsyncBoundary state={enabled}>{() => active
      ? <AsyncBoundary state={controls}>{data => {
        const panels = asArray(options?.controlIds).flatMap(id => data.controls.filter(control => control.descriptor.id === id));
        if (!panels.length) return <Empty description="This plugin has no available panels." />;
        const tab = params.get('panel');
        return <Tabs activeKey={panels.find(panel => panel.descriptor.id === tab)?.descriptor.id ?? panels[0]!.descriptor.id}
          onChange={id => { const next = new URLSearchParams(params); next.set('panel', id); setParams(next); }}
          items={panels.map(panel => ({ key: panel.descriptor.id, label: panel.descriptor.label,
            children: <OperatorControlBuilderHost context={{ pluginId, scopeId, runtimeBindingId, target, targetId, consoleTool: options?.toolId }}
              config={{}} controls={data.controls} builderControls={[panel]} refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost} onChanged={controls.reload} onConfigSaved={() => { throw new Error('Use plugin settings to edit configuration.'); }} />
          }))} />;
      }}</AsyncBoundary> : <Empty description="This plugin is disabled in this profile." />}</AsyncBoundary>}
  </Space>;
}

export function WorkQueuesPage(props: RoutedPageProps): ReactElement {
  const [params, setParams] = useSearchParams();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null,
    props.refreshKey, props.onAuthLost);
  const choices = asArray(scopes.data).map(asRecord).filter(row => row.kind !== 'GLOBAL');
  const requestedScope = params.get('scopeId');
  const scopeId = requestedScope && choices.some(row => row.id === requestedScope) ? requestedScope : stringValue(choices[0]?.id);
  const profile = useOptionalPageData<{ pluginInstances?: Array<{ pluginId: string; enabled: boolean }> }>(
    scopeId && runtimeBindingId ? withQueryParams('/api/v1/scopes/detail', { scopeId, runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const queues = toolPages(props).filter(page => profile.data?.pluginInstances?.some(instance => instance.enabled && instance.pluginId === page.rendererOptions?.pluginId))
    .flatMap(page => asArray(page.rendererOptions?.queues).map(asRecord).map(queue => ({ page, queue })));
  if (!runtimeBindingId) return <Empty description="Choose an account with a linked runtime to view its queues." />;
  if (scopes.error) return <Alert type="error" showIcon message="Unable to load Bot Profiles" description={scopes.error} />;
  if (scopes.data && !choices.length) return <Empty description="This account has no Bot Profiles." />;
  return <Space direction="vertical" className="full-width">
    <Select<string> aria-label="Bot Profile" loading={scopes.loading} {...(scopeId ? { value: scopeId } : {})} placeholder="Choose a Bot Profile" showSearch optionFilterProp="label"
      options={choices.map(row => ({ value: stringValue(row.id), label: stringValue(row.name) }))}
      onChange={(id: string) => { const next = new URLSearchParams(params); next.set('scopeId', id); setParams(next); }} />
    {profile.error ? <Alert type="error" showIcon message="Unable to load this profile’s queues" description={profile.error} /> : null}
    {queues.map(({page, queue}) => <WorkQueue key={page.id + stringValue(queue.id)} {...props} tool={page}
      scopeId={scopeId} runtimeBindingId={runtimeBindingId} label={stringValue(queue.label)} operation={stringValue(queue.stateOperation)} />)}
    {profile.data && !queues.length ? <Empty description="No enabled plugin declares a work queue in this profile." /> : null}
  </Space>;
}

function WorkQueue(props: RoutedPageProps & { tool: OperatorConsolePageDescriptor; scopeId: string; runtimeBindingId: string; label: string; operation: string }) {
  const location = useLocation();
  const pluginId = stringValue(props.tool.rendererOptions?.pluginId);
  const state = useOptionalPageData<{ items: Array<{ id: string; label: string; target: string; targetId: string }> }>(
    withQueryParams(`/api/v1/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(props.scopeId)}/operations/${encodeURIComponent(props.operation)}`, { runtimeBindingId: props.runtimeBindingId }),
    props.refreshKey, props.onAuthLost);
  return <section><Typography.Title level={5}>{props.label}</Typography.Title><AsyncBoundary state={state}>{data => {
    const items = asArray(data.items).map(asRecord).filter(item => typeof item.id === 'string' && typeof item.label === 'string' && typeof item.targetId === 'string'
      && asArray(props.tool.rendererOptions?.targets).includes(item.target));
    return items.length ? <ul>{items.map(item => <li key={stringValue(item.id)}><Link to={withQueryParams(props.tool.path, {
      scopeId: props.scopeId, runtimeBindingId: props.runtimeBindingId, target: stringValue(item.target), targetId: stringValue(item.targetId),
      returnTo: location.pathname + location.search })}>{stringValue(item.label)}</Link></li>)}</ul> : <Typography.Text type="secondary">No pending work</Typography.Text>;
  }}</AsyncBoundary></section>;
}
