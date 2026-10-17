import { Alert, Select, Space, Typography } from 'antd';
import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { AsyncBoundary } from '../../components/AsyncState';
import type { ControlValueResponse } from '../../types';
import { PluginConfigEditor } from '../plugins/PluginConfigEditor';

/** Plugin metadata supplies the owner and ordered sections; no product branching. */
export function PluginSettingsWorkspace(props: RoutedPageProps) {
  const [params, setParams] = useSearchParams();
  const requestedRuntime = params.get('runtimeBindingId') || '';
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
      setParams({ runtimeBindingId: selected });
    }
  }, [requestedRuntime, props.runtimeContext, setParams]);
  const scopeId = params.get('scopeId') ?? '';
  const options = asRecord(props.page.rendererOptions);
  const allowAccountDefault = options.allowAccountDefault === true;
  const pluginId = stringValue(options.pluginId);
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const validScope = !scopeId && allowAccountDefault || Boolean(scopeId && asArray(scopes.data).map(asRecord).some(scope => scope.id === scopeId));
  const controls = useOptionalPageData<{ controls: ControlValueResponse[]; locale?: string }>(runtimeBindingId && validScope
    ? withQueryParams('/api/v1/operator-console/controls', { runtimeBindingId, ...(scopeId ? { scopeId } : {}), pluginId }) : null, props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(controls.reload, runtimeBindingId);
  const sections = asArray(options.settingsSections).map(asRecord).map(section => ({ id: stringValue(section.id, stringValue(section.title).toLowerCase().replace(/[^a-z0-9]+/g, '-')), title: stringValue(section.title), controlIds: asArray(section.controlIds).map(String) }));
  return <Space direction="vertical" size="large" className="full-width">
    <Typography.Text>{props.page.description}</Typography.Text>
    {!runtimeBindingId ? <Alert type="info" message="Select a bot in the header." /> : <>
      <Select aria-label="Community or group" showSearch optionFilterProp="label" value={scopeId || (allowAccountDefault ? '' : undefined)}
        placeholder="Select a community or group" style={{ minWidth: 300 }}
        options={[...(allowAccountDefault ? [{ value: '', label: 'Bot defaults · all conversations' }] : []), ...asArray(scopes.data).map(asRecord).map(scope => ({ value: stringValue(scope.id), label: `${stringValue(scope.name, stringValue(scope.id))} · ${stringValue(scope.id)}` }))]}
        onChange={value => setParams({ runtimeBindingId, scopeId: value ?? '' })} />
      {scopeId && scopes.data && !validScope ? <Alert type="warning" message="Select a scope belonging to this bot." /> : null}
      {validScope ? <AsyncBoundary state={controls}>{data => <PluginConfigEditor key={`${pluginId}:${runtimeBindingId}:${scopeId}`}
        pluginId={pluginId} scopeId={scopeId} runtimeBindingId={runtimeBindingId} sections={sections}
        communityLocale={data.locale ?? 'en'} actions={props.manifest.modules.flatMap(module => module.actions ?? [])} runAction={actions.runAction} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
        onChanged={() => {}} controls={data.controls} reloadControls={controls.reload} />}</AsyncBoundary> : null}
    </>}
  </Space>;
}
