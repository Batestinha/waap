import { ContextualTools } from '../plugins/ContextualTools';
import { pluginSettingsPath } from '../../../../pluginSettingsLayout';
import { ProfileUsagePanel, useProfileUsage } from './ProfileUsagePanel';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { TimezoneInput } from '../../components/TimezoneInput';
import type { Key, ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Card, Checkbox, Drawer, Empty, Form, Input, InputNumber, List, Select, Space, Switch, Tabs, Tag, Tree, Typography } from 'antd';
import type { DataNode } from 'antd/es/tree';
import { Copy, Eye, Pencil, Play, Plus, Puzzle, RefreshCw, Settings, ShieldAlert, Trash2 } from 'lucide-react';
import { DangerRow, DangerZone, DetailBody, DetailHeader, EmptyState, EntityRow, FactList, RailHeader, RailList, RowIcon, Section, SplitWorkspace, StatusLabel, useIsPhone } from '../../components/modern';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { EntityRail, EntityWorkspace, WorkbenchLayout } from '../../components/WorkbenchLayout';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { asArray, asRecord, displayNameForRecord, numberValue, rowKey, stringValue, titleCase, type JsonRecord } from '../../components/value';
import type { OperatorConsoleActionDescriptor } from '../../types';

// The community kind is retired (12-01): a community is a GROUP_BUNDLE marked as a member collection.
const SCOPE_KINDS = ['SINGLE_GROUP', 'GROUP_BUNDLE', 'STANDALONE_GROUP', 'GLOBAL'];
type ScopeActionDrawer = 'create' | 'duplicate' | 'rename' | 'delete';
type ScopeConfigDrawer = 'plugins' | 'roles' | 'language' | 'ai' | 'usage' | 'archive' | 'replies';

export function ScopesPage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const phone = useIsPhone();
  const [scopeParams, setScopeParams] = useSearchParams();
  const selectedScopeId = scopeParams.get('scopeId');
  const setSelectedScopeId = (id: string | null) => { const next = new URLSearchParams(scopeParams); id ? next.set('scopeId', id) : next.delete('scopeId'); setScopeParams(next); };
  const [scopeActionDrawer, setScopeActionDrawer] = useState<ScopeActionDrawer | null>(null);
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const tree = useOptionalPageData<Record<string, unknown>>(runtimeBindingId ? withQueryParams('/api/v1/scopes/tree', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const scopeDetail = useOptionalPageData<JsonRecord>(runtimeBindingId && selectedScopeId
    ? withQueryParams('/api/v1/scopes/detail', { runtimeBindingId, scopeId: selectedScopeId })
    : null, props.refreshKey, props.onAuthLost);
  const duplicateArchivePolicy = useOptionalPageData<JsonRecord>(runtimeBindingId && scopeActionDrawer === 'duplicate'
    ? withQueryParams('/api/v1/chat/archive-policy', { runtimeBindingId })
    : null, props.refreshKey, props.onAuthLost);
  const reloadAll = () => {
    scopes.reload();
    tree.reload();
    scopeDetail.reload();
    duplicateArchivePolicy.reload();
  };
  const actions = useOperatorActionRunner(reloadAll, runtimeBindingId);
  const scopeRows = useMemo(() => asArray(scopes.data).map(asRecord), [scopes.data]);
  const treeRows = useMemo(() => flattenScopeTreeRecords(asArray(tree.data?.roots)), [tree.data]);
  const selectedScope = selectedScopeId
    ? scopeRows.find((scope) => stringValue(scope.id) === selectedScopeId) ?? treeRows.find((scope) => stringValue(scope.id) === selectedScopeId) ?? {}
    : {};
  const selectedScopeKind = stringValue(selectedScope.kind);
  const selectedScopeIsRenamable = Boolean(selectedScope.id && selectedScopeKind !== 'GLOBAL');
  const selectedScopeIsDeletable = Boolean(selectedScope.id && selectedScopeKind !== 'GLOBAL');

  const previousRuntime = useRef(runtimeBindingId);
  useEffect(() => {
    if (previousRuntime.current !== runtimeBindingId) { previousRuntime.current = runtimeBindingId; setSelectedScopeId(null); }
  }, [runtimeBindingId]);

  useEffect(() => {
    if (!phone && !selectedScopeId && scopeRows.length) {
      const first = scopeRows.find((scope) => stringValue(scope.kind) !== 'GLOBAL') ?? scopeRows[0];
      if (first) { const next = new URLSearchParams(scopeParams); next.set('scopeId', stringValue(first.id)); setScopeParams(next, { replace: true }); }
    }
  }, [phone, selectedScopeId, scopeRows]);

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Choose a bot at the top of the page to manage its Bot Profiles." />;
  }

  return (
    <>
      <div className="m-page shared-settings-page">
        <SplitWorkspace
          className="shared-settings-split"
          railWidth={320}
          hasDetail={Boolean(phone && selectedScopeId)}
          rail={<>
            <RailHeader title="Bot Profiles" actions={<Button type="primary" size="small" icon={<Plus size={15} />} onClick={() => setScopeActionDrawer('create')}>New</Button>}>
              <span className="m-section-description">The settings library: plugins, language, time zone and AI. Any bot of any crew can use a profile in any chat.</span>
            </RailHeader>
            <RailList label="Bot Profiles">
              <AsyncBoundary state={tree}>
                {(data) => (
                  <ScopeHierarchy
                    roots={asArray(data.roots)}
                    scopes={scopeRows}
                    selectedScopeId={selectedScopeId}
                    onSelectScope={setSelectedScopeId}
                  />
                )}
              </AsyncBoundary>
            </RailList>
          </>}
          detail={selectedScope.id ? <>
            <DetailHeader
              onBack={phone ? () => setSelectedScopeId(null) : undefined}
              backLabel="Back to Bot Profiles"
              leading={<RowIcon><Settings size={18} /></RowIcon>}
              title={scopeLabel(selectedScope) || 'Bot Profile'}
              subtitle={scopeKindLabel(selectedScope.kind)}
              actions={<Space size={4} wrap>
                <Button icon={<Pencil size={15} />} disabled={!selectedScopeIsRenamable} onClick={() => setScopeActionDrawer('rename')} aria-label="Rename"><span className="m-label">Rename</span></Button>
                <Button icon={<Copy size={15} />} disabled={selectedScopeKind === 'GLOBAL'} onClick={() => setScopeActionDrawer('duplicate')} aria-label="Duplicate"><span className="m-label">Duplicate</span></Button>
              </Space>}
            />
            <DetailBody>
              <AsyncBoundary state={scopeDetail}>
                {(data) => (
                  <>
                  <ScopeDetail
                    scope={asRecord(data)}
                    actions={props.actions}
                    runAction={actions.runAction}
                    refreshKey={props.refreshKey}
                    runtimeBindingId={runtimeBindingId}
                    onAuthLost={props.onAuthLost}
                    onChanged={reloadAll}
                  />
                  <ContextualTools {...props} target="profile" targetId={stringValue(data.id)} runtimeBindingId={runtimeBindingId} scopeId={stringValue(data.id)} />
                  </>
                )}
              </AsyncBoundary>
              {selectedScopeIsDeletable ? <DangerZone>
                <DangerRow title="Delete this Bot Profile" description="Removes its plugin settings, roles, language and archive rules. Its groups stay in WhatsApp."
                  action={<Button danger icon={<Trash2 size={15} />} onClick={() => setScopeActionDrawer('delete')}>Delete</Button>} />
              </DangerZone> : null}
            </DetailBody>
          </> : <EmptyState icon={<Settings size={22} />} title="Choose a Bot Profile" description="Each Bot Profile holds the plugins, access, language and archive rules for a set of chats." />}
        />
      </div>
      <CreateScopeDrawer open={scopeActionDrawer === 'create'} onClose={() => setScopeActionDrawer(null)} runAction={actions.runAction} onCreated={setSelectedScopeId} />
      <RenameScopeDrawer
        open={scopeActionDrawer === 'rename'}
        onClose={() => setScopeActionDrawer(null)}
        scope={selectedScope}
        runAction={actions.runAction}
      />
      <DuplicateScopeDrawer
        open={scopeActionDrawer === 'duplicate'}
        source={selectedScope}
        archivePolicy={asRecord((duplicateArchivePolicy.data ?? {}).policy ?? duplicateArchivePolicy.data)}
        onClose={() => setScopeActionDrawer(null)}
        runAction={actions.runAction}
        onCreated={setSelectedScopeId}
      />
      <DeleteScopeDrawer
        open={scopeActionDrawer === 'delete'}
        onClose={() => setScopeActionDrawer(null)}
        scope={selectedScope}
        runAction={actions.runAction}
        onDeleted={() => setSelectedScopeId(null)}
      />
      <ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} />
    </>
  );
}

function ScopeHierarchy(props: {
  roots: unknown[];
  scopes: JsonRecord[];
  selectedScopeId: string | null;
  onSelectScope: (scopeId: string) => void;
}): ReactElement {
  const [query, setQuery] = useState('');
  const [expandedKeys, setExpandedKeys] = useState<Key[]>([]);
  const detailsById = useMemo(() => new Map(props.scopes.map((scope) => [stringValue(scope.id), scope])), [props.scopes]);
  const filteredRoots = useMemo(() => filterScopeTree(props.roots, query, detailsById), [detailsById, props.roots, query]);
  const treeData = useMemo(() => filteredRoots.map((root) => scopeNode(root, props.selectedScopeId, detailsById)), [detailsById, filteredRoots, props.selectedScopeId]);
  const visibleKeys = useMemo(() => scopeTreeKeys(filteredRoots), [filteredRoots]);
  const visibleKeySignature = visibleKeys.join('\0');

  useEffect(() => {
    setExpandedKeys(visibleKeys);
  }, [visibleKeySignature]);

  if (!props.roots.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No Bot Profiles" />;
  }

  return (
    <Space direction="vertical" size="middle" className="full-width scope-hierarchy-panel">
      <Input.Search
        allowClear
        value={query}
        placeholder="Find a Bot Profile"
        onChange={(event) => setQuery(event.target.value)}
      />
      {treeData.length ? (
        <Tree
          blockNode
          showLine
          className="scope-hierarchy-tree"
          treeData={treeData}
          selectedKeys={props.selectedScopeId ? [props.selectedScopeId] : []}
          expandedKeys={expandedKeys}
          onExpand={(keys) => setExpandedKeys(keys)}
          onSelect={(keys) => {
            const key = keys[0];
            if (typeof key === 'string' && key) {
              props.onSelectScope(key);
            }
          }}
        />
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No matching Bot Profiles" />
      )}
    </Space>
  );
}

function CreateScopeDrawer(props: {
  open: boolean;
  onClose: () => void;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
  onCreated: (scopeId: string) => void;
}): ReactElement {
  const [form] = Form.useForm();
  return (
    <Drawer title="Create Bot Profile" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Form layout="vertical" form={form} initialValues={{ kind: 'SINGLE_GROUP' }} onFinish={(values) => void props.runAction<{ scopeId?: unknown }>({
        actionId: 'group.newScope',
        body: values,
        confirm: true,
        confirmTitle: 'Create Bot Profile',
        confirmContent: `Create a Bot Profile named “${values.name}”?`,
        successMessage: 'Bot Profile created.',
        onSuccess: (result) => {
          const scopeId = stringValue(asRecord(result).scopeId);
          if (scopeId) {
            props.onCreated(scopeId);
          }
          form.resetFields();
          props.onClose();
        }
      })}>
        <Form.Item name="kind" label="Kind" rules={[{ required: true }]}><Select options={SCOPE_KINDS.map((value) => ({ value, label: scopeKindLabel(value) }))} /></Form.Item>
        <Form.Item name="name" label="Name" rules={[{ required: true }]}><Input /></Form.Item>
        <Button type="primary" htmlType="submit" icon={<Plus size={16} />}>Create Bot Profile</Button>
      </Form>
    </Drawer>
  );
}

interface DuplicateScopeFormValues {
  name: string;
  copyPlugins: boolean;
  copyLanguage: boolean;
  copyArchivePolicy: boolean;
  copyGroups: boolean;
  copyAccess: boolean;
  copyIdentityPluginConfig: boolean;
}

const DEFAULT_DUPLICATE_SCOPE_OPTIONS: Omit<DuplicateScopeFormValues, 'name'> = {
  copyPlugins: true,
  copyLanguage: true,
  copyArchivePolicy: true,
  copyGroups: false,
  copyAccess: false,
  copyIdentityPluginConfig: false
};

interface RenameScopeFormValues {
  name: string;
}

function RenameScopeDrawer(props: {
  open: boolean;
  onClose: () => void;
  scope: JsonRecord;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}): ReactElement {
  const [form] = Form.useForm<RenameScopeFormValues>();
  const scopeId = stringValue(props.scope.id);
  const scopeKind = stringValue(props.scope.kind);
  const scopeName = stringValue(props.scope.name);
  const nameValue = stringValue(Form.useWatch('name', form));
  const trimmedName = nameValue.trim();
  const canRename = Boolean(scopeId && scopeKind !== 'GLOBAL');

  useEffect(() => {
    if (props.open) {
      form.setFieldsValue({ name: scopeName });
    }
  }, [form, props.open, scopeId, scopeName]);

  return (
    <Drawer title="Rename Bot Profile" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      {!canRename ? (
        <Alert type="warning" showIcon message="Choose an entry other than the account defaults to rename." />
      ) : (
        <Form<RenameScopeFormValues> layout="vertical" form={form} onFinish={(values) => void props.runAction({
          actionId: 'scope.rename',
          body: { scopeId, name: values.name },
          successMessage: 'Bot Profile name saved.',
          onSuccess: () => {
            form.resetFields();
            props.onClose();
          }
        })}>
          <Form.Item label="Bot Profile ID">
            <Input value={scopeId} readOnly />
          </Form.Item>
          <Form.Item name="name" label="Name" rules={[{ required: true, whitespace: true, message: 'Enter a name for this Bot Profile.' }]}>
            <Input autoFocus />
          </Form.Item>
          <Button
            type="primary"
            htmlType="submit"
            icon={<Pencil size={16} />}
            disabled={!trimmedName || trimmedName === scopeName}
          >
            Save name
          </Button>
        </Form>
      )}
    </Drawer>
  );
}

function DuplicateScopeDrawer(props: {
  open: boolean;
  source: JsonRecord;
  archivePolicy: JsonRecord;
  onClose: () => void;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
  onCreated: (scopeId: string) => void;
}): ReactElement {
  const [form] = Form.useForm<DuplicateScopeFormValues>();
  const [options, setOptions] = useState(DEFAULT_DUPLICATE_SCOPE_OPTIONS);
  const sourceScopeId = stringValue(props.source.id);
  const sourceName = stringValue(props.source.name, sourceScopeId || 'Bot Profile');
  const sourceKind = stringValue(props.source.kind);
  const parentLabel = [
    stringValue(props.source.parentName),
    stringValue(props.source.parentScopeId)
  ].filter(Boolean).join(' / ') || 'None (top level)';
  const summary = duplicateScopeSummary(props.source, props.archivePolicy, options);

  useEffect(() => {
    if (!props.open) {
      return;
    }
    const nextValues: DuplicateScopeFormValues = {
      name: `${sourceName} copy`,
      ...DEFAULT_DUPLICATE_SCOPE_OPTIONS
    };
    form.setFieldsValue(nextValues);
    setOptions(DEFAULT_DUPLICATE_SCOPE_OPTIONS);
  }, [form, props.open, sourceName, sourceScopeId]);

  const submit = (values: DuplicateScopeFormValues) => {
    const selectedSummary = summary
      .filter((entry) => entry.selected && entry.count > 0)
      .map((entry) => `${entry.label}: ${entry.count}`)
      .join(', ') || 'no matching configuration records';
    void props.runAction<{ scope?: unknown }>({
      actionId: 'scope.duplicate',
      body: {
        sourceScopeId,
        ...values
      },
      confirm: true,
      confirmTitle: 'Duplicate Bot Profile',
      confirmContent: `Create "${values.name}" from ${scopeLabel(props.source)}? Selected copies: ${selectedSummary}.`,
      successMessage: 'Bot Profile duplicated.',
      onSuccess: (result) => {
        const createdScopeId = stringValue(asRecord(asRecord(result).scope).id);
        if (createdScopeId) {
          props.onCreated(createdScopeId);
        }
        form.resetFields();
        props.onClose();
      }
    });
  };

  return (
    <Drawer title="Duplicate Bot Profile" open={props.open} onClose={props.onClose} width={680} destroyOnClose>
      <Form<DuplicateScopeFormValues>
        layout="vertical"
        form={form}
        onValuesChange={(_changed, values) => setOptions({
          copyPlugins: values.copyPlugins === true,
          copyLanguage: values.copyLanguage === true,
          copyArchivePolicy: values.copyArchivePolicy === true,
          copyGroups: values.copyGroups === true,
          copyAccess: values.copyAccess === true,
          copyIdentityPluginConfig: values.copyIdentityPluginConfig === true
        })}
        onFinish={submit}
      >
        <Form.Item name="name" label="New name" rules={[{ required: true, whitespace: true, message: 'Enter a name for the copy.' }]}>
          <Input autoFocus />
        </Form.Item>
        <Form.Item label="Kind"><Input value={sourceKind} readOnly /></Form.Item>
        <Form.Item label="Parent"><Input value={parentLabel} readOnly /></Form.Item>

        <Typography.Title level={5}>Configuration to copy</Typography.Title>
        <Form.Item name="copyPlugins" valuePropName="checked">
          <Checkbox>Plugin enablement and configuration</Checkbox>
        </Form.Item>
        <Form.Item name="copyLanguage" valuePropName="checked">
          <Checkbox>Language-pack installations, locale and timezone</Checkbox>
        </Form.Item>
        <Form.Item name="copyArchivePolicy" valuePropName="checked">
          <Checkbox>Archive policy and explicit enrollment</Checkbox>
        </Form.Item>
        <Form.Item name="copyIdentityPluginConfig" valuePropName="checked">
          <Checkbox>Identity-specific plugin configuration</Checkbox>
        </Form.Item>
        <Form.Item name="copyGroups" valuePropName="checked">
          <Checkbox>Direct group attachments</Checkbox>
        </Form.Item>
        <Form.Item name="copyAccess" valuePropName="checked">
          <Checkbox>Active role assignments and permission overrides</Checkbox>
        </Form.Item>

        {options.copyIdentityPluginConfig ? (
          <Alert
            type="info"
            showIcon
            message="Identity-specific plugin settings will be copied"
            description="Copies the original entry’s own configuration."
          />
        ) : null}
        {options.copyGroups ? (
          <Alert
            type="warning"
            showIcon
            message="Direct group attachments will be shared"
            description="The new entry links to the same directly linked groups."
          />
        ) : null}
        {options.copyAccess ? (
          <Alert
            type="warning"
            showIcon
            message="Current access grants will be copied"
            description="Only non-revoked, unexpired role assignments and permission overrides are copied."
          />
        ) : null}

        <Card title="Copy summary" size="small">
          <List
            size="small"
            dataSource={summary}
            renderItem={(entry) => (
              <List.Item extra={<Tag color={entry.selected ? 'blue' : 'default'}>{entry.selected ? entry.count : 'off'}</Tag>}>
                <Typography.Text {...(!entry.selected ? { type: 'secondary' as const } : {})}>{entry.label}</Typography.Text>
              </List.Item>
            )}
          />
          <Typography.Text type="secondary">
            Children, plugin data, quotas, flow sessions, assistant threads, rate limits, audits, and history are never copied.
          </Typography.Text>
        </Card>

        <Button
          type="primary"
          htmlType="submit"
          icon={<Copy size={16} />}
          disabled={!sourceScopeId || sourceKind === 'GLOBAL'}
        >
          Duplicate Bot Profile
        </Button>
      </Form>
    </Drawer>
  );
}

function duplicateScopeSummary(
  scope: JsonRecord,
  archivePolicy: JsonRecord,
  options: Omit<DuplicateScopeFormValues, 'name'>
): Array<{ key: string; label: string; count: number; selected: boolean }> {
  const now = Date.now();
  const scopeId = stringValue(scope.id);
  const activeAssignments = asArray(scope.roleAssignments).map(asRecord).filter((assignment) =>
    !stringValue(assignment.revokedAt) && unexpiredAt(assignment.expiresAt, now));
  const activeOverrides = asArray(scope.permissionOverrides).map(asRecord).filter((override) =>
    unexpiredAt(override.expiresAt, now));
  const directGroups = asArray(scope.groups).map(asRecord).filter((group) =>
    group.directlyAttached === true && !stringValue(group.inheritedFromCommunityGroupId));
  const sourceArchivePolicy = asRecord(asRecord(archivePolicy.scopePolicies)[scopeId]);
  const archivePolicyCount = Object.keys(sourceArchivePolicy).length > 0 ? 1 : 0;
  const archiveEnrollmentCount = asArray(archivePolicy.scopeIds).map(String).includes(scopeId) ? 1 : 0;
  return [
    { key: 'plugins', label: 'Plugin instances', count: asArray(scope.pluginInstances).length, selected: options.copyPlugins },
    { key: 'identity-plugin-config', label: 'Identity plugin configurations', count: asArray(scope.pluginIdentityConfigs).length, selected: options.copyIdentityPluginConfig },
    { key: 'language-packs', label: 'Language-pack installations', count: asArray(scope.languagePacks).length, selected: options.copyLanguage },
    { key: 'locale-preferences', label: 'Locale preferences', count: asArray(scope.localePreferences).length, selected: options.copyLanguage },
    { key: 'archive-policy', label: 'Archive policy entries', count: archivePolicyCount, selected: options.copyArchivePolicy },
    { key: 'archive-enrollment', label: 'Explicit archive enrollments', count: archiveEnrollmentCount, selected: options.copyArchivePolicy },
    { key: 'groups', label: 'Direct group attachments', count: directGroups.length, selected: options.copyGroups },
    { key: 'roles', label: 'Active role assignments', count: activeAssignments.length, selected: options.copyAccess },
    { key: 'overrides', label: 'Active permission overrides', count: activeOverrides.length, selected: options.copyAccess }
  ];
}

function unexpiredAt(value: unknown, now: number): boolean {
  const raw = stringValue(value);
  if (!raw) {
    return true;
  }
  const timestamp = new Date(raw).getTime();
  return Number.isFinite(timestamp) && timestamp > now;
}

interface DeleteScopeFormValues {
  confirmationText: string;
}

function DeleteScopeDrawer(props: {
  open: boolean;
  onClose: () => void;
  scope: JsonRecord;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
  onDeleted: () => void;
}): ReactElement {
  const [form] = Form.useForm<DeleteScopeFormValues>();
  const scopeId = stringValue(props.scope.id);
  const scopeKind = stringValue(props.scope.kind);
  const scopeName = stringValue(props.scope.name, scopeId || 'Bot Profile');
  const confirmationText = stringValue(Form.useWatch('confirmationText', form));
  const canDelete = Boolean(scopeId && scopeKind !== 'GLOBAL');
  useEffect(() => {
    if (props.open) {
      form.resetFields();
    }
  }, [form, props.open, scopeId]);

  return (
    <Drawer title="Delete this Bot Profile" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      {!canDelete ? (
        <Alert type="warning" showIcon message="The account defaults are required." />
      ) : (
        <Form<DeleteScopeFormValues> layout="vertical" form={form} onFinish={() => void props.runAction({
          actionId: 'scope.delete',
          body: { scopeId, confirm: true },
          successMessage: 'Bot Profile deleted.',
          validateResult: validateScopeDeleteResult,
          onSuccess: () => {
            form.resetFields();
            props.onDeleted();
            props.onClose();
          }
        })}>
          <Alert
            type="warning"
            showIcon
            message={`Delete ${scopeName}?`}
            description="Its plugin settings, roles, language and archive rules are deleted. Its groups stay in WhatsApp and lose these settings."
          />
          <Form.Item
            name="confirmationText"
            label={`Type ${scopeName} to confirm`}
            rules={[
              { required: true, message: 'Type the name to confirm.' },
              {
                validator: (_rule, value) => stringValue(value).trim() === scopeName.trim()
                  ? Promise.resolve()
                  : Promise.reject(new Error('The name does not match.'))
              }
            ]}
          >
            <Input autoFocus autoComplete="off" />
          </Form.Item>
          <Button danger htmlType="submit" icon={<Trash2 size={16} />} disabled={confirmationText.trim() !== scopeName.trim()}>Delete</Button>
      </Form>
      )}
    </Drawer>
  );
}

function validateScopeDeleteResult(result: unknown): string | null {
  const record = asRecord(result);
  if (record.deleted === true) {
    return null;
  }

  const scopeId = stringValue(record.scopeId, 'the selected entry');
  const blockers = formatScopeDeleteBlockers(asRecord(record.blockers));
  return blockers
    ? `Bot Profile ${scopeId} could not be deleted. Related data remains: ${blockers}.`
    : `Bot Profile ${scopeId} could not be deleted.`;
}

function formatScopeDeleteBlockers(blockers: JsonRecord): string {
  const entries: Array<[string, string]> = [
    ['children', 'children'],
    ['groups', 'groups'],
    ['pluginInstances', 'plugin instances'],
    ['pluginIdentityConfigs', 'plugin identity config'],
    ['pluginDataRecords', 'plugin data'],
    ['roleAssignments', 'role assignments'],
    ['permissionOverrides', 'permission overrides'],
    ['languagePackInstallations', 'language packs'],
    ['localePreferences', 'locale preferences']
  ];
  return entries
    .map(([key, label]) => ({ label, count: numberValue(blockers[key]) }))
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.label}=${entry.count}`)
    .join(', ');
}

export function ScopeDetail(props: {
  scope: JsonRecord;
  actions: OperatorConsoleActionDescriptor[];
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
  refreshKey: number;
  runtimeBindingId: string;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const [params] = useSearchParams();
  const scopeId = stringValue(props.scope.id);
  const requestedTab = params.get('scopeTab');
  const linkedTab = params.get('scopeId') === scopeId && (requestedTab === 'ai' || requestedTab === 'language' || requestedTab === 'archive' || requestedTab === 'replies')
    ? requestedTab : 'plugins';
  const [activeDrawer, setActiveDrawer] = useState<ScopeConfigDrawer>(linkedTab);
  const pluginStore = useOptionalPageData<JsonRecord>(activeDrawer === 'plugins'
    ? withQueryParams('/api/v1/plugin-store/installed', { runtimeBindingId: props.runtimeBindingId })
    : null, props.refreshKey, props.onAuthLost);
  const language = useOptionalPageData<JsonRecord>(activeDrawer === 'language'
    ? withQueryParams('/api/v1/language-packs/control-panel', { runtimeBindingId: props.runtimeBindingId })
    : null, props.refreshKey, props.onAuthLost);
  useEffect(() => {
    setActiveDrawer(linkedTab);
  }, [scopeId, linkedTab]);

  const memberCollection = props.scope.memberCollection === true;
  const isGlobal = stringValue(props.scope.kind) === 'GLOBAL';
  // Bot Profiles on: a profile is settings only; members, archive and roles belong to communities and groups.
  const { usage } = useProfileUsage(scopeId);
  const library = usage?.profilesV2 === true;
  return <Space direction="vertical" size="large" className="full-width">
    <ScopeSummaryPanel scope={props.scope} />
    {library && !isGlobal ? <Typography.Text type="secondary">Settings only: any bot of any crew can use it in any chat. Members, archive access and roles
      belong to communities and groups (Communities &amp; groups).</Typography.Text> : null}
    {isGlobal ? <Typography.Text type="secondary">Bot defaults: this bot's own replies and settings wherever no profile applies.</Typography.Text>
      : library ? null : <Space align="start">
      <Switch size="small" checked={memberCollection} aria-label="Member collection"
        onChange={next => void props.runAction({ actionId: 'scope.member-collection', body: { scopeId, memberCollection: next }, confirm: true,
          confirmTitle: next ? 'Make this a member collection?' : 'Stop treating this as a member collection?',
          confirmContent: next ? 'People in any of its groups will count as its members, for example for one welcome per person.'
            : 'Its groups\' people will count per group again: a newcomer to a second group may be welcomed again.',
          successMessage: next ? 'People in its groups now count as its members.' : 'Its groups\' people no longer count as its members.' }).then(props.onChanged)} />
      <span><Typography.Text>Member collection</Typography.Text><br />
        <Typography.Text type="secondary">People in any of its groups count as its members: one welcome per person, member preferences, and groups added under it join it.</Typography.Text></span>
    </Space>}
    <Tabs activeKey={activeDrawer} onChange={key => setActiveDrawer(key as ScopeConfigDrawer)} items={[
      { key:'plugins', label:'Plugins', children:<AsyncBoundary state={pluginStore}>{data => <ScopePluginPanel scope={props.scope} pluginStore={asRecord(data)} runtimeBindingId={props.runtimeBindingId} />}</AsyncBoundary> },
      ...(!isGlobal ? [{ key:'replies', label:'Replies', children:<Button href={withQueryParams('/bots/profile-replies', {
        scopeId, runtimeBindingId: props.runtimeBindingId
      })}>Edit profile replies and notices</Button> }] : []),
      { key:'language', label:'Language', children:<AsyncBoundary state={language}>{data => <ScopeLanguagePanel scope={props.scope} languageData={asRecord(data)} runAction={props.runAction} />}</AsyncBoundary> },
      { key:'ai', label:'AI', children:<ScopeAiLocalitySetting key={scopeId} scope={props.scope} runAction={props.runAction} /> },
      ...(isGlobal ? [] : [{ key:'usage', label:'Used in', children:<ProfileUsagePanel botProfileId={scopeId} /> }]),
      { key:'archive', label:'Archive', children:<Button href={withQueryParams('/settings/archive', {
        runtimeBindingId: props.runtimeBindingId, scopeId
      })}>Open Archive policy</Button> }
    ]} />
  </Space>;
}

function scopeKindLabel(kind: unknown): string {
  const value = stringValue(kind);
  if (value === 'GLOBAL') return 'Everything';
  if (value === 'GROUP_LIKE') return 'Group';
  const text = value.replace(/_LIKE$/, '').replace(/_/g, ' ').toLowerCase();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Bot Profile';
}

function ScopeSummaryPanel(props: { scope: JsonRecord }): ReactElement {
  const instances = asArray(props.scope.pluginInstances).map(asRecord);
  return (
    <div className="scope-summary-panel">
      <FactList facts={[
        { label: 'Kind', value: `${scopeKindLabel(props.scope.kind)}${props.scope.memberCollection === true ? ' · member collection' : ''}` },
        { label: 'Groups', value: String(asArray(props.scope.groups).length) },
        { label: 'Plugins on', value: `${instances.filter(instance => instance.enabled === true).length} of ${instances.length}` },
        { label: 'People with a role', value: String(asArray(props.scope.roleAssignments).length) },
        { label: 'Language packs', value: String(asArray(props.scope.languagePacks).length) },
        { label: 'Bot Profile ID', value: null, copy: stringValue(props.scope.id), technical: true }
      ]} />
    </div>
  );
}

function ScopePluginPanel(props: { scope: JsonRecord; pluginStore: JsonRecord; runtimeBindingId: string }): ReactElement {
  const [query, setQuery] = useState('');
  const pluginRows = installedPlugins(props.pluginStore);
  const instances = asArray(props.scope.pluginInstances).map(asRecord);
  const scopeId = stringValue(props.scope.id);
  const normalizedQuery = query.trim().toLowerCase();
  const visiblePluginRows = normalizedQuery
    ? pluginRows.filter((plugin) => [
      stringValue(plugin.pluginId),
      stringValue(plugin.name),
      stringValue(plugin.description)
    ].join(' ').toLowerCase().includes(normalizedQuery))
    : pluginRows;
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {pluginRows.length >= 8 ? (
        <Input.Search
          allowClear
          value={query}
          placeholder="Find a plugin"
          onChange={(event) => setQuery(event.target.value)}
        />
      ) : null}
      <div className="m-list scope-plugin-list">
        {visiblePluginRows.map((plugin, index) => {
          const pluginId = stringValue(plugin.pluginId);
          const pluginName = stringValue(plugin.name ?? pluginId, 'Plugin');
          const instance = instances.find((candidate) => stringValue(candidate.pluginId) === pluginId);
          const enabled = instance?.enabled === true;
          const quotaRows = pluginQuotaRows(props.scope, pluginId);
          return (
            <EntityRow key={pluginId || index} className="scope-plugin-row"
              leading={<RowIcon tone={enabled ? 'neutral' : 'warning'}><Puzzle size={17} /></RowIcon>}
              title={pluginName}
              subtitle={stringValue(plugin.description, 'Settings and tools for this Bot Profile.')}
              meta={<StatusLabel tone={enabled ? 'ok' : 'neutral'}>{enabled ? 'On' : 'Off'}</StatusLabel>}
              trailing={<Space size={4} wrap>
                {quotaRows.length ? <PluginQuotaUsageDrawer pluginId={pluginId} scopeId={scopeId} rows={quotaRows} /> : null}
                <Button size="small" icon={<Settings size={14} />} disabled={!pluginId || !scopeId}
                  href={withQueryParams(pluginSettingsPath(pluginId), { runtimeBindingId: props.runtimeBindingId, scopeId })}
                >Settings</Button>
              </Space>}
            />
          );
        })}
      </div>
      {!pluginRows.length ? <Typography.Text type="secondary">No downloaded plugins are available.</Typography.Text> : null}
      {pluginRows.length && !visiblePluginRows.length ? <Typography.Text type="secondary">No matching plugins.</Typography.Text> : null}
    </Space>
  );
}

function PluginQuotaUsageDrawer(props: { pluginId: string; scopeId: string; rows: JsonRecord[] }): ReactElement {
  const [open, setOpen] = useState(false);
  const title = quotaUsageTitle(props.pluginId);
  return (
    <>
      <Button size="small" icon={<Eye size={14} />} onClick={() => setOpen(true)}>Usage</Button>
      <Drawer title={title} open={open} onClose={() => setOpen(false)} width={720} destroyOnClose>
        <PluginQuotaUsageList scopeId={props.scopeId} rows={props.rows} />
      </Drawer>
    </>
  );
}

function PluginQuotaUsageList(props: { scopeId: string; rows: JsonRecord[] }): ReactElement {
  const rows = [...props.rows].sort(compareQuotaUsageRows);
  return (
    <List
      className="quota-usage-list"
      size="small"
      dataSource={rows}
      renderItem={(row, index) => {
        const identity = asRecord(row.identity);
        const identityLabel = quotaUsageIdentityLabel(identity);
        const identityWid = stringValue(identity.wid);
        return (
          <List.Item key={quotaUsageRowKey(row, index)} className="quota-usage-row">
            <List.Item.Meta
              title={(
                <Space size={6} wrap>
                  <Typography.Text strong>{formatQuotaPeriod(row)}</Typography.Text>
                  <Tag>{providerLabel(stringValue(row.provider))}</Tag>
                  <Tag>{periodKindLabel(stringValue(row.periodKind))}</Tag>
                  <Tag>{quotaScopeLabel(row, props.scopeId)}</Tag>
                </Space>
              )}
              description={(
                <Space direction="vertical" size={0} className="quota-usage-detail">
                  <span>
                    <Typography.Text>{identityLabel}</Typography.Text>
                    {identityWid && identityWid !== identityLabel ? <Typography.Text type="secondary"> / {identityWid}</Typography.Text> : null}
                  </span>
                  <Typography.Text type="secondary">Last request {stringValue(row.updatedAt || row.createdAt, 'unknown')}</Typography.Text>
                </Space>
              )}
            />
            <Typography.Text strong className="quota-usage-count">{formatRequestCount(numberValue(row.requestCount ?? row.count))}</Typography.Text>
          </List.Item>
        );
      }}
    />
  );
}

function ScopeTimezoneSetting(props: { scope: JsonRecord; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const [value, setValue] = useState<string | null>(stringValue(props.scope.configuredTimezone ?? props.scope.timezone) || null);
  const [resolution, setResolution] = useState(props.scope);
  const [saving, setSaving] = useState(false);
  const source = asRecord(resolution.timezoneSource);
  return <Space direction="vertical">
    <Typography.Text>Timezone</Typography.Text>
    <TimezoneInput value={value} disabled={saving} loading={saving} onChange={(timezone) => {
      const previous = value;
      setValue(timezone);
      setSaving(true);
      void props.runAction<JsonRecord>({
        actionId: 'scope.timezone',
        body: { scopeId: stringValue(props.scope.id), timezone },
        refreshOnSuccess: false,
        successMessage: 'Timezone saved.'
      }).then((result) => {
        if (result) setResolution(result);
        else setValue(previous);
      }).finally(() => setSaving(false));
    }} />
    <Typography.Text type="secondary">
      Effective timezone: {stringValue(resolution.effectiveTimezone) || 'UTC'}
      {source.kind === 'ancestor' ? ' (inherited)' : source.kind === 'default' ? ' (platform default)' : ''}.
      Clear the selection to inherit. Existing deadlines stay fixed.
    </Typography.Text>
  </Space>;
}

/** Keeps every AI task for the scope and its children on local models; saves on change. */
function ScopeAiLocalitySetting(props: { scope: JsonRecord; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const [own, setOwn] = useState(stringValue(props.scope.aiLocality) === 'local-only');
  const [effective, setEffective] = useState(stringValue(props.scope.effectiveAiLocality ?? props.scope.aiLocality) === 'local-only');
  const [saving, setSaving] = useState(false);
  const inherited = effective && !own;
  return <Space direction="vertical">
    <Space wrap>
      <Switch
        checked={own || inherited}
        disabled={saving || inherited}
        loading={saving}
        aria-label="Keep AI on local models"
        onChange={(checked) => {
          const previous = own;
          setOwn(checked);
          setSaving(true);
          void props.runAction<JsonRecord>({
            actionId: 'scope.aiLocality',
            body: { scopeId: stringValue(props.scope.id), locality: checked ? 'local-only' : 'any' },
            refreshOnSuccess: false,
            successMessage: checked ? 'AI now stays on local models here.' : 'Each AI task follows its own rule again.'
          }).then((result) => {
            if (result) setEffective(stringValue(result.effectiveAiLocality) === 'local-only');
            else setOwn(previous);
          }).finally(() => setSaving(false));
        }}
      />
      <Typography.Text>Keep AI on local models</Typography.Text>
      {inherited ? <Tag>Inherited from the parent Bot Profile</Tag> : null}
    </Space>
    <Typography.Text type="secondary">
      When on, no group content from this Bot Profile or its children goes to a cloud AI provider. Assistant conversations need a cloud
      account, so they stop here with the assistant&apos;s failure reply, and humour recognition does not escalate.
    </Typography.Text>
  </Space>;
}

function ScopeLanguagePanel(props: { scope: JsonRecord; languageData: JsonRecord; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const scopeId = stringValue(props.scope.id);
  const choices = languageChoices(props.languageData);
  const currentLocale = scopeCurrentLocale(props.scope, props.languageData);
  const sourcePacks = asArray(props.languageData.sourcePacks).map(asRecord);
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Select
        disabled={!scopeId || !choices.length}
        value={currentLocale || undefined}
        style={{ minWidth: 280 }}
        options={choices.map((choice) => ({ value: choice.locale, label: choice.label }))}
        onChange={(locale) => void props.runAction({ actionId: 'language.set', body: { subjectKind: 'SCOPE', subjectId: scopeId, locale }, confirm: true, successMessage: 'Language saved.' })}
      />
      <ScopeTimezoneSetting key={scopeId} scope={props.scope} runAction={props.runAction} />
      <ResourceList
        rows={sourcePacks}
        preferredColumns={['displayName', 'locale', 'packId', 'version', 'valid', 'relativePath']}
        actions={(row) => {
          const pack = asRecord(row);
          return (
            <Button
              size="small"
              disabled={!scopeId || pack.valid === false}
              onClick={() => void props.runAction({
                actionId: 'language.install',
                body: { sourcePath: stringValue(pack.sourcePath), scope: { kind: 'SCOPE', subjectId: scopeId } },
                confirm: true,
                successMessage: 'Language pack installed for this Bot Profile.'
              })}
            >
              Install
            </Button>
          );
        }}
      />
      <ResourceList rows={[...asArray(props.scope.languagePacks), ...asArray(props.scope.localePreferences)]} />
    </Space>
  );
}

function countLabel(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : (plural ?? `${singular}s`)}`;
}

function flattenScopeTreeRecords(nodes: unknown[]): JsonRecord[] {
  const rows: JsonRecord[] = [];
  const visit = (value: unknown) => {
    const record = asRecord(value);
    if (record.id) {
      rows.push(record);
    }
    asArray(record.children).forEach(visit);
  };
  nodes.forEach(visit);
  return rows;
}

function filterScopeTree(nodes: unknown[], query: string, detailsById: Map<string, JsonRecord>): unknown[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return nodes;
  }
  const visit = (value: unknown): JsonRecord | null => {
    const record = asRecord(value);
    const id = stringValue(record.id);
    const detail = detailsById.get(id) ?? record;
    const children = asArray(record.children)
      .map(visit)
      .filter((child): child is JsonRecord => Boolean(child));
    if (scopeHierarchySearchText(detail).includes(normalized) || children.length) {
      return { ...record, children };
    }
    return null;
  };
  return nodes.map(visit).filter((node): node is JsonRecord => Boolean(node));
}

function scopeHierarchySearchText(scope: JsonRecord): string {
  return [
    scope.name,
    scope.kind,
    scope.id,
    scope.parentName,
    scope.parentScopeId,
    ...asArray(scope.groups).map((group) => {
      const record = asRecord(group);
      const nested = asRecord(record.group);
      return [record.displayName, nested.displayName, record.chatId, nested.chatId].filter(Boolean).join(' ');
    })
  ].filter(Boolean).map(String).join(' ').toLowerCase();
}

function scopeTreeKeys(nodes: unknown[]): Key[] {
  const keys: Key[] = [];
  const visit = (value: unknown) => {
    const record = asRecord(value);
    const id = stringValue(record.id);
    if (id) {
      keys.push(id);
    }
    asArray(record.children).forEach(visit);
  };
  nodes.forEach(visit);
  return keys;
}

function scopeNode(value: unknown, selectedScopeId: string | null, detailsById: Map<string, JsonRecord>): DataNode {
  const record = asRecord(value);
  const id = stringValue(record.id);
  const scope = detailsById.get(id) ?? record;
  return {
    key: id || scopeLabel(record),
    title: <ScopeHierarchyTitle scope={scope} selected={selectedScopeId === id} />,
    children: asArray(record.children).map((child) => scopeNode(child, selectedScopeId, detailsById))
  };
}

function ScopeHierarchyTitle(props: { scope: JsonRecord; selected: boolean }): ReactElement {
  const scopeId = stringValue(props.scope.id);
  const groupCount = scopeGroupCount(props.scope);
  const pluginCount = numberValue(props.scope.pluginCount, asArray(props.scope.pluginInstances).length);
  const roleCount = numberValue(props.scope.roleAssignmentCount, asArray(props.scope.roleAssignments).length);
  const meta = [
    countLabel(groupCount, 'group'),
    pluginCount ? countLabel(pluginCount, 'plugin') : '',
    roleCount ? countLabel(roleCount, 'role') : ''
  ].filter(Boolean);
  return (
    <div className={['scope-hierarchy-row', props.selected ? 'selected' : ''].filter(Boolean).join(' ')}>
      <div className="scope-hierarchy-row-main">
        <Typography.Text strong>{stringValue(props.scope.name, scopeId || 'Bot Profile')}</Typography.Text>
        <Tag>{scopeKindLabel(props.scope.kind)}</Tag>
      </div>
      <Typography.Text type="secondary" className="scope-hierarchy-row-meta">{meta.join(' / ')}</Typography.Text>
    </div>
  );
}

function scopeGroupCount(scope: JsonRecord): number {
  const groupCount = numberValue(scope.groupCount, -1);
  return groupCount >= 0 ? groupCount : asArray(scope.groups).length;
}

function scopeLabel(scope: JsonRecord): string {
  return [scope.name ?? scope.id ?? 'Bot Profile', scope.kind, scope.id].filter(Boolean).map(String).join(' / ');
}

function installedPlugins(store: JsonRecord): JsonRecord[] {
  const installedIds = new Set(asArray(store.installations).map((row) => stringValue(asRecord(row).pluginId)).filter(Boolean));
  return asArray(store.plugins).map(asRecord).filter((plugin) => plugin.installed === true || installedIds.has(stringValue(plugin.pluginId)));
}

function pluginQuotaRows(scope: JsonRecord, pluginId: string): JsonRecord[] {
  return [...asArray(scope.pluginQuotaUsages), ...asArray(scope.quotaUsages)]
    .map(asRecord)
    .filter((row) => stringValue(row.pluginId) === pluginId || stringValue(row.provider).includes(pluginId));
}

function quotaUsageTitle(pluginId: string): string {
  return pluginId === 'official.nl-assistant' ? 'Assistant quota usage' : 'Quota usage';
}

function compareQuotaUsageRows(left: JsonRecord, right: JsonRecord): number {
  return stringValue(right.periodKey).localeCompare(stringValue(left.periodKey))
    || stringValue(left.provider).localeCompare(stringValue(right.provider))
    || stringValue(right.updatedAt).localeCompare(stringValue(left.updatedAt));
}

function quotaUsageRowKey(row: JsonRecord, index: number): string {
  const identity = asRecord(row.identity);
  return [
    rowKey(row, index),
    stringValue(row.provider),
    stringValue(row.scopeKey),
    stringValue(row.periodKind),
    stringValue(row.periodKey),
    stringValue(identity.wid)
  ].filter(Boolean).join(':') || String(index);
}

function formatQuotaPeriod(row: JsonRecord): string {
  return stringValue(row.periodKey, 'unknown period');
}

function periodKindLabel(periodKind: string): string {
  if (periodKind === 'day') {
    return 'Daily';
  }
  if (periodKind === 'month') {
    return 'Monthly';
  }
  return titleCase(periodKind || 'period');
}

function providerLabel(provider: string): string {
  const labels: Record<string, string> = {
    anthropic: 'Anthropic',
    deterministic: 'Deterministic',
    google: 'Google Gemini',
    ollama: 'Ollama',
    openai: 'OpenAI',
    openrouter: 'OpenRouter'
  };
  return labels[provider] ?? titleCase(provider || 'provider');
}

function quotaScopeLabel(row: JsonRecord, scopeId: string): string {
  const scopeKey = stringValue(row.scopeKey);
  if (!scopeKey || scopeKey === scopeId) {
    return 'This Bot Profile';
  }
  if (scopeKey === '__global__') {
    return 'Account-wide';
  }
  return `Bot Profile ${scopeKey}`;
}

function quotaUsageIdentityLabel(identity: JsonRecord): string {
  return displayNameForRecord(identity, 'Unknown identity');
}

function formatRequestCount(count: number): string {
  return `${count.toLocaleString()} request${count === 1 ? '' : 's'}`;
}


function languageChoices(data: JsonRecord): Array<{ locale: string; label: string }> {
  const installed = asArray(data.installedPacks).map(asRecord).map((pack) => ({ locale: stringValue(pack.locale), label: stringValue(pack.displayName ?? pack.locale) })).filter((choice) => choice.locale);
  const sources = asArray(data.sourcePacks).map(asRecord).map((pack) => ({ locale: stringValue(pack.locale), label: `${stringValue(pack.displayName ?? pack.locale)} (source)` })).filter((choice) => choice.locale);
  return uniqueByLocale([...installed, ...sources]);
}

function scopeCurrentLocale(scope: JsonRecord, languageData: JsonRecord): string {
  const scopeId = stringValue(scope.id);
  const preference = asArray(scope.localePreferences).map(asRecord).find((row) => stringValue(row.subjectId) === scopeId || stringValue(row.scopeId) === scopeId)
    ?? asArray(languageData.preferences).map(asRecord).find((row) => stringValue(row.subjectKind) === 'SCOPE' && stringValue(row.subjectId) === scopeId);
  return stringValue(preference?.locale ?? languageData.defaultLocale);
}

function uniqueByLocale(values: Array<{ locale: string; label: string }>): Array<{ locale: string; label: string }> {
  const seen = new Set<string>();
  return values.filter((value) => {
    if (seen.has(value.locale)) return false;
    seen.add(value.locale);
    return true;
  });
}
