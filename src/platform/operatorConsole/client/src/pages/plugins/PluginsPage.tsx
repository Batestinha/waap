import { Link } from 'react-router-dom';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PluginSideloadForm } from '../developer/PluginSideloadForm';
import { Alert, App, Button, Card, Checkbox, Descriptions, Drawer, Form, Input, List, Select, Space, Tabs, Tag, Typography } from 'antd';
import { CheckCircle2, Download, Plus, RefreshCw, Settings, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { api, errorMessage } from '../../api/client';
import type { PluginStoreResponse, PluginStoreRuntimeActivationSummary } from '../../types';

const TRUST_LEVELS = ['VERIFIED', 'LOCAL_DEV', 'UNSAFE'];

export function PluginsPage(props: RoutedPageProps & { mode: 'catalog' | 'installed' }): ReactElement {
  const store = usePageData<PluginStoreResponse>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const [selectedPluginId, setSelectedPluginId] = useState('');
  const [registriesOpen, setRegistriesOpen] = useState(false);
  const [search, setSearch] = useSearchParams();
  const sideload = asRecord(props.page.rendererOptions?.sideload);
  const sideloadQuery = stringValue(sideload.queryKey);
  const sideloadOpen = Boolean(sideloadQuery && search.get(sideloadQuery) === '1');
  const setSideloadOpen = (open: boolean) => {
    const next = new URLSearchParams(search);
    if (open) next.set(sideloadQuery, '1'); else next.delete(sideloadQuery);
    setSearch(next, { replace: !open });
  };

  return (
    <AsyncBoundary state={store}>
      {(data) => {
        const plugins = asArray(data.plugins).map(asRecord);
        const installed = plugins.filter((plugin) => plugin.installed === true);
        const rows = props.mode === 'catalog' ? plugins : installed;
        return (
          <Space direction="vertical" size="large" className="full-width">
            <PluginRuntimeActivationPanel summary={data.runtimeActivation} />
            <Card
              title={props.mode === 'catalog' ? 'Plugin Catalog' : 'Installed Plugins'}
              extra={props.mode === 'catalog' ? <Space wrap><Button icon={<Settings size={15} />} onClick={() => setRegistriesOpen(true)}>Registries</Button>{sideloadQuery ? <Button icon={<Plus size={15} />} onClick={() => setSideloadOpen(true)}>{stringValue(sideload.label)}</Button> : null}</Space> : null}
            >
              <ResourceList
                rows={rows}
                preferredColumns={['pluginId', 'name', 'latestCompatibleVersion', 'installedVersion', 'installedTrustLevel', 'compatible', 'enabledScopeCount', 'updateAvailable']}
                actions={(row) => <PluginRowActions plugin={asRecord(row)} onChanged={store.reload} runtimeBindingId={props.runtimeContext.selectedRuntimeBindingId} settingsPath={props.manifest.modules.flatMap(module => module.pages).find(page => page.renderer === 'pluginSettings' && page.rendererOptions?.pluginId === stringValue(asRecord(row).pluginId))?.path} scopeId={search.get('scopeId') ?? undefined} />}
                onInspect={(row) => setSelectedPluginId(stringValue(asRecord(row).pluginId))}
              />
            </Card>
            <Drawer title="Plugin Registries" open={registriesOpen} onClose={() => setRegistriesOpen(false)} width={760} destroyOnClose>
              <RegistriesPanel data={data} onChanged={store.reload} />
            </Drawer>
            <Drawer title="Sideload plugin" open={sideloadOpen} onClose={() => setSideloadOpen(false)} width={560} destroyOnClose>
              <PluginSideloadForm apiPath={stringValue(sideload.apiPath)} onInstalled={() => { setSideloadOpen(false); store.reload(); }} />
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

function PluginRuntimeActivationPanel(props: {
  summary?: PluginStoreRuntimeActivationSummary | undefined;
}): ReactElement {
  const summary = props.summary;
  if (!summary || summary.desiredRevision === null) {
    return (
      <Card title="Plugin runtime activation">
        <Alert
          showIcon
          type="info"
          message="Activation tracking is waiting for a plugin runtime to start."
          description="Installed packages are visible here, but no desired runtime revision has been recorded yet."
        />
      </Card>
    );
  }

  const noConsumers = summary.consumers.length === 0;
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
      : noConsumers
        ? {
            type: 'info' as const,
            message: 'No plugin runtime consumers have reported yet.',
            description: 'The desired revision will be loaded when an account runtime or standalone worker starts.'
          }
        : {
            type: 'success' as const,
            message: 'Plugin runtimes are up to date.',
            description: 'Every reported runtime consumer has loaded the desired revision.'
          };

  return (
    <Card title="Plugin runtime activation" extra={<Tag>Revision {summary.desiredRevision}</Tag>}>
      <Space direction="vertical" size="middle" className="full-width">
        <Alert showIcon type={alert.type} message={alert.message} description={alert.description} />
        <Typography.Text type="secondary">
          {summary.reason || 'Plugin inventory changed'}
          {summary.requestedAt ? ` · requested ${formatActivationTime(summary.requestedAt)}` : ''}
          {summary.activateAfter ? ` · eligible ${formatActivationTime(summary.activateAfter)}` : ''}
        </Typography.Text>
        <List
          dataSource={summary.consumers}
          locale={{ emptyText: 'No runtime consumers have reported.' }}
          renderItem={(consumer) => (
            <List.Item extra={<StatusTag value={consumer.state} />}>
              <List.Item.Meta
                title={consumer.label}
                description={(
                  <Space direction="vertical" size={2}>
                    <Typography.Text type="secondary" copyable={{ text: consumer.consumerKey }}>
                      {consumer.consumerKey}
                    </Typography.Text>
                    <Typography.Text type="secondary">
                      Loaded revision {consumer.loadedRevision ?? 'none'} · target revision {consumer.targetRevision}
                      {consumer.pending ? ` · waiting for revision ${summary.desiredRevision}` : ''}
                    </Typography.Text>
                    {consumer.lastError ? <Typography.Text type="danger">{consumer.lastError}</Typography.Text> : null}
                  </Space>
                )}
              />
            </List.Item>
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

function PluginRowActions(props: { plugin: JsonRecord; onChanged: () => void; runtimeBindingId?: string; settingsPath?: string | undefined; scopeId?: string | undefined }): ReactElement {
  const { message } = App.useApp();
  const pluginId = stringValue(props.plugin.pluginId);
  const run = async (path: string, body: Record<string, unknown>) => {
    try {
      const result = await api<JsonRecord>(path, { method: 'POST', bodyJson: body });
      if (result.kind === 'removing') {
        const consumers = asArray(result.pendingConsumers).length;
        const accounts = asArray(result.pendingAccounts).length;
        message.warning(`Plugin removal is pending ${consumers} runtime drain acknowledgement(s) and ${accounts} account cleanup acknowledgement(s). Inspect the plugin for exact blockers.`);
      } else {
        message.success('Plugin operation completed.');
      }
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
          {props.settingsPath ? <Link to={`${props.settingsPath}?${new URLSearchParams({ ...(props.runtimeBindingId ? { runtimeBindingId: props.runtimeBindingId } : {}), ...(props.scopeId ? { scopeId: props.scopeId } : {}) })}`}><Button aria-label="Configure plugin" size="small" type="text" icon={<Settings size={15} />} /></Link> : null}
          <Button aria-label="Verify plugin" size="small" type="text" icon={<ShieldCheck size={15} />} onClick={() => void run('/api/v1/plugins/verify', { pluginId })} />
          <Button aria-label={props.plugin.removalPending === true ? 'Continue plugin removal' : 'Remove plugin'} size="small" danger type="text" icon={<Trash2 size={15} />} onClick={() => void run('/api/v1/plugins/remove', { pluginId, force: false, purgeData: props.plugin.removalPurgeData === true })} />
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
                {
                  key: 'package',
                  label: 'Package',
                  children: <PluginPackagePanel plugin={plugin} detail={data} onChanged={() => {
                    props.onChanged();
                    detail.reload();
                  }} />
                },
                { key: 'health', label: 'Safety & Health', children: <PluginHealthPanels plugin={plugin} detail={data} /> }
              ]}
            />
          );
        }}
      </AsyncBoundary>
    </Drawer>
  );
}

function PluginPackagePanel(props: { plugin: JsonRecord; detail: JsonRecord; onChanged: () => void }): ReactElement {
  const { message, modal } = App.useApp();
  const pluginId = stringValue(props.plugin.pluginId);
  const [trustLevel, setTrustLevel] = useState(stringValue(props.plugin.installedTrustLevel ?? props.plugin.trust, 'UNSAFE'));
  const [forceRemove, setForceRemove] = useState(false);
  const [purgeData, setPurgeData] = useState(false);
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
        message.warning(`Plugin removal is pending ${consumers} runtime drain acknowledgement(s) and ${accounts} account cleanup acknowledgement(s).`);
      } else {
        message.success(success);
      }
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const remove = () => modal.confirm({
    title: props.plugin.removalPending === true ? 'Continue plugin removal' : 'Remove plugin',
    content: props.plugin.removalPending === true
      ? `Check whether ${pluginId} has drained and finalize its removal?`
      : `Remove ${pluginId}${forceRemove ? ' and affected scopes/dependents' : ''}?`,
    okButtonProps: { danger: true },
    onOk: () => run('/api/v1/plugins/remove', {
      pluginId,
      force: forceRemove,
      purgeData: props.plugin.removalPending === true ? props.plugin.removalPurgeData === true : purgeData
    }, 'Plugin removed.')
  });
  const abandon = (consumers: JsonRecord[]) => modal.confirm({
    title: `Abandon ${consumers.length} runtime drain acknowledgement${consumers.length === 1 ? '' : 's'}?`,
    content: 'This audited recovery action is only safe after verifying that every exact process listed is no longer able to write plugin data.',
    okText: 'Abandon drain proof',
    okButtonProps: { danger: true },
    onOk: () => run('/api/v1/plugins/removal/abandon-batch', {
      pluginId,
      consumers: consumers.map((consumer) => ({
        consumerKey: stringValue(consumer.consumerKey),
        processInstanceId: stringValue(consumer.expectedProcessInstanceId)
      })),
      confirmation: 'CONFIRM'
    }, 'Selected runtime drain acknowledgements abandoned.')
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
      {props.plugin.removalPending === true ? (
        <Card title="Removal drain blockers" extra={<Tag>{pendingConsumers.length} pending</Tag>}>
          <Space direction="vertical" size="middle" className="full-width">
            <Alert
              showIcon
              type={removalStatus.readyToFinalize === true ? 'success' : 'warning'}
              message={removalStatus.readyToFinalize === true
                ? 'All durable drain proofs are satisfied.'
                : 'Plugin removal is waiting for exact runtime or account acknowledgements.'}
              description={removalStatus.readyToFinalize === true
                ? 'Use Continue plugin removal to finalize the non-running package cleanup.'
                : `${pendingConsumers.length} runtime process(es) and ${pendingAccounts.length} account cleanup(s) remain.`}
            />
            {pendingConsumers.length > 0 ? (
              <>
                <Input.Search
                  allowClear
                  placeholder="Search consumer or process ID"
                  value={removalSearch}
                  onChange={(event) => setRemovalSearch(event.target.value)}
                />
                <Button
                  danger
                  icon={<ShieldAlert size={15} />}
                  disabled={visiblePendingConsumers.length === 0}
                  onClick={() => abandon(visiblePendingConsumers)}
                >
                  Abandon all {visiblePendingConsumers.length} filtered drain proofs
                </Button>
                <List
                  dataSource={visiblePendingConsumers}
                  pagination={visiblePendingConsumers.length > 10 ? { pageSize: 10, showSizeChanger: false } : false}
                  locale={{ emptyText: 'No pending runtime drain proofs match this search.' }}
                  renderItem={(consumer) => (
                    <List.Item
                      actions={[
                        <Button
                          key="abandon"
                          danger
                          size="small"
                          icon={<ShieldAlert size={14} />}
                          onClick={() => abandon([consumer])}
                        >
                          Abandon proof
                        </Button>
                      ]}
                    >
                      <List.Item.Meta
                        title={stringValue(consumer.consumerKey, 'Unknown runtime consumer')}
                        description={(
                          <Space direction="vertical" size={2}>
                            <Typography.Text copyable={{ text: stringValue(consumer.expectedProcessInstanceId) }}>
                              Expected process {stringValue(consumer.expectedProcessInstanceId)}
                            </Typography.Text>
                            {consumer.observedProcessInstanceId ? (
                              <Typography.Text type="secondary">
                                Current process {stringValue(consumer.observedProcessInstanceId)} · {stringValue(consumer.observedState, 'unknown state')}
                              </Typography.Text>
                            ) : null}
                            <Typography.Text type="secondary">{stringValue(consumer.detail)}</Typography.Text>
                          </Space>
                        )}
                      />
                    </List.Item>
                  )}
                />
              </>
            ) : null}
            {pendingAccounts.length > 0 ? <ResourceList rows={pendingAccounts} /> : null}
          </Space>
        </Card>
      ) : null}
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
