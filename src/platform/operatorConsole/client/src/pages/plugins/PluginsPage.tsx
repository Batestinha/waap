import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { App, Button, Card, Checkbox, Descriptions, Drawer, Form, Input, InputNumber, Select, Space, Switch, Tabs, Tag, Typography } from 'antd';
import { CheckCircle2, Copy, Download, ExternalLink, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { SchemaForm } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, rowKey, stringValue, type JsonRecord } from '../../components/value';
import type { ControlValueResponse } from '../../types';
import { api, errorMessage } from '../../api/client';

const TRUST_LEVELS = ['VERIFIED', 'LOCAL_DEV', 'UNSAFE'];

type EventQuestionType = 'text' | 'datetime';

interface EventsQuestionDraft {
  key: string;
  prompt: string;
  type: EventQuestionType;
  required: boolean;
}

interface EventsResponseClassDraft {
  id: string;
  label: string;
  includeInEventGroup: boolean;
  includeInAttendanceCount: boolean;
}

interface EventsOptionDraft {
  id: string;
  label: string;
  responseClassId: string;
}

interface EventsProfileDraft {
  id: string;
  label: string;
  permission: string;
  startsAtQuestionKey: string;
  questions: EventsQuestionDraft[];
  poll: {
    titleTemplate: string;
    responseClasses: EventsResponseClassDraft[];
    options: EventsOptionDraft[];
    allowMultipleAnswers: boolean;
    closeOffsetHoursBeforeStart: number;
  };
  group: {
    titleTemplate: string;
    cleanupOffsetHoursAfterStart: number;
  };
  calendar: {
    durationMinutes: number;
    locationQuestionKey: string;
    descriptionTemplate: string;
  };
}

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
            {props.mode === 'catalog' ? <RegistriesPanel data={data} onChanged={store.reload} /> : null}
            <PluginDetailDrawer
              pluginId={selectedPluginId}
              open={Boolean(selectedPluginId)}
              onClose={() => setSelectedPluginId('')}
              scopes={scopes.data ?? []}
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
        <Space direction="vertical" className="full-width">
          {registries.map((registry, index) => <PluginRegistryCard key={stringValue(registry.id, String(index))} registry={registry} onChanged={props.onChanged} />)}
          {!registries.length ? <Typography.Text type="secondary">No registries configured.</Typography.Text> : null}
        </Space>
      </Space>
    </Card>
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

function PluginDetailDrawer(props: { pluginId: string; open: boolean; onClose: () => void; scopes: unknown[]; store: Record<string, unknown>; refreshKey: number; onAuthLost: () => void; onChanged: () => void }): ReactElement {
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
                { key: 'health', label: 'Safety & Health', children: <PluginHealthPanels plugin={plugin} detail={data} /> },
                { key: 'scopes', label: 'Scopes & Config', children: <PluginScopePanel pluginId={props.pluginId} detail={data} scopes={props.scopes} store={props.store} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onChanged={props.onChanged} /> },
                { key: 'raw', label: 'Raw Detail', children: <JsonDeveloperPanel value={data} defaultOpen /> }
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
        <JsonDeveloperPanel value={safety} />
      </Card>
      <Card title="Health">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Installed"><StatusTag value={props.plugin.installed ? 'yes' : 'no'} /></Descriptions.Item>
          <Descriptions.Item label="Last verified">{stringValue(props.plugin.lastVerifiedAt, 'not recently verified')}</Descriptions.Item>
          <Descriptions.Item label="Runtime skipped"><StatusTag value={skipped.length ? 'yes' : 'no'} /></Descriptions.Item>
          <Descriptions.Item label="Enabled scopes">{asArray(props.detail.enabledScopes).length}</Descriptions.Item>
          <Descriptions.Item label="Core API version">{stringValue(props.detail.coreApiVersion)}</Descriptions.Item>
        </Descriptions>
        <ResourceTable rows={skipped} />
        <ResourceTable rows={asArray(props.detail.dependencyStatus)} />
        <ResourceTable rows={asArray(props.detail.databases)} />
      </Card>
    </div>
  );
}

function PluginScopePanel(props: { pluginId: string; detail: Record<string, unknown>; scopes: unknown[]; store: Record<string, unknown>; refreshKey: number; onAuthLost: () => void; onChanged: () => void }): ReactElement {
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
  const run = async (action: 'enable' | 'disable') => {
    try {
      await api(`/api/v1/plugins/scopes/${action}`, { method: 'POST', bodyJson: { pluginId: props.pluginId, scopeId: effectiveScopeId } });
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
      {enabled ? <RawPluginScopeConfig pluginId={props.pluginId} scopeId={effectiveScopeId} instance={selectedInstance ?? {}} onChanged={props.onChanged} /> : null}
      {enabled && props.pluginId === 'official.events' ? (
        <OfficialEventsPanel
          scopeId={effectiveScopeId}
          config={asRecord(selectedInstance?.configJson ?? props.detail.runtimeConfigDefaults)}
          refreshKey={props.refreshKey}
          onAuthLost={props.onAuthLost}
          onChanged={props.onChanged}
        />
      ) : null}
      <AsyncBoundary state={controls}>
        {(data) => {
          const pluginControls = pluginScopeControls(data.controls, props.pluginId);
          return (
            <Space direction="vertical" size="large" className="full-width">
              {props.pluginId === 'official.nl-assistant' ? <NlAssistantProviderPanel controls={data.controls} scopeId={effectiveScopeId} onChanged={controls.reload} /> : null}
              <Card title="Plugin Controls">
                <SchemaForm controls={pluginControls} scopeId={effectiveScopeId} onChanged={controls.reload} onMessage={(type, content) => void message[type](content)} />
              </Card>
            </Space>
          );
        }}
      </AsyncBoundary>
    </Space>
  );
}

function RawPluginScopeConfig(props: { pluginId: string; scopeId: string; instance: JsonRecord; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const [draft, setDraft] = useState(JSON.stringify(props.instance.configJson ?? {}, null, 2));
  useEffect(() => setDraft(JSON.stringify(props.instance.configJson ?? {}, null, 2)), [props.instance]);
  const save = async () => {
    try {
      const config = draft.trim() ? JSON.parse(draft) : {};
      await api('/api/v1/plugins/scopes/config', { method: 'POST', bodyJson: { pluginId: props.pluginId, scopeId: props.scopeId, config } });
      message.success('Scope plugin config saved.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return <Card title="Raw Scope Config"><Input.TextArea rows={8} value={draft} onChange={(event) => setDraft(event.target.value)} /><Button onClick={() => void save()}>Save config</Button></Card>;
}

function NlAssistantProviderPanel(props: { controls: ControlValueResponse[]; scopeId: string; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const providerControl = controlById(props.controls, 'plugin.official.nl-assistant.model.provider');
  const endpointControl = controlById(props.controls, 'plugin.official.nl-assistant.model.endpoint');
  const provider = stringValue(providerControl?.effectiveValue, 'deterministic');
  const testProvider = async () => {
    try {
      const result = await api<JsonRecord>('/api/v1/plugins/official.nl-assistant/model-provider/test', { method: 'POST', bodyJson: { provider, ...(endpointControl?.effectiveValue ? { endpoint: String(endpointControl.effectiveValue) } : {}) } });
      message[result.ok === true ? 'success' : 'error'](result.ok === true ? 'Provider test succeeded.' : stringValue(result.error, 'Provider test failed.'));
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return <Card title="Model Provider"><Button onClick={() => void testProvider()}>Test provider</Button></Card>;
}

function OfficialEventsPanel(props: {
  scopeId: string;
  config: JsonRecord;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [draft, setDraft] = useState<JsonRecord>(props.config);

  useEffect(() => {
    setDraft(props.config);
    form.setFieldsValue(eventsSettingsFields(props.config));
  }, [form, props.config]);

  const save = async (nextConfig: JsonRecord, successMessage = 'Events settings saved.') => {
    try {
      await api('/api/v1/plugins/scopes/config', {
        method: 'POST',
        bodyJson: { pluginId: 'official.events', scopeId: props.scopeId, config: nextConfig }
      });
      message.success(successMessage);
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Events Settings">
        <Form
          layout="vertical"
          form={form}
          onValuesChange={(_changed, values) => {
            const nextConfig = eventsConfigFromSettingsFields(draft, values);
            setDraft(nextConfig);
            void save(nextConfig);
          }}
        >
          <div className="page-grid two-column">
            <Form.Item name="enabled" label="Events enabled" valuePropName="checked"><Switch /></Form.Item>
            <Form.Item name="calendarEnabled" label="Calendar export" valuePropName="checked"><Switch /></Form.Item>
            <Form.Item name="timezone" label="Timezone"><Input placeholder="Europe/Lisbon" /></Form.Item>
            <Form.Item name="announcementGroupWid" label="Announcement group override"><Input placeholder="Optional group WID" /></Form.Item>
            <Form.Item name="calendarDirectory" label="Calendar directory"><Input placeholder="calendar" /></Form.Item>
          </div>
        </Form>
      </Card>
      <EventsCalendarCard scopeId={props.scopeId} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} />
      <EventsProfileEditor config={draft} scopeId={props.scopeId} onSaved={(nextConfig) => {
        setDraft(nextConfig);
        void save(nextConfig, 'Event profile saved.');
      }} />
    </Space>
  );
}

function EventsCalendarCard(props: { scopeId: string; refreshKey: number; onAuthLost: () => void }): ReactElement {
  const { message } = App.useApp();
  const info = useOptionalPageData<JsonRecord>(
    props.scopeId ? `/api/v1/plugins/official.events/calendar/${encodeURIComponent(props.scopeId)}` : null,
    props.refreshKey,
    props.onAuthLost
  );
  const rotate = async () => {
    try {
      await api(`/api/v1/plugins/official.events/calendar/${encodeURIComponent(props.scopeId)}/token`, { method: 'POST' });
      message.success('Calendar token rotated.');
      info.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <AsyncBoundary state={info}>
      {(data) => {
        const url = stringValue(data.url);
        return (
          <Card title="Calendar Subscription" extra={<StatusTag value={data.enabled ? 'enabled' : 'disabled'} />}>
            <Space direction="vertical" className="full-width">
              <Descriptions bordered size="small" column={1}>
                <Descriptions.Item label="Token"><StatusTag value={data.tokenConfigured ? 'configured' : 'missing'} /></Descriptions.Item>
                <Descriptions.Item label="URL">{url || 'No subscription URL'}</Descriptions.Item>
              </Descriptions>
              <Space wrap>
                <Button icon={<RefreshCw size={15} />} onClick={() => void rotate()}>Rotate token</Button>
                <Button disabled={!url} icon={<Copy size={15} />} onClick={() => void copyToClipboard(url, message.success, message.error)}>Copy URL</Button>
                <Button disabled={!url} icon={<ExternalLink size={15} />} onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}>Open</Button>
              </Space>
            </Space>
          </Card>
        );
      }}
    </AsyncBoundary>
  );
}

function EventsProfileEditor(props: {
  config: JsonRecord;
  scopeId: string;
  onSaved: (nextConfig: JsonRecord) => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const profiles = useMemo(() => eventProfiles(props.config), [props.config]);
  const [selectedId, setSelectedId] = useState('');
  const selected = profiles.find((profile) => stringValue(profile.id) === selectedId) ?? profiles[0] ?? defaultEventProfile('event');

  useEffect(() => {
    if (!profiles.some((profile) => stringValue(profile.id) === selectedId)) {
      setSelectedId(stringValue(profiles[0]?.id, 'event'));
    }
  }, [profiles, selectedId]);

  useEffect(() => {
    form.setFieldsValue(eventProfileFields(selected));
  }, [form, selected]);

  const saveProfile = async () => {
    try {
      const values = await form.validateFields();
      const profile = eventProfileFromFields(values);
      const nextProfiles = upsertProfile(profiles, stringValue(selected.id), profile);
      props.onSaved({ ...props.config, eventProfiles: nextProfiles });
      setSelectedId(stringValue(profile.id));
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const addProfile = () => {
    const profile = defaultEventProfile(uniqueProfileId(profiles, 'event'));
    props.onSaved({ ...props.config, eventProfiles: [...profiles, profile] });
    setSelectedId(stringValue(profile.id));
  };

  const deleteProfile = () => {
    if (profiles.length <= 1) {
      message.error('At least one event profile is required.');
      return;
    }
    modal.confirm({
      title: 'Delete event profile',
      content: `Delete ${stringValue(selected.label ?? selected.id)} from ${props.scopeId}?`,
      okButtonProps: { danger: true },
      onOk: () => {
        const nextProfiles = profiles.filter((profile) => stringValue(profile.id) !== stringValue(selected.id));
        props.onSaved({ ...props.config, eventProfiles: nextProfiles });
        setSelectedId(stringValue(nextProfiles[0]?.id));
      }
    });
  };

  return (
    <Card title="Event Profiles">
      <Space direction="vertical" size="large" className="full-width">
        <Space wrap>
          <Select
            value={stringValue(selected.id)}
            style={{ minWidth: 280 }}
            options={profiles.map((profile) => ({ value: stringValue(profile.id), label: eventProfileLabel(profile) }))}
            onChange={setSelectedId}
          />
          <Button icon={<Plus size={15} />} onClick={addProfile}>Add profile</Button>
          <Button danger icon={<Trash2 size={15} />} onClick={deleteProfile}>Delete profile</Button>
        </Space>
        <Form layout="vertical" form={form}>
          <div className="page-grid two-column">
            <Form.Item name="id" label="Profile ID" rules={[{ required: true, pattern: /^[a-z][a-z0-9-]*$/ }]}><Input /></Form.Item>
            <Form.Item name="label" label="Label" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item name="permission" label="Permission"><Input placeholder="events.create.climbing" /></Form.Item>
            <Form.Item name="startsAtQuestionKey" label="Date question key" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item name="pollTitleTemplate" label="Poll title template" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item name="groupTitleTemplate" label="Group title template" rules={[{ required: true }]}><Input /></Form.Item>
            <Form.Item name="closeOffsetHoursBeforeStart" label="Poll close offset hours"><InputNumber min={0} max={720} className="full-width" /></Form.Item>
            <Form.Item name="cleanupOffsetHoursAfterStart" label="Cleanup offset hours"><InputNumber min={0} max={8760} className="full-width" /></Form.Item>
            <Form.Item name="calendarDurationMinutes" label="Calendar duration minutes"><InputNumber min={1} max={10080} className="full-width" /></Form.Item>
            <Form.Item name="calendarLocationQuestionKey" label="Calendar location question"><Input /></Form.Item>
          </div>
          <Form.Item name="allowMultipleAnswers" label="Allow multiple poll answers" valuePropName="checked"><Switch /></Form.Item>
          <Form.Item name="calendarDescriptionTemplate" label="Calendar description template"><Input.TextArea rows={3} /></Form.Item>
          <Form.Item name="questionsJson" label="Questions" rules={[{ required: true }]}><Input.TextArea rows={8} /></Form.Item>
          <Form.Item name="responseClassesJson" label="Response classes" rules={[{ required: true }]}><Input.TextArea rows={6} /></Form.Item>
          <Form.Item name="optionsJson" label="Poll options" rules={[{ required: true }]}><Input.TextArea rows={6} /></Form.Item>
          <Button type="primary" icon={<CheckCircle2 size={15} />} onClick={() => void saveProfile()}>Save profile</Button>
        </Form>
      </Space>
    </Card>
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

function controlById(controls: ControlValueResponse[], id: string): ControlValueResponse | undefined {
  return controls.find((control) => control.descriptor.id === id);
}

function scopeLabel(scope: JsonRecord): string {
  return [scope.name ?? scope.id ?? 'Scope', scope.kind, scope.id].filter(Boolean).map(String).join(' / ');
}

function stringList(value: unknown): string[] {
  return asArray(value).map(String).filter(Boolean);
}

function eventsSettingsFields(config: JsonRecord): JsonRecord {
  const calendar = asRecord(config.calendar);
  return {
    enabled: config.enabled === true,
    timezone: stringValue(config.timezone, 'UTC'),
    announcementGroupWid: stringValue(config.announcementGroupWid),
    calendarEnabled: calendar.enabled !== false,
    calendarDirectory: stringValue(calendar.directory, 'calendar')
  };
}

function eventsConfigFromSettingsFields(base: JsonRecord, values: JsonRecord): JsonRecord {
  const calendar = asRecord(base.calendar);
  return {
    ...base,
    enabled: values.enabled === true,
    timezone: stringValue(values.timezone, 'UTC'),
    announcementGroupWid: stringValue(values.announcementGroupWid),
    calendar: {
      ...calendar,
      enabled: values.calendarEnabled === true,
      directory: stringValue(values.calendarDirectory, 'calendar')
    }
  };
}

function eventProfiles(config: JsonRecord): JsonRecord[] {
  const profiles = asArray(config.eventProfiles).map(asRecord);
  return profiles.length ? profiles : [defaultEventProfile('event')];
}

function eventProfileFields(profile: JsonRecord): JsonRecord {
  const poll = asRecord(profile.poll);
  const group = asRecord(profile.group);
  const calendar = asRecord(profile.calendar);
  return {
    id: stringValue(profile.id, 'event'),
    label: stringValue(profile.label, 'Event'),
    permission: stringValue(profile.permission),
    startsAtQuestionKey: stringValue(profile.startsAtQuestionKey, 'startsAt'),
    pollTitleTemplate: stringValue(poll.titleTemplate, '{profileLabel}: {weekday}, {dd}-{mm}-{yy}'),
    groupTitleTemplate: stringValue(group.titleTemplate, '{profileLabel}: {weekday}, {dd}-{mm}-{yy}'),
    closeOffsetHoursBeforeStart: Number(poll.closeOffsetHoursBeforeStart ?? 8),
    cleanupOffsetHoursAfterStart: Number(group.cleanupOffsetHoursAfterStart ?? 48),
    calendarDurationMinutes: Number(calendar.durationMinutes ?? 240),
    calendarLocationQuestionKey: stringValue(calendar.locationQuestionKey),
    calendarDescriptionTemplate: stringValue(calendar.descriptionTemplate),
    allowMultipleAnswers: poll.allowMultipleAnswers === true,
    questionsJson: JSON.stringify(asArray(profile.questions), null, 2),
    responseClassesJson: JSON.stringify(asArray(poll.responseClasses), null, 2),
    optionsJson: JSON.stringify(asArray(poll.options), null, 2)
  };
}

function eventProfileFromFields(values: JsonRecord): JsonRecord {
  return {
    id: stringValue(values.id).trim(),
    label: stringValue(values.label).trim(),
    ...(stringValue(values.permission).trim() ? { permission: stringValue(values.permission).trim() } : {}),
    startsAtQuestionKey: stringValue(values.startsAtQuestionKey, 'startsAt').trim(),
    questions: jsonArrayField(values.questionsJson, 'Questions'),
    poll: {
      titleTemplate: stringValue(values.pollTitleTemplate).trim(),
      responseClasses: jsonArrayField(values.responseClassesJson, 'Response classes'),
      options: jsonArrayField(values.optionsJson, 'Poll options'),
      allowMultipleAnswers: values.allowMultipleAnswers === true,
      closeOffsetHoursBeforeStart: Number(values.closeOffsetHoursBeforeStart ?? 8)
    },
    group: {
      titleTemplate: stringValue(values.groupTitleTemplate).trim(),
      cleanupOffsetHoursAfterStart: Number(values.cleanupOffsetHoursAfterStart ?? 48)
    },
    calendar: {
      durationMinutes: Number(values.calendarDurationMinutes ?? 240),
      ...(stringValue(values.calendarLocationQuestionKey).trim() ? { locationQuestionKey: stringValue(values.calendarLocationQuestionKey).trim() } : {}),
      ...(stringValue(values.calendarDescriptionTemplate).trim() ? { descriptionTemplate: stringValue(values.calendarDescriptionTemplate).trim() } : {})
    }
  };
}

function defaultEventProfile(id: string): JsonRecord {
  return {
    id,
    label: 'Event',
    startsAtQuestionKey: 'startsAt',
    questions: [
      { key: 'startsAt', prompt: 'When', type: 'datetime', required: true },
      { key: 'place', prompt: 'Where', type: 'text', required: true }
    ],
    poll: {
      titleTemplate: '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      responseClasses: [{ id: 'going', label: 'Going', includeInEventGroup: true, includeInAttendanceCount: true }],
      options: [{ id: 'going', label: 'Going', responseClassId: 'going' }],
      allowMultipleAnswers: false,
      closeOffsetHoursBeforeStart: 8
    },
    group: {
      titleTemplate: '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      cleanupOffsetHoursAfterStart: 48
    },
    calendar: {
      durationMinutes: 240,
      locationQuestionKey: 'place'
    }
  };
}

function upsertProfile(profiles: JsonRecord[], previousId: string, profile: JsonRecord): JsonRecord[] {
  const index = profiles.findIndex((candidate) => stringValue(candidate.id) === previousId);
  if (index === -1) return [...profiles, profile];
  return profiles.map((candidate, candidateIndex) => candidateIndex === index ? profile : candidate);
}

function uniqueProfileId(profiles: JsonRecord[], base: string): string {
  const used = new Set(profiles.map((profile) => stringValue(profile.id)));
  let index = profiles.length + 1;
  let candidate = `${base}-${index}`;
  while (used.has(candidate)) {
    index += 1;
    candidate = `${base}-${index}`;
  }
  return candidate;
}

function eventProfileLabel(profile: JsonRecord): string {
  return [profile.label ?? profile.id, profile.id].filter(Boolean).map(String).join(' / ');
}

function jsonArrayField(value: unknown, label: string): unknown[] {
  const parsed = JSON.parse(stringValue(value, '[]'));
  if (!Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON array.`);
  }
  return parsed;
}

async function copyToClipboard(value: string, success: (content: string) => void, error: (content: string) => void): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    success('Copied.');
  } catch (copyError) {
    error(errorMessage(copyError));
  }
}
