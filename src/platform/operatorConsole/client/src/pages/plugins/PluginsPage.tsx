import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { App, Button, Card, Checkbox, Descriptions, Drawer, Form, Input, Select, Space, Tabs, Tag, Typography } from 'antd';
import { CheckCircle2, Download, Plus, RefreshCw, Settings, ShieldCheck, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { api, errorMessage } from '../../api/client';

const TRUST_LEVELS = ['VERIFIED', 'LOCAL_DEV', 'UNSAFE'];

export function PluginsPage(props: RoutedPageProps & { mode: 'catalog' | 'installed' }): ReactElement {
  const store = usePageData<Record<string, unknown>>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const [selectedPluginId, setSelectedPluginId] = useState('');
  const [registriesOpen, setRegistriesOpen] = useState(false);

  return (
    <AsyncBoundary state={store}>
      {(data) => {
        const plugins = asArray(data.plugins).map(asRecord);
        const installed = plugins.filter((plugin) => plugin.installed === true);
        const rows = props.mode === 'catalog' ? plugins : installed;
        return (
          <Space direction="vertical" size="large" className="full-width">
            <Card
              title={props.mode === 'catalog' ? 'Plugin Catalog' : 'Installed Plugins'}
              extra={props.mode === 'catalog' ? <Button icon={<Settings size={15} />} onClick={() => setRegistriesOpen(true)}>Registries</Button> : null}
            >
              <ResourceList
                rows={rows}
                preferredColumns={['pluginId', 'name', 'latestCompatibleVersion', 'installedVersion', 'installedTrustLevel', 'compatible', 'enabledScopeCount', 'updateAvailable']}
                actions={(row) => <PluginRowActions plugin={asRecord(row)} onChanged={store.reload} />}
                onInspect={(row) => setSelectedPluginId(stringValue(asRecord(row).pluginId))}
              />
            </Card>
            <Drawer title="Plugin Registries" open={registriesOpen} onClose={() => setRegistriesOpen(false)} width={760} destroyOnClose>
              <RegistriesPanel data={data} onChanged={store.reload} />
            </Drawer>
            <PluginDetailDrawer
              pluginId={selectedPluginId}
              open={Boolean(selectedPluginId)}
              onClose={() => setSelectedPluginId('')}
              store={data}
              refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost}
              onChanged={store.reload}
            />
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

function PluginRowActions(props: { plugin: JsonRecord; onChanged: () => void }): ReactElement {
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
      {!props.plugin.installed ? <Button aria-label="Install plugin" size="small" type="text" icon={<Download size={15} />} onClick={() => void run('/api/v1/plugins/install', { pluginId })} /> : null}
      {props.plugin.updateAvailable ? <Button aria-label="Update plugin" size="small" type="text" icon={<RefreshCw size={15} />} onClick={() => void run('/api/v1/plugins/update', { pluginId })} /> : null}
      {props.plugin.installed ? (
        <>
          <Button aria-label="Verify plugin" size="small" type="text" icon={<ShieldCheck size={15} />} onClick={() => void run('/api/v1/plugins/verify', { pluginId })} />
          <Button aria-label="Remove plugin" size="small" danger type="text" icon={<Trash2 size={15} />} onClick={() => void run('/api/v1/plugins/remove', { pluginId, force: false, purgeData: false })} />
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
        <Button icon={<CheckCircle2 size={15} />} onClick={() => void check()}>Check</Button>
        <Button danger disabled={!mutable} icon={<Trash2 size={15} />} onClick={remove}>Delete</Button>
      </Space>
    </Card>
  );
}

function PluginDetailDrawer(props: { pluginId: string; open: boolean; onClose: () => void; store: Record<string, unknown>; refreshKey: number; onAuthLost: () => void; onChanged: () => void }): ReactElement {
  const detail = useOptionalPageData<Record<string, unknown>>(props.pluginId ? `/api/v1/plugin-store/${encodeURIComponent(props.pluginId)}` : null, props.refreshKey, props.onAuthLost);
  const storePlugin = pluginFromStore(props.store, props.pluginId);
  const title = stringValue(storePlugin.name ?? props.pluginId, 'Plugin');
  return (
    <Drawer title={title} open={props.open} onClose={props.onClose} width={980}>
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

function pluginFromStore(store: Record<string, unknown>, pluginId: string): JsonRecord {
  return asArray(store.plugins).map(asRecord).find((plugin) => stringValue(plugin.pluginId) === pluginId) ?? {};
}

function stringList(value: unknown): string[] {
  return asArray(value).map(String).filter(Boolean);
}
