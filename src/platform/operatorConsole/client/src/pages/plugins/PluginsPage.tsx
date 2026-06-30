import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { App, Button, Card, Checkbox, Descriptions, Drawer, Form, Input, Select, Space, Tabs, Tag, Typography } from 'antd';
import { CheckCircle2, Download, Plus, RefreshCw, Settings, ShieldCheck, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorControlBuilderHost, builderControlsFor } from '../../builders/OperatorControlBuilderHost';
import { ResourceList } from '../../components/ResourceList';
import { SchemaForm } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { EntityRail, EntityWorkspace, WorkbenchLayout } from '../../components/WorkbenchLayout';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import type { ControlValueResponse } from '../../types';
import { api, errorMessage } from '../../api/client';

const TRUST_LEVELS = ['VERIFIED', 'LOCAL_DEV', 'UNSAFE'];

export function PluginsPage(props: RoutedPageProps & { mode: 'catalog' | 'installed' }): ReactElement {
  const store = usePageData<Record<string, unknown>>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const scopes = usePageData<unknown[]>('/api/v1/scopes', props.refreshKey, props.onAuthLost);
  const [selectedPluginId, setSelectedPluginId] = useState('');
  const [detailPluginId, setDetailPluginId] = useState('');
  const [registriesOpen, setRegistriesOpen] = useState(false);

  return (
    <AsyncBoundary state={store}>
      {(data) => {
        const plugins = asArray(data.plugins).map(asRecord);
        const installed = plugins.filter((plugin) => plugin.installed === true);
        const rows = props.mode === 'catalog' ? plugins : installed;
        const visibleSelection = rows.some((plugin) => stringValue(plugin.pluginId) === selectedPluginId);
        const activePluginId = visibleSelection ? selectedPluginId : stringValue(rows[0]?.pluginId);
        const activePlugin = pluginFromRows(rows, activePluginId);
        return (
          <Space direction="vertical" size="large" className="full-width">
            <WorkbenchLayout
              rail={(
                <EntityRail
                  title={props.mode === 'catalog' ? 'Plugin Catalog' : 'Installed Plugins'}
                  extra={props.mode === 'catalog' ? <Button icon={<Settings size={15} />} onClick={() => setRegistriesOpen(true)}>Registries</Button> : null}
                >
                  <ResourceList
                    rows={rows}
                    preferredColumns={['pluginId', 'name', 'latestCompatibleVersion', 'installedVersion', 'installedTrustLevel', 'compatible', 'enabledScopeCount', 'updateAvailable']}
                    actions={(row) => {
                      const plugin = asRecord(row);
                      return (
                        <PluginRowActions
                          plugin={plugin}
                          onInspectDetail={() => setDetailPluginId(stringValue(plugin.pluginId))}
                          onChanged={store.reload}
                        />
                      );
                    }}
                    onInspect={(row) => setSelectedPluginId(stringValue(asRecord(row).pluginId))}
                  />
                </EntityRail>
              )}
              workspace={(
                <PluginScopeWorkspace
                  pluginId={activePluginId}
                  plugin={activePlugin}
                  scopes={scopes.data ?? []}
                  store={data}
                  refreshKey={props.refreshKey}
                  onAuthLost={props.onAuthLost}
                  onInspectDetail={setDetailPluginId}
                  onChanged={() => {
                    store.reload();
                    scopes.reload();
                  }}
                />
              )}
            />
            <Drawer title="Plugin Registries" open={registriesOpen} onClose={() => setRegistriesOpen(false)} width={760} destroyOnClose>
              <RegistriesPanel data={data} onChanged={store.reload} />
            </Drawer>
            <PluginDetailDrawer
              pluginId={detailPluginId}
              open={Boolean(detailPluginId)}
              onClose={() => setDetailPluginId('')}
              store={data}
              refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost}
              onChanged={() => {
                store.reload();
                scopes.reload();
              }}
            />
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

function PluginRowActions(props: { plugin: JsonRecord; onInspectDetail: () => void; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const pluginId = stringValue(props.plugin.pluginId);
  const run = async (path: string, body: Record<string, unknown>) => {
    try {
      await api(path, { method: 'POST', bodyJson: body });
      message.success('Plugin operation completed.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Space size={4}>
      <Button size="small" type="text" icon={<Settings size={15} />} aria-label="Inspect package and health" onClick={props.onInspectDetail} />
      {!props.plugin.installed ? <Button size="small" type="text" icon={<Download size={15} />} onClick={() => void run('/api/v1/plugins/install', { pluginId })} /> : null}
      {props.plugin.updateAvailable ? <Button size="small" type="text" icon={<RefreshCw size={15} />} onClick={() => void run('/api/v1/plugins/update', { pluginId })} /> : null}
      {props.plugin.installed ? (
        <>
          <Button size="small" type="text" icon={<ShieldCheck size={15} />} onClick={() => void run('/api/v1/plugins/verify', { pluginId })} />
          <Button size="small" danger type="text" icon={<Trash2 size={15} />} onClick={() => void run('/api/v1/plugins/remove', { pluginId, force: false, purgeData: false })} />
        </>
      ) : null}
    </Space>
  );
}

function RegistriesPanel(props: { data: Record<string, unknown>; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const registries = asArray(props.data.registries).map(asRecord);
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Form
        layout="vertical"
        onFinish={async (values) => {
          try {
            await api('/api/v1/plugin-store/registries', { method: 'POST', bodyJson: { ...values, enabled: true } });
            message.success('Registry added.');
            props.onChanged();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="name" label="Name"><Input /></Form.Item>
        <Form.Item name="url" label="Registry URL" rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item name="trustLabel" label="Trust label"><Input /></Form.Item>
        <Button htmlType="submit" icon={<Plus size={15} />}>Add registry</Button>
      </Form>
      <Space direction="vertical" className="full-width">
        {registries.map((registry, index) => <PluginRegistryCard key={stringValue(registry.id, String(index))} registry={registry} onChanged={props.onChanged} />)}
        {!registries.length ? <Typography.Text type="secondary">No registries configured.</Typography.Text> : null}
      </Space>
    </Space>
  );
}

function PluginRegistryCard(props: { registry: JsonRecord; onChanged: () => void }): ReactElement {
  const { message, modal } = App.useApp();
  const id = stringValue(props.registry.id);
  const mutable = props.registry.mutable !== false;
  const [name, setName] = useState(stringValue(props.registry.name));
  const [url, setUrl] = useState(stringValue(props.registry.url));
  const [trustLabel, setTrustLabel] = useState(stringValue(props.registry.trustLabel));
  const [enabled, setEnabled] = useState(props.registry.enabled !== false);
  useEffect(() => {
    setName(stringValue(props.registry.name));
    setUrl(stringValue(props.registry.url));
    setTrustLabel(stringValue(props.registry.trustLabel));
    setEnabled(props.registry.enabled !== false);
  }, [props.registry]);
  const patch = async (bodyJson: JsonRecord) => {
    if (!id || !mutable) return;
    try {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}`, { method: 'PATCH', bodyJson });
      message.success('Registry saved.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const check = async () => {
    try {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}/check`, { method: 'POST' });
      message.success('Registry checked.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const remove = () => modal.confirm({
    title: 'Delete registry',
    content: `Delete ${name || url || id}?`,
    okButtonProps: { danger: true },
    onOk: async () => {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}`, { method: 'DELETE' });
      props.onChanged();
    }
  });
  return (
    <Card size="small" title={name || url || id} extra={<StatusTag value={props.registry.ok ? 'OK' : props.registry.lastStatus ?? 'not checked'} />}>
      <Form layout="vertical" className="compact-form-grid">
        <Form.Item label="Name"><Input disabled={!mutable} value={name} onChange={(event) => setName(event.target.value)} onBlur={() => void patch({ name: name.trim() || null })} /></Form.Item>
        <Form.Item label="URL"><Input disabled={!mutable} value={url} onChange={(event) => setUrl(event.target.value)} onBlur={() => url.trim() ? void patch({ url: url.trim() }) : undefined} /></Form.Item>
        <Form.Item label="Trust label"><Input disabled={!mutable} value={trustLabel} onChange={(event) => setTrustLabel(event.target.value)} onBlur={() => void patch({ trustLabel: trustLabel.trim() || null })} /></Form.Item>
        <Checkbox disabled={!mutable} checked={enabled} onChange={(event) => { setEnabled(event.target.checked); void patch({ enabled: event.target.checked }); }}>Enabled</Checkbox>
      </Form>
      {props.registry.lastError ? <Typography.Text type="danger">{stringValue(props.registry.lastError)}</Typography.Text> : null}
      <Space wrap>
        <Button onClick={() => void check()}>Check</Button>
        <Button danger disabled={!mutable} onClick={remove}>Delete</Button>
      </Space>
    </Card>
  );
}

function PluginScopeWorkspace(props: {
  pluginId: string;
  plugin: JsonRecord;
  scopes: unknown[];
  store: Record<string, unknown>;
  refreshKey: number;
  onAuthLost: () => void;
  onInspectDetail: (pluginId: string) => void;
  onChanged: () => void;
}): ReactElement {
  const detail = useOptionalPageData<Record<string, unknown>>(props.pluginId ? `/api/v1/plugin-store/${encodeURIComponent(props.pluginId)}` : null, props.refreshKey, props.onAuthLost);
  return (
    <EntityWorkspace
      title={stringValue(props.plugin.name ?? props.plugin.pluginId ?? props.pluginId, 'Scopes & Config')}
      description={props.pluginId ? `Scopes & Config / ${props.pluginId}` : undefined}
      emptyDescription="Select a plugin to manage scope enablement and plugin configuration."
      extra={props.pluginId ? <Button icon={<Settings size={15} />} onClick={() => props.onInspectDetail(props.pluginId)}>Package & health</Button> : null}
    >
      {props.pluginId ? (
        <AsyncBoundary state={detail}>
          {(data) => (
            <PluginScopeEnablement
              pluginId={props.pluginId}
              detail={data}
              scopes={props.scopes}
              store={props.store}
              refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost}
              onChanged={props.onChanged}
            />
          )}
        </AsyncBoundary>
      ) : null}
    </EntityWorkspace>
  );
}

function PluginDetailDrawer(props: { pluginId: string; open: boolean; onClose: () => void; store: Record<string, unknown>; refreshKey: number; onAuthLost: () => void; onChanged: () => void }): ReactElement {
  const detail = useOptionalPageData<Record<string, unknown>>(props.pluginId ? `/api/v1/plugin-store/${encodeURIComponent(props.pluginId)}` : null, props.refreshKey, props.onAuthLost);
  return (
    <Drawer title={props.pluginId || 'Plugin'} open={props.open} onClose={props.onClose} width={980}>
      <AsyncBoundary state={detail}>
        {(data) => {
          const plugin = { ...asRecord(data.plugin), ...pluginFromStore(props.store, props.pluginId) };
          return (
            <Tabs
              items={[
                { key: 'package', label: 'Package', children: <PluginPackagePanel plugin={plugin} onChanged={props.onChanged} /> },
                { key: 'health', label: 'Safety & Health', children: <PluginHealthPanels plugin={plugin} detail={data} /> }
              ]}
            />
          );
        }}
      </AsyncBoundary>
    </Drawer>
  );
}

function PluginPackagePanel(props: { plugin: JsonRecord; onChanged: () => void }): ReactElement {
  const { message, modal } = App.useApp();
  const pluginId = stringValue(props.plugin.pluginId);
  const [trustLevel, setTrustLevel] = useState(stringValue(props.plugin.installedTrustLevel ?? props.plugin.trust, 'UNSAFE'));
  const [forceRemove, setForceRemove] = useState(false);
  const [purgeData, setPurgeData] = useState(false);
  useEffect(() => setTrustLevel(stringValue(props.plugin.installedTrustLevel ?? props.plugin.trust, 'UNSAFE')), [props.plugin]);
  const run = async (endpoint: string, bodyJson: JsonRecord, success = 'Plugin action completed.') => {
    try {
      await api(endpoint, { method: 'POST', bodyJson });
      message.success(success);
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const remove = () => modal.confirm({
    title: 'Remove plugin',
    content: `Remove ${pluginId}${forceRemove ? ' and affected scopes/dependents' : ''}?`,
    okButtonProps: { danger: true },
    onOk: () => run('/api/v1/plugins/remove', { pluginId, force: forceRemove, purgeData }, 'Plugin removed.')
  });
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Package" extra={<StatusTag value={props.plugin.installed ? 'installed' : 'not installed'} />}>
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Plugin">{stringValue(props.plugin.name ?? pluginId)}</Descriptions.Item>
          <Descriptions.Item label="Version">{stringValue(props.plugin.installedVersion ?? props.plugin.latestCompatibleVersion ?? props.plugin.latestVersion)}</Descriptions.Item>
          <Descriptions.Item label="Compatible"><StatusTag value={props.plugin.compatible === false ? 'no' : 'yes'} /></Descriptions.Item>
          <Descriptions.Item label="Commands">{asArray(props.plugin.commands).map((item) => <Tag key={String(item)}>{String(item)}</Tag>)}</Descriptions.Item>
        </Descriptions>
      </Card>
      <Card title="Package Actions">
        <Space direction="vertical" className="full-width">
          <Space wrap>
            <Button icon={<Download size={15} />} disabled={props.plugin.installed === true} onClick={() => void run('/api/v1/plugins/install', { pluginId }, 'Plugin installed.')}>Install</Button>
            <Button icon={<RefreshCw size={15} />} disabled={props.plugin.updateAvailable !== true} onClick={() => void run('/api/v1/plugins/update', { pluginId }, 'Plugin updated.')}>Update</Button>
            <Button icon={<CheckCircle2 size={15} />} onClick={() => void run('/api/v1/plugins/verify', { pluginId }, 'Plugin verified.')}>Verify</Button>
          </Space>
          <Space wrap>
            <Select value={trustLevel} style={{ minWidth: 160 }} options={TRUST_LEVELS.map((value) => ({ value, label: value }))} onChange={setTrustLevel} />
            <Button onClick={() => void run('/api/v1/plugins/trust', { pluginId, trustLevel }, 'Plugin trust saved.')}>Set trust</Button>
          </Space>
          <Space wrap>
            <Checkbox checked={forceRemove} onChange={(event) => setForceRemove(event.target.checked)}>Force remove affected scopes</Checkbox>
            <Checkbox checked={purgeData} onChange={(event) => setPurgeData(event.target.checked)}>Purge data</Checkbox>
            <Button danger icon={<Trash2 size={15} />} onClick={remove}>Remove</Button>
          </Space>
        </Space>
      </Card>
    </Space>
  );
}

function PluginHealthPanels(props: { plugin: JsonRecord; detail: Record<string, unknown> }): ReactElement {
  const safety = asRecord(props.detail.safetyReview);
  const skipped = asArray(props.detail.skippedRuntimePlugins);
  return (
    <div className="page-grid two-column">
      <Card title="Safety">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Trust">{stringValue(safety.trustLevel ?? props.plugin.installedTrustLevel ?? props.plugin.trust)}</Descriptions.Item>
          <Descriptions.Item label="Checksum"><StatusTag value={safety.hasChecksum ?? props.plugin.hasChecksum} /></Descriptions.Item>
          <Descriptions.Item label="Signature"><StatusTag value={safety.hasSignature ?? props.plugin.hasSignature} /></Descriptions.Item>
          <Descriptions.Item label="Dangerous actions">{stringList(safety.dangerousActions ?? props.plugin.dangerousActions).map((item) => <Tag key={item}>{item}</Tag>)}</Descriptions.Item>
          <Descriptions.Item label="Required permissions">{stringList(safety.requiredPermissions ?? props.plugin.requiredPermissions).map((item) => <Tag key={item}>{item}</Tag>)}</Descriptions.Item>
        </Descriptions>
      </Card>
      <Card title="Health">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Installed"><StatusTag value={props.plugin.installed ? 'yes' : 'no'} /></Descriptions.Item>
          <Descriptions.Item label="Last verified">{stringValue(props.plugin.lastVerifiedAt, 'not recently verified')}</Descriptions.Item>
          <Descriptions.Item label="Runtime skipped"><StatusTag value={skipped.length ? 'yes' : 'no'} /></Descriptions.Item>
          <Descriptions.Item label="Enabled scopes">{asArray(props.detail.enabledScopes).length}</Descriptions.Item>
          <Descriptions.Item label="Core API version">{stringValue(props.detail.coreApiVersion)}</Descriptions.Item>
        </Descriptions>
        <ResourceList rows={skipped} />
        <ResourceList rows={asArray(props.detail.dependencyStatus)} />
        <ResourceList rows={asArray(props.detail.databases)} />
      </Card>
    </div>
  );
}

function PluginScopeEnablement(props: { pluginId: string; detail: Record<string, unknown>; scopes: unknown[]; store: Record<string, unknown>; refreshKey: number; onAuthLost: () => void; onChanged: () => void }): ReactElement {
  const scopeRows = props.scopes.map(asRecord);
  const [scopeId, setScopeId] = useState('');
  const effectiveScopeId = scopeId || stringValue(scopeRows[0]?.id);
  const enabledScopeIds = new Set(asArray(props.detail.enabledScopes).map(String));
  const instances = asArray(props.store.instances)
    .map(asRecord)
    .filter((instance) => stringValue(instance.pluginId) === props.pluginId);
  const selectedInstance = instances.find((instance) => stringValue(instance.scopeId) === effectiveScopeId);
  const enabled = selectedInstance?.enabled === true || enabledScopeIds.has(effectiveScopeId);
  const controls = useOptionalPageData<{ controls: ControlValueResponse[] }>(effectiveScopeId ? `/api/v1/operator-console/controls?scopeId=${encodeURIComponent(effectiveScopeId)}` : null, props.refreshKey, props.onAuthLost);
  const { message } = App.useApp();
  const selectedConfig = asRecord(selectedInstance?.configJson ?? props.detail.runtimeConfigDefaults);
  const saveConfig = async (nextConfig: JsonRecord, successMessage = 'Plugin settings saved.') => {
    try {
      await api('/api/v1/plugins/scopes/config', {
        method: 'POST',
        bodyJson: { pluginId: props.pluginId, scopeId: effectiveScopeId, config: nextConfig }
      });
      message.success(successMessage);
      props.onChanged();
      controls.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const run = async (action: 'enable' | 'disable') => {
    try {
      const endpoint = action === 'enable' ? '/api/v1/plugins/scopes/enable' : '/api/v1/plugins/scopes/disable';
      await api(endpoint, { method: 'POST', bodyJson: { pluginId: props.pluginId, scopeId: effectiveScopeId } });
      message.success(`Plugin scope ${action}d.`);
      props.onChanged();
      controls.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Scope Enablement" extra={<StatusTag value={enabled ? 'enabled' : 'disabled'} />}>
        <Space wrap>
          <Select value={effectiveScopeId || null} style={{ minWidth: 280 }} options={scopeRows.map((scope) => ({ value: stringValue(scope.id), label: scopeLabel(scope) }))} onChange={(value) => setScopeId(value)} />
          <Button disabled={enabled || !effectiveScopeId} onClick={() => void run('enable')}>Enable</Button>
          <Button danger disabled={!enabled || !effectiveScopeId} onClick={() => void run('disable')}>Disable</Button>
        </Space>
      </Card>
      <AsyncBoundary state={controls}>
        {(data) => {
          const pluginControls = pluginScopeControls(data.controls, props.pluginId);
          const builderControls = builderControlsFor(pluginControls);
          const schemaControls = pluginControls.filter((control) => control.descriptor.ui.widget !== 'builder');
          return (
            <Space direction="vertical" size="large" className="full-width">
              <OperatorControlBuilderHost
                context={{ pluginId: props.pluginId, scopeId: effectiveScopeId }}
                config={selectedConfig}
                controls={data.controls}
                builderControls={builderControls}
                refreshKey={props.refreshKey}
                onAuthLost={props.onAuthLost}
                onChanged={() => {
                  props.onChanged();
                  controls.reload();
                }}
                onConfigSaved={(nextConfig, successMessage) => void saveConfig(nextConfig, successMessage)}
              />
              {schemaControls.length ? (
                <Card title="Plugin Controls">
                  <SchemaForm controls={schemaControls} scopeId={effectiveScopeId} onChanged={controls.reload} onMessage={(type, content) => void message[type](content)} />
                </Card>
              ) : null}
            </Space>
          );
        }}
      </AsyncBoundary>
    </Space>
  );
}

function pluginScopeControls(controls: ControlValueResponse[], pluginId: string): ControlValueResponse[] {
  return controls.filter((control) => {
    const storage = asRecord(control.descriptor.storage);
    return stringValue(storage.pluginId) === pluginId || control.descriptor.id.includes(pluginId);
  });
}

function pluginFromStore(store: Record<string, unknown>, pluginId: string): JsonRecord {
  return asArray(store.plugins).map(asRecord).find((plugin) => stringValue(plugin.pluginId) === pluginId) ?? {};
}

function pluginFromRows(rows: JsonRecord[], pluginId: string): JsonRecord {
  return rows.find((plugin) => stringValue(plugin.pluginId) === pluginId) ?? {};
}

function scopeLabel(scope: JsonRecord): string {
  return [scope.name ?? scope.id ?? 'Scope', scope.kind, scope.id].filter(Boolean).map(String).join(' / ');
}

function stringList(value: unknown): string[] {
  return asArray(value).map(String).filter(Boolean);
}
