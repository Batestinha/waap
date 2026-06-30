import type { DragEvent, ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { App, Button, Card, Checkbox, Descriptions, Drawer, Form, Input, InputNumber, Select, Space, Switch, Tabs, Tag, Typography } from 'antd';
import { CheckCircle2, Copy, Download, ExternalLink, Plus, RefreshCw, Settings, ShieldCheck, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { SchemaForm } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, rowKey, stringValue, type JsonRecord } from '../../components/value';
import type { ControlValueResponse } from '../../types';
import { api, errorMessage } from '../../api/client';

const TRUST_LEVELS = ['VERIFIED', 'LOCAL_DEV', 'UNSAFE'];
const EVENTS_TEMPLATE_TOKEN_MIME = 'application/x-official-events-template-token';
const EVENTS_PROFILE_TEMPLATE_TOKENS = [
  { token: 'profileId', label: 'Profile ID' },
  { token: 'profileLabel', label: 'Profile label' },
  { token: 'creatorDisplayName', label: 'Creator display name' }
];
const EVENTS_DATE_TEMPLATE_TOKENS = [
  { token: 'weekday', label: 'Weekday' },
  { token: 'dd', label: 'Day' },
  { token: 'mm', label: 'Month' },
  { token: 'yy', label: '2-digit year' },
  { token: 'yyyy', label: 'Year' },
  { token: 'hour', label: 'Hour' },
  { token: 'minute', label: 'Minute' }
];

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

interface EventsTemplateVariable {
  token: string;
  label: string;
}

export function PluginsPage(props: RoutedPageProps & { mode: 'catalog' | 'installed' }): ReactElement {
  const store = usePageData<Record<string, unknown>>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const scopes = usePageData<unknown[]>('/api/v1/scopes', props.refreshKey, props.onAuthLost);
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
                { key: 'scopes', label: 'Scopes & Config', children: <PluginScopeEnablement pluginId={props.pluginId} detail={data} scopes={props.scopes} store={props.store} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onChanged={props.onChanged} /> }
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
          const schemaControls = props.pluginId === 'official.events' ? [] : pluginControls;
          return (
            <Space direction="vertical" size="large" className="full-width">
              {props.pluginId === 'official.nl-assistant' ? <NlAssistantProviderPanel controls={data.controls} scopeId={effectiveScopeId} onChanged={controls.reload} /> : null}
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
      <EventsCleanupCard config={draft} onChange={(nextConfig) => {
        setDraft(nextConfig);
        void save(nextConfig, 'Cleanup schedule saved.');
      }} />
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

function EventsCleanupCard(props: { config: JsonRecord; onChange: (nextConfig: JsonRecord) => void }): ReactElement {
  const cleanup = asRecord(props.config.cleanup);
  const delays = asArray(cleanup.retryDelaysMinutes).map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0);
  const lastFailureMessage = stringValue(cleanup.lastFailureMessage);
  const lastFailureAt = stringValue(cleanup.lastFailureAt);
  const update = (nextDelays: number[]) => {
    props.onChange({
      ...props.config,
      cleanup: {
        ...cleanup,
        retryDelaysMinutes: nextDelays
      }
    });
  };
  return (
    <Card title="Cleanup">
      <Space direction="vertical" className="full-width">
        <div className="events-row-list">
          {delays.map((delay, index) => (
            <div className="schema-key-value-row" key={`${delay}-${index}`}>
              <InputNumber
                min={1}
                max={43200}
                value={delay}
                addonAfter="minutes"
                className="full-width"
                onChange={(value) => {
                  const next = delays.map((entry, entryIndex) => entryIndex === index ? Number(value ?? 1) : entry);
                  update(next);
                }}
              />
              <Button danger type="text" icon={<Trash2 size={15} />} onClick={() => update(delays.filter((_, entryIndex) => entryIndex !== index))} />
            </div>
          ))}
        </div>
        <Button icon={<Plus size={15} />} onClick={() => update([...delays, 60])}>Add retry delay</Button>
        {lastFailureMessage || lastFailureAt ? (
          <Descriptions bordered size="small" column={1}>
            <Descriptions.Item label="Last failure">{lastFailureMessage || 'No message'}</Descriptions.Item>
            <Descriptions.Item label="Last failure time">{lastFailureAt || 'Unknown'}</Descriptions.Item>
          </Descriptions>
        ) : null}
      </Space>
    </Card>
  );
}

function EventsProfileEditor(props: {
  config: JsonRecord;
  scopeId: string;
  onSaved: (nextConfig: JsonRecord) => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const profiles = useMemo(() => eventProfiles(props.config), [props.config]);
  const [selectedId, setSelectedId] = useState('');
  const selected = profiles.find((profile) => stringValue(profile.id) === selectedId) ?? profiles[0] ?? defaultEventProfile('event');
  const [draft, setDraft] = useState<EventsProfileDraft>(() => eventProfileDraftFromRecord(selected));

  useEffect(() => {
    if (!profiles.some((profile) => stringValue(profile.id) === selectedId)) {
      setSelectedId(stringValue(profiles[0]?.id, 'event'));
    }
  }, [profiles, selectedId]);

  useEffect(() => {
    setDraft(eventProfileDraftFromRecord(selected));
  }, [selected]);

  const questionOptions = draft.questions.map((question) => ({
    value: question.key,
    label: `${question.prompt || question.key} (${question.key || 'new'})`
  }));
  const datetimeQuestionOptions = draft.questions
    .filter((question) => question.type === 'datetime')
    .map((question) => ({
      value: question.key,
      label: `${question.prompt || question.key} (${question.key || 'new'})`
    }));
  const updatePoll = (patch: Partial<EventsProfileDraft['poll']>) => setDraft((current) => ({
    ...current,
    poll: { ...current.poll, ...patch }
  }));
  const updateGroup = (patch: Partial<EventsProfileDraft['group']>) => setDraft((current) => ({
    ...current,
    group: { ...current.group, ...patch }
  }));
  const updateCalendar = (patch: Partial<EventsProfileDraft['calendar']>) => setDraft((current) => ({
    ...current,
    calendar: { ...current.calendar, ...patch }
  }));

  const saveProfile = async () => {
    try {
      const profile = eventProfileRecordFromDraft(draft);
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
        <div className="events-profile-builder">
          <div className="page-grid two-column">
            <label className="events-field">
              <span>Profile ID</span>
              <Input value={draft.id} onChange={(event) => setDraft({ ...draft, id: event.target.value })} />
            </label>
            <label className="events-field">
              <span>Label</span>
              <Input value={draft.label} onChange={(event) => setDraft({ ...draft, label: event.target.value })} />
            </label>
            <label className="events-field">
              <span>Permission</span>
              <Input value={draft.permission} placeholder="events.create.climbing" onChange={(event) => setDraft({ ...draft, permission: event.target.value })} />
            </label>
            <label className="events-field">
              <span>Date question</span>
              <Select
                value={draft.startsAtQuestionKey || undefined}
                options={datetimeQuestionOptions}
                notFoundContent="Add a datetime question"
                onChange={(value) => setDraft({ ...draft, startsAtQuestionKey: value ?? '' })}
              />
            </label>
          </div>

          <EventsQuestionBuilder questions={draft.questions} onChange={(questions) => setDraft((current) => reconcileEventQuestionReferences(current, questions))} />

          <div className="page-grid two-column">
            <EventsTemplateBuilder
              profile={draft}
              label="Poll title template"
              value={draft.poll.titleTemplate}
              onChange={(titleTemplate) => updatePoll({ titleTemplate })}
            />
            <EventsTemplateBuilder
              profile={draft}
              label="Group title template"
              value={draft.group.titleTemplate}
              onChange={(titleTemplate) => updateGroup({ titleTemplate })}
            />
          </div>

          <div className="events-row-section">
            <div className="events-row-section-head">
              <Typography.Title level={5}>Poll Behavior</Typography.Title>
            </div>
            <div className="page-grid two-column">
              <label className="events-field">
                <span>Poll close offset hours</span>
                <InputNumber min={0} max={720} value={draft.poll.closeOffsetHoursBeforeStart} className="full-width" onChange={(value) => updatePoll({ closeOffsetHoursBeforeStart: Number(value ?? 8) })} />
              </label>
              <label className="events-field">
                <span>Cleanup offset hours</span>
                <InputNumber min={0} max={8760} value={draft.group.cleanupOffsetHoursAfterStart} className="full-width" onChange={(value) => updateGroup({ cleanupOffsetHoursAfterStart: Number(value ?? 48) })} />
              </label>
              <Checkbox checked={draft.poll.allowMultipleAnswers} onChange={(event) => updatePoll({ allowMultipleAnswers: event.target.checked })}>Allow multiple poll answers</Checkbox>
            </div>
          </div>

          <EventsResponseClassBuilder
            responseClasses={draft.poll.responseClasses}
            onChange={(responseClasses) => updatePoll({ responseClasses })}
          />
          <EventsOptionBuilder
            options={draft.poll.options}
            responseClasses={draft.poll.responseClasses}
            onChange={(options) => updatePoll({ options })}
          />

          <div className="events-row-section">
            <div className="events-row-section-head">
              <Typography.Title level={5}>Calendar</Typography.Title>
            </div>
            <div className="page-grid two-column">
              <label className="events-field">
                <span>Duration minutes</span>
                <InputNumber min={1} max={10080} value={draft.calendar.durationMinutes} className="full-width" onChange={(value) => updateCalendar({ durationMinutes: Number(value ?? 240) })} />
              </label>
              <label className="events-field">
                <span>Location question</span>
                <Select
                  allowClear
                  value={draft.calendar.locationQuestionKey || undefined}
                  options={questionOptions}
                  onChange={(value) => updateCalendar({ locationQuestionKey: value ?? '' })}
                />
              </label>
            </div>
            <EventsTemplateBuilder
              profile={draft}
              label="Calendar description template"
              value={draft.calendar.descriptionTemplate}
              multiline
              onChange={(descriptionTemplate) => updateCalendar({ descriptionTemplate })}
            />
          </div>

          <Button type="primary" icon={<CheckCircle2 size={15} />} onClick={() => void saveProfile()}>Save profile</Button>
        </div>
      </Space>
    </Card>
  );
}

function EventsQuestionBuilder(props: {
  questions: EventsQuestionDraft[];
  onChange: (questions: EventsQuestionDraft[]) => void;
}): ReactElement {
  const update = (index: number, patch: Partial<EventsQuestionDraft>) => {
    props.onChange(props.questions.map((question, questionIndex) => questionIndex === index ? { ...question, ...patch } : question));
  };
  return (
    <div className="events-row-section">
      <div className="events-row-section-head">
        <Typography.Title level={5}>Questions</Typography.Title>
        <Button
          icon={<Plus size={15} />}
          onClick={() => props.onChange([...props.questions, {
            key: uniqueDraftId(props.questions, 'question', 'key'),
            prompt: 'Question',
            type: 'text',
            required: true
          }])}
        >
          Add question
        </Button>
      </div>
      <div className="events-row-list">
        {props.questions.map((question, index) => (
          <div className="events-row-card" key={`${index}-${question.key}`}>
            <div className="events-row-grid">
              <label className="events-field">
                <span>Key</span>
                <Input value={question.key} onChange={(event) => update(index, { key: event.target.value })} />
              </label>
              <label className="events-field">
                <span>Prompt</span>
                <Input value={question.prompt} onChange={(event) => update(index, { prompt: event.target.value })} />
              </label>
              <label className="events-field">
                <span>Type</span>
                <Select
                  value={question.type}
                  options={[
                    { value: 'text', label: 'Text' },
                    { value: 'datetime', label: 'Date and time' }
                  ]}
                  onChange={(value) => update(index, { type: value })}
                />
              </label>
              <Checkbox checked={question.required} onChange={(event) => update(index, { required: event.target.checked })}>Required</Checkbox>
              <Button danger type="text" icon={<Trash2 size={15} />} onClick={() => props.onChange(props.questions.filter((_, questionIndex) => questionIndex !== index))}>Remove</Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function EventsResponseClassBuilder(props: {
  responseClasses: EventsResponseClassDraft[];
  onChange: (responseClasses: EventsResponseClassDraft[]) => void;
}): ReactElement {
  const update = (index: number, patch: Partial<EventsResponseClassDraft>) => {
    props.onChange(props.responseClasses.map((responseClass, responseClassIndex) => responseClassIndex === index ? { ...responseClass, ...patch } : responseClass));
  };
  return (
    <div className="events-row-section">
      <div className="events-row-section-head">
        <Typography.Title level={5}>Response Classes</Typography.Title>
        <Button
          icon={<Plus size={15} />}
          onClick={() => props.onChange([...props.responseClasses, {
            id: uniqueDraftId(props.responseClasses, 'response', 'id'),
            label: 'Response',
            includeInEventGroup: false,
            includeInAttendanceCount: false
          }])}
        >
          Add class
        </Button>
      </div>
      <div className="events-row-list">
        {props.responseClasses.map((responseClass, index) => (
          <div className="events-row-card" key={`${index}-${responseClass.id}`}>
            <div className="events-row-grid">
              <label className="events-field">
                <span>ID</span>
                <Input value={responseClass.id} onChange={(event) => update(index, { id: event.target.value })} />
              </label>
              <label className="events-field">
                <span>Label</span>
                <Input value={responseClass.label} onChange={(event) => update(index, { label: event.target.value })} />
              </label>
              <Checkbox checked={responseClass.includeInEventGroup} onChange={(event) => update(index, { includeInEventGroup: event.target.checked })}>Event group</Checkbox>
              <Checkbox checked={responseClass.includeInAttendanceCount} onChange={(event) => update(index, { includeInAttendanceCount: event.target.checked })}>Attendance count</Checkbox>
              <Button danger type="text" icon={<Trash2 size={15} />} onClick={() => props.onChange(props.responseClasses.filter((_, responseClassIndex) => responseClassIndex !== index))}>Remove</Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function EventsOptionBuilder(props: {
  options: EventsOptionDraft[];
  responseClasses: EventsResponseClassDraft[];
  onChange: (options: EventsOptionDraft[]) => void;
}): ReactElement {
  const responseClassOptions = props.responseClasses.map((responseClass) => ({ value: responseClass.id, label: responseClass.label || responseClass.id }));
  const defaultResponseClassId = props.responseClasses[0]?.id ?? '';
  const update = (index: number, patch: Partial<EventsOptionDraft>) => {
    props.onChange(props.options.map((option, optionIndex) => optionIndex === index ? { ...option, ...patch } : option));
  };
  return (
    <div className="events-row-section">
      <div className="events-row-section-head">
        <Typography.Title level={5}>Poll Options</Typography.Title>
        <Button
          icon={<Plus size={15} />}
          onClick={() => props.onChange([...props.options, {
            id: uniqueDraftId(props.options, 'option', 'id'),
            label: 'Option',
            responseClassId: defaultResponseClassId
          }])}
        >
          Add option
        </Button>
      </div>
      <div className="events-row-list">
        {props.options.map((option, index) => (
          <div className="events-row-card" key={`${index}-${option.id}`}>
            <div className="events-row-grid">
              <label className="events-field">
                <span>ID</span>
                <Input value={option.id} onChange={(event) => update(index, { id: event.target.value })} />
              </label>
              <label className="events-field">
                <span>Label</span>
                <Input value={option.label} onChange={(event) => update(index, { label: event.target.value })} />
              </label>
              <label className="events-field">
                <span>Response class</span>
                <Select value={option.responseClassId || undefined} options={responseClassOptions} onChange={(value) => update(index, { responseClassId: value ?? '' })} />
              </label>
              <Button danger type="text" icon={<Trash2 size={15} />} onClick={() => props.onChange(props.options.filter((_, optionIndex) => optionIndex !== index))}>Remove</Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function EventsTemplateBuilder(props: {
  profile: EventsProfileDraft;
  label: string;
  value: string;
  multiline?: boolean;
  onChange: (value: string) => void;
}): ReactElement {
  const variables = eventsTemplateVariables(props.profile);
  const insertToken = (token: string, target?: EventTarget | null) => {
    const value = props.value ?? '';
    const text = `{${token}}`;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      const start = target.selectionStart ?? value.length;
      const end = target.selectionEnd ?? start;
      props.onChange(`${value.slice(0, start)}${text}${value.slice(end)}`);
      return;
    }
    props.onChange(`${value}${text}`);
  };
  const onDragStart = (event: DragEvent<HTMLElement>, token: string) => {
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData(EVENTS_TEMPLATE_TOKEN_MIME, token);
    event.dataTransfer.setData('text/plain', `{${token}}`);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const token = event.dataTransfer.getData(EVENTS_TEMPLATE_TOKEN_MIME);
    if (!token) return;
    event.preventDefault();
    insertToken(token, event.target);
  };
  return (
    <div className="events-template-builder" data-events-template-builder onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
      <div className="events-template-head">
        <Typography.Text strong>{props.label}</Typography.Text>
        <Typography.Text type="secondary">{renderEventsTemplatePreview(props.value, props.profile)}</Typography.Text>
      </div>
      {props.multiline ? (
        <Input.TextArea rows={3} value={props.value} onChange={(event) => props.onChange(event.target.value)} />
      ) : (
        <Input value={props.value} onChange={(event) => props.onChange(event.target.value)} />
      )}
      <div className="events-token-palette">
        {variables.map((variable) => (
          <Button
            key={variable.token}
            size="small"
            className="events-token-button"
            draggable
            onDragStart={(event) => onDragStart(event, variable.token)}
            onClick={() => insertToken(variable.token)}
          >
            <span>{`{${variable.token}}`}</span>
            <small>{variable.label}</small>
          </Button>
        ))}
      </div>
    </div>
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

function eventProfileDraftFromRecord(profile: JsonRecord): EventsProfileDraft {
  const fallback = defaultEventProfileDraft(stringValue(profile.id, 'event'));
  const poll = asRecord(profile.poll);
  const group = asRecord(profile.group);
  const calendar = asRecord(profile.calendar);
  const questions = asArray(profile.questions)
    .map(asRecord)
    .map((question) => ({
      key: stringValue(question.key),
      prompt: stringValue(question.prompt),
      type: stringValue(question.type, 'text') === 'datetime' ? 'datetime' as const : 'text' as const,
      required: question.required !== false
    }))
    .filter((question) => question.key || question.prompt);
  const responseClasses = asArray(poll.responseClasses)
    .map(asRecord)
    .map((responseClass) => ({
      id: stringValue(responseClass.id),
      label: stringValue(responseClass.label),
      includeInEventGroup: responseClass.includeInEventGroup === true,
      includeInAttendanceCount: responseClass.includeInAttendanceCount === true
    }))
    .filter((responseClass) => responseClass.id || responseClass.label);
  const defaultResponseClassId = stringValue(responseClasses[0]?.id, fallback.poll.responseClasses[0]?.id);
  const options = asArray(poll.options)
    .map(asRecord)
    .map((option) => ({
      id: stringValue(option.id),
      label: stringValue(option.label),
      responseClassId: stringValue(option.responseClassId, defaultResponseClassId)
    }))
    .filter((option) => option.id || option.label);
  return {
    id: stringValue(profile.id, 'event'),
    label: stringValue(profile.label, 'Event'),
    permission: stringValue(profile.permission),
    startsAtQuestionKey: stringValue(profile.startsAtQuestionKey, 'startsAt'),
    questions: questions.length ? questions : fallback.questions,
    poll: {
      titleTemplate: stringValue(poll.titleTemplate, fallback.poll.titleTemplate),
      responseClasses: responseClasses.length ? responseClasses : fallback.poll.responseClasses,
      options: options.length ? options : fallback.poll.options,
      allowMultipleAnswers: poll.allowMultipleAnswers === true,
      closeOffsetHoursBeforeStart: Number(poll.closeOffsetHoursBeforeStart ?? fallback.poll.closeOffsetHoursBeforeStart)
    },
    group: {
      titleTemplate: stringValue(group.titleTemplate, fallback.group.titleTemplate),
      cleanupOffsetHoursAfterStart: Number(group.cleanupOffsetHoursAfterStart ?? fallback.group.cleanupOffsetHoursAfterStart)
    },
    calendar: {
      durationMinutes: Number(calendar.durationMinutes ?? fallback.calendar.durationMinutes),
      locationQuestionKey: stringValue(calendar.locationQuestionKey, fallback.calendar.locationQuestionKey),
      descriptionTemplate: stringValue(calendar.descriptionTemplate, fallback.calendar.descriptionTemplate)
    }
  };
}

function eventProfileRecordFromDraft(draft: EventsProfileDraft): JsonRecord {
  const id = draft.id.trim();
  const label = draft.label.trim();
  const permission = draft.permission.trim();
  const questions = draft.questions.map((question) => ({
    key: question.key.trim(),
    prompt: question.prompt.trim(),
    type: question.type,
    required: question.required
  })).filter((question) => question.key || question.prompt);
  const responseClasses = draft.poll.responseClasses.map((responseClass) => ({
    id: responseClass.id.trim(),
    label: responseClass.label.trim(),
    includeInEventGroup: responseClass.includeInEventGroup,
    includeInAttendanceCount: responseClass.includeInAttendanceCount
  })).filter((responseClass) => responseClass.id || responseClass.label);
  const responseClassIds = new Set(responseClasses.map((responseClass) => responseClass.id));
  const options = draft.poll.options.map((option) => ({
    id: option.id.trim(),
    label: option.label.trim(),
    responseClassId: option.responseClassId.trim()
  })).filter((option) => option.id || option.label);
  validateEventProfileDraft({
    id,
    label,
    permission,
    startsAtQuestionKey: draft.startsAtQuestionKey.trim(),
    questions,
    poll: {
      ...draft.poll,
      titleTemplate: draft.poll.titleTemplate.trim(),
      responseClasses,
      options,
      closeOffsetHoursBeforeStart: Number(draft.poll.closeOffsetHoursBeforeStart)
    },
    group: {
      titleTemplate: draft.group.titleTemplate.trim(),
      cleanupOffsetHoursAfterStart: Number(draft.group.cleanupOffsetHoursAfterStart)
    },
    calendar: {
      durationMinutes: Number(draft.calendar.durationMinutes),
      locationQuestionKey: draft.calendar.locationQuestionKey.trim(),
      descriptionTemplate: draft.calendar.descriptionTemplate.trim()
    }
  }, responseClassIds);
  const calendar: JsonRecord = {
    durationMinutes: Number(draft.calendar.durationMinutes)
  };
  if (draft.calendar.locationQuestionKey.trim()) {
    calendar.locationQuestionKey = draft.calendar.locationQuestionKey.trim();
  }
  if (draft.calendar.descriptionTemplate.trim()) {
    calendar.descriptionTemplate = draft.calendar.descriptionTemplate.trim();
  }
  const record: JsonRecord = {
    id,
    label,
    startsAtQuestionKey: draft.startsAtQuestionKey.trim(),
    questions,
    poll: {
      titleTemplate: draft.poll.titleTemplate.trim(),
      responseClasses,
      options,
      allowMultipleAnswers: draft.poll.allowMultipleAnswers,
      closeOffsetHoursBeforeStart: Number(draft.poll.closeOffsetHoursBeforeStart)
    },
    group: {
      titleTemplate: draft.group.titleTemplate.trim(),
      cleanupOffsetHoursAfterStart: Number(draft.group.cleanupOffsetHoursAfterStart)
    },
    calendar
  };
  if (permission) {
    record.permission = permission;
  }
  return record;
}

function defaultEventProfileDraft(id: string): EventsProfileDraft {
  return {
    id,
    label: 'Event',
    permission: '',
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
      locationQuestionKey: 'place',
      descriptionTemplate: ''
    }
  };
}

function defaultEventProfile(id: string): JsonRecord {
  return eventProfileRecordFromDraft(defaultEventProfileDraft(id));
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

function reconcileEventQuestionReferences(current: EventsProfileDraft, questions: EventsQuestionDraft[]): EventsProfileDraft {
  const questionKeys = new Set(questions.map((question) => question.key).filter(Boolean));
  const firstDatetime = questions.find((question) => question.type === 'datetime')?.key ?? '';
  const firstQuestion = questions[0]?.key ?? '';
  return {
    ...current,
    questions,
    startsAtQuestionKey: questionKeys.has(current.startsAtQuestionKey) ? current.startsAtQuestionKey : firstDatetime,
    calendar: {
      ...current.calendar,
      locationQuestionKey: current.calendar.locationQuestionKey && questionKeys.has(current.calendar.locationQuestionKey)
        ? current.calendar.locationQuestionKey
        : firstQuestion
    }
  };
}

function eventsTemplateVariables(profile: EventsProfileDraft): EventsTemplateVariable[] {
  const questionVariables = profile.questions
    .filter((question) => question.key)
    .map((question) => ({ token: question.key, label: question.prompt || question.key }));
  return [...questionVariables, ...EVENTS_PROFILE_TEMPLATE_TOKENS, ...EVENTS_DATE_TEMPLATE_TOKENS];
}

function renderEventsTemplatePreview(template: string, profile: EventsProfileDraft): string {
  if (!template.trim()) return 'No preview';
  const samples = new Map<string, string>([
    ['profileId', profile.id || 'event'],
    ['profileLabel', profile.label || 'Event'],
    ['creatorDisplayName', 'Operator'],
    ['weekday', 'Sat'],
    ['dd', '18'],
    ['mm', '07'],
    ['yy', '26'],
    ['yyyy', '2026'],
    ['hour', '19'],
    ['minute', '30'],
    ...profile.questions.map((question) => [question.key, question.prompt || question.key] as [string, string])
  ]);
  return template.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (_match, token: string) => samples.get(token) ?? `{${token}}`);
}

function uniqueDraftId<T>(items: T[], base: string, key: keyof T): string {
  const used = new Set(items.map((item) => stringValue(item[key])));
  let index = items.length + 1;
  let candidate = `${base}-${index}`;
  while (used.has(candidate)) {
    index += 1;
    candidate = `${base}-${index}`;
  }
  return candidate;
}

function validateEventProfileDraft(draft: EventsProfileDraft, responseClassIds: Set<string>): void {
  if (!/^[a-z][a-z0-9-]*$/.test(draft.id)) {
    throw new Error('Profile ID must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens.');
  }
  if (!draft.label) {
    throw new Error('Profile label is required.');
  }
  if (!draft.questions.length) {
    throw new Error('Add at least one question.');
  }
  const questionKeys = new Set<string>();
  for (const question of draft.questions) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(question.key)) {
      throw new Error('Question keys must start with a letter and contain only letters, numbers, underscores, and hyphens.');
    }
    if (!question.prompt) {
      throw new Error('Question prompts are required.');
    }
    if (questionKeys.has(question.key)) {
      throw new Error('Question keys must be unique.');
    }
    questionKeys.add(question.key);
  }
  const startsAt = draft.questions.find((question) => question.key === draft.startsAtQuestionKey);
  if (!startsAt || startsAt.type !== 'datetime') {
    throw new Error('Date question must reference a date and time question.');
  }
  if (!draft.poll.titleTemplate) {
    throw new Error('Poll title template is required.');
  }
  if (!draft.group.titleTemplate) {
    throw new Error('Group title template is required.');
  }
  if (!draft.poll.responseClasses.length) {
    throw new Error('Add at least one response class.');
  }
  const seenResponseClasses = new Set<string>();
  for (const responseClass of draft.poll.responseClasses) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(responseClass.id)) {
      throw new Error('Response class IDs must start with a letter and contain only letters, numbers, underscores, and hyphens.');
    }
    if (!responseClass.label) {
      throw new Error('Response class labels are required.');
    }
    if (seenResponseClasses.has(responseClass.id)) {
      throw new Error('Response class IDs must be unique.');
    }
    seenResponseClasses.add(responseClass.id);
  }
  if (!draft.poll.options.length) {
    throw new Error('Add at least one poll option.');
  }
  const seenOptions = new Set<string>();
  for (const option of draft.poll.options) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(option.id)) {
      throw new Error('Poll option IDs must start with a letter and contain only letters, numbers, underscores, and hyphens.');
    }
    if (!option.label) {
      throw new Error('Poll option labels are required.');
    }
    if (seenOptions.has(option.id)) {
      throw new Error('Poll option IDs must be unique.');
    }
    if (!responseClassIds.has(option.responseClassId)) {
      throw new Error('Each poll option must reference a response class.');
    }
    seenOptions.add(option.id);
  }
  if (!Number.isInteger(draft.poll.closeOffsetHoursBeforeStart) || draft.poll.closeOffsetHoursBeforeStart < 0 || draft.poll.closeOffsetHoursBeforeStart > 720) {
    throw new Error('Poll close offset must be between 0 and 720 hours.');
  }
  if (!Number.isInteger(draft.group.cleanupOffsetHoursAfterStart) || draft.group.cleanupOffsetHoursAfterStart < 0 || draft.group.cleanupOffsetHoursAfterStart > 8760) {
    throw new Error('Cleanup offset must be between 0 and 8760 hours.');
  }
  if (!Number.isInteger(draft.calendar.durationMinutes) || draft.calendar.durationMinutes < 1 || draft.calendar.durationMinutes > 10080) {
    throw new Error('Calendar duration must be between 1 and 10080 minutes.');
  }
  if (draft.calendar.locationQuestionKey && !questionKeys.has(draft.calendar.locationQuestionKey)) {
    throw new Error('Calendar location question must reference an existing question.');
  }
  const allowedTokens = new Set([...questionKeys, ...EVENTS_PROFILE_TEMPLATE_TOKENS.map((item) => item.token), ...EVENTS_DATE_TEMPLATE_TOKENS.map((item) => item.token)]);
  for (const [label, template] of [
    ['Poll title template', draft.poll.titleTemplate],
    ['Group title template', draft.group.titleTemplate],
    ['Calendar description template', draft.calendar.descriptionTemplate]
  ] as const) {
    for (const token of template.matchAll(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g)) {
      const tokenName = token[1] ?? '';
      if (!allowedTokens.has(tokenName)) {
        throw new Error(`${label} references unknown token {${tokenName}}.`);
      }
    }
  }
}

async function copyToClipboard(value: string, success: (content: string) => void, error: (content: string) => void): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    success('Copied.');
  } catch (copyError) {
    error(errorMessage(copyError));
  }
}
