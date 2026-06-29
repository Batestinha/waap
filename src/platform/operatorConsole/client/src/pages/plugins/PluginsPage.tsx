import type { ReactElement } from 'react';
import { useState } from 'react';
import { App, Button, Card, Descriptions, Drawer, Form, Input, Select, Space, Tabs, Tag } from 'antd';
import { Download, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue } from '../../components/value';
import { api, errorMessage } from '../../api/client';

export function PluginsPage(props: RoutedPageProps & { mode: 'catalog' | 'installed' }): ReactElement {
  const store = usePageData<Record<string, unknown>>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const scopes = usePageData<unknown[]>('/api/v1/scopes', props.refreshKey, props.onAuthLost);
  const [selectedPluginId, setSelectedPluginId] = useState('');

  return (
    <AsyncBoundary state={store}>
      {(data) => {
        const plugins = asArray(data.plugins).map(asRecord);
        const installed = plugins.filter((plugin) => plugin.installed === true);
        const rows = props.mode === 'catalog' ? plugins : installed;
        return (
          <Space direction="vertical" size="large" className="full-width">
            <Card title={props.mode === 'catalog' ? 'Plugin Catalog' : 'Installed Plugins'}>
              <ResourceTable
                rows={rows}
                preferredColumns={['pluginId', 'name', 'latestCompatibleVersion', 'installedVersion', 'installedTrustLevel', 'compatible', 'enabledScopeCount', 'updateAvailable']}
                actions={(row) => <PluginRowActions plugin={asRecord(row)} onChanged={store.reload} />}
                onInspect={(row) => setSelectedPluginId(stringValue(asRecord(row).pluginId))}
              />
            </Card>
            {props.mode === 'catalog' ? <RegistriesCard data={data} onChanged={store.reload} /> : null}
            <PluginDetailDrawer
              pluginId={selectedPluginId}
              open={Boolean(selectedPluginId)}
              onClose={() => setSelectedPluginId('')}
              scopes={scopes.data ?? []}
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

function PluginRowActions(props: { plugin: Record<string, unknown>; onChanged: () => void }): ReactElement {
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
      {!props.plugin.installed ? (
        <Button size="small" type="text" icon={<Download size={15} />} onClick={() => void run('/api/v1/plugins/install', { pluginId })} />
      ) : null}
      {props.plugin.updateAvailable ? (
        <Button size="small" type="text" icon={<RefreshCw size={15} />} onClick={() => void run('/api/v1/plugins/update', { pluginId })} />
      ) : null}
      {props.plugin.installed ? (
        <>
          <Button size="small" type="text" icon={<ShieldCheck size={15} />} onClick={() => void run('/api/v1/plugins/verify', { pluginId })} />
          <Button size="small" danger type="text" icon={<Trash2 size={15} />} onClick={() => void run('/api/v1/plugins/remove', { pluginId, force: false, purgeData: false })} />
        </>
      ) : null}
    </Space>
  );
}

function RegistriesCard(props: { data: Record<string, unknown>; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  return (
    <Card title="Registries">
      <Space direction="vertical" size="large" className="full-width">
        <Form
          layout="inline"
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
          <Form.Item name="name"><Input placeholder="Name" /></Form.Item>
          <Form.Item name="url" rules={[{ required: true }]}><Input placeholder="Registry URL" /></Form.Item>
          <Form.Item name="trustLabel"><Input placeholder="Trust label" /></Form.Item>
          <Button htmlType="submit">Add registry</Button>
        </Form>
        <ResourceTable rows={asArray(props.data.registries)} />
      </Space>
    </Card>
  );
}

function PluginDetailDrawer(props: {
  pluginId: string;
  open: boolean;
  onClose: () => void;
  scopes: unknown[];
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const detail = useOptionalPageData<Record<string, unknown>>(
    props.pluginId ? `/api/v1/plugin-store/${encodeURIComponent(props.pluginId)}` : null,
    props.refreshKey,
    props.onAuthLost
  );
  const { message } = App.useApp();
  return (
    <Drawer title={props.pluginId || 'Plugin'} open={props.open} onClose={props.onClose} width={820}>
      <AsyncBoundary state={detail}>
        {(data) => {
          const plugin = asRecord(data.plugin);
          return (
            <Tabs
              items={[
                {
                  key: 'package',
                  label: 'Package',
                  children: (
                    <Space direction="vertical" size="large" className="full-width">
                      <Descriptions bordered size="small" column={1}>
                        <Descriptions.Item label="Plugin">{stringValue(plugin.name ?? plugin.pluginId)}</Descriptions.Item>
                        <Descriptions.Item label="Version">{stringValue(plugin.installedVersion ?? plugin.latestCompatibleVersion)}</Descriptions.Item>
                        <Descriptions.Item label="Trust"><StatusTag value={plugin.installedTrustLevel ?? plugin.trust} /></Descriptions.Item>
                        <Descriptions.Item label="Commands">{asArray(plugin.commands).map((item) => <Tag key={String(item)}>{String(item)}</Tag>)}</Descriptions.Item>
                      </Descriptions>
                      <JsonDeveloperPanel value={data} />
                    </Space>
                  )
                },
                {
                  key: 'scopes',
                  label: 'Scope Enablement',
                  children: (
                    <PluginScopeEnablement
                      pluginId={props.pluginId}
                      scopes={props.scopes}
                      enabledScopes={asArray(data.enabledScopes)}
                      onChanged={props.onChanged}
                      onMessage={(content) => message.success(content)}
                    />
                  )
                }
              ]}
            />
          );
        }}
      </AsyncBoundary>
    </Drawer>
  );
}

function PluginScopeEnablement(props: {
  pluginId: string;
  scopes: unknown[];
  enabledScopes: unknown[];
  onChanged: () => void;
  onMessage: (message: string) => void;
}): ReactElement {
  const { message } = App.useApp();
  const enabled = new Set(props.enabledScopes.map((scope) => stringValue(asRecord(scope).scopeId ?? asRecord(scope).id)).filter(Boolean));
  const [scopeId, setScopeId] = useState(stringValue(asRecord(props.scopes[0]).id));
  const run = async (path: string) => {
    try {
      await api(path, { method: 'POST', bodyJson: { pluginId: props.pluginId, scopeId } });
      props.onMessage('Plugin scope updated.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Space wrap>
        <Select
          value={scopeId}
          style={{ minWidth: 280 }}
          options={props.scopes.map((scope) => ({ value: stringValue(asRecord(scope).id), label: stringValue(asRecord(scope).name ?? asRecord(scope).id) }))}
          onChange={setScopeId}
        />
        <Button type="primary" onClick={() => void run('/api/v1/plugins/scopes/enable')}>Enable</Button>
        <Button danger onClick={() => void run('/api/v1/plugins/scopes/disable')}>Disable</Button>
      </Space>
      <ResourceTable rows={props.scopes.map((scope) => ({ ...asRecord(scope), enabled: enabled.has(stringValue(asRecord(scope).id)) }))} />
    </Space>
  );
}
