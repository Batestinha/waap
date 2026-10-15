import { useNavigate, useSearchParams } from 'react-router-dom';
import { CHAT_ARCHIVE_NOTICE_TEMPLATE_DEFINITION } from '../../../../../chatArchive/chatArchiveNoticeTemplate';
import { ValueTemplateBuilder } from '../../components/ValueTemplateBuilder';
import { TimezoneInput } from '../../components/TimezoneInput';
import type { Key, ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Card, Checkbox, Drawer, Empty, Form, Input, InputNumber, List, Select, Space, Tabs, Tag, Tree, Typography } from 'antd';
import type { DataNode } from 'antd/es/tree';
import { Copy, Eye, Pencil, Play, Plus, RefreshCw, Settings, ShieldAlert, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { hasConfigPath, mergeConfigPaths, mergeTranslatedTextField, valueAtConfigPath } from '../../app/pluginConfigAutosave';
import { builderControlsFor, inlineBuilderControlsFor, OperatorControlBuilderHost } from '../../builders/OperatorControlBuilderHost';
import type { OperatorControlBuilderSaveOptions } from '../../builders/operatorControlBuilderRegistry';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { SchemaForm } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { EntityRail, EntityWorkspace, WorkbenchLayout } from '../../components/WorkbenchLayout';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { asArray, asRecord, displayNameForRecord, readableDisplayNameForRecord, numberValue, rowKey, stringValue, titleCase, type JsonRecord } from '../../components/value';
import type { ControlValueResponse, OperatorConsoleActionDescriptor } from '../../types';

const SCOPE_KINDS = ['SINGLE_GROUP', 'GROUP_BUNDLE', 'COMMUNITY_LIKE', 'STANDALONE_GROUP', 'GLOBAL'];
type ScopeActionDrawer = 'create' | 'duplicate' | 'rename' | 'delete';
type ScopeConfigDrawer = 'plugins' | 'roles' | 'language' | 'archive';

export function ScopesPage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const [selectedScopeId, setSelectedScopeId] = useState<string | null>(null);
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

  useEffect(() => {
    setSelectedScopeId(null);
  }, [runtimeBindingId]);

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Select a bot in the header to manage scopes, plugin scope config, language, archive policy, and roles." />;
  }

  return (
    <>
      <Space direction="vertical" size="large" className="full-width">
        <WorkbenchLayout
          rail={(
            <EntityRail
              title="Scopes"
              extra={(
                <Space size={8} wrap>
                  <Button size="small" icon={<Plus size={15} />} onClick={() => setScopeActionDrawer('create')}>Create</Button>
                </Space>
              )}
            >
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
            </EntityRail>
          )}
          workspace={(
            <EntityWorkspace
              title={scopeLabel(selectedScope) || 'Scope'}
              description={stringValue(selectedScope.id)}
              extra={(
                selectedScope.id ? (
                  <Space size={8} wrap>
                    <Button
                      icon={<Pencil size={15} />}
                      disabled={!selectedScopeIsRenamable}
                      onClick={() => setScopeActionDrawer('rename')}
                    >
                      Edit name
                    </Button>
                    <Button
                      icon={<Copy size={15} />}
                      disabled={selectedScopeKind === 'GLOBAL'}
                      onClick={() => setScopeActionDrawer('duplicate')}
                    >
                      Duplicate
                    </Button>
                    <Button
                      danger
                      icon={<Trash2 size={15} />}
                      disabled={!selectedScopeIsDeletable}
                      onClick={() => setScopeActionDrawer('delete')}
                    >
                      Delete selected
                    </Button>
                  </Space>
                ) : null
              )}
              emptyDescription="Select a scope in the hierarchy to manage plugins, language, archive policy, and roles."
            >
              {selectedScope.id ? (
                <AsyncBoundary state={scopeDetail}>
                  {(data) => (
                    <ScopeDetail
                      scope={asRecord(data)}
                      actions={props.actions}
                      runAction={actions.runAction}
                      refreshKey={props.refreshKey}
                      runtimeBindingId={runtimeBindingId}
                      onAuthLost={props.onAuthLost}
                      onChanged={reloadAll}
                    />
                  )}
                </AsyncBoundary>
              ) : null}
            </EntityWorkspace>
          )}
        />
      </Space>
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
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No scopes" />;
  }

  return (
    <Space direction="vertical" size="middle" className="full-width scope-hierarchy-panel">
      <Input.Search
        allowClear
        value={query}
        placeholder="Search scopes by name, kind, or ID"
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
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No matching scopes" />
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
    <Drawer title="Create Scope" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Form layout="vertical" form={form} initialValues={{ kind: 'SINGLE_GROUP' }} onFinish={(values) => void props.runAction<{ scopeId?: unknown }>({
        actionId: 'group.newScope',
        body: values,
        confirm: true,
        confirmTitle: 'Create scope',
        confirmContent: `Create ${values.kind} scope "${values.name}"?`,
        successMessage: 'Scope created.',
        onSuccess: (result) => {
          const scopeId = stringValue(asRecord(result).scopeId);
          if (scopeId) {
            props.onCreated(scopeId);
          }
          form.resetFields();
          props.onClose();
        }
      })}>
        <Form.Item name="kind" label="Kind" rules={[{ required: true }]}><Select options={SCOPE_KINDS.map((value) => ({ value, label: value }))} /></Form.Item>
        <Form.Item name="name" label="Name" rules={[{ required: true }]}><Input /></Form.Item>
        <Button type="primary" htmlType="submit" icon={<Plus size={16} />}>Create scope</Button>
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
    <Drawer title="Edit Scope Name" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      {!canRename ? (
        <Alert type="warning" showIcon message="Select a non-global scope before editing its name." />
      ) : (
        <Form<RenameScopeFormValues> layout="vertical" form={form} onFinish={(values) => void props.runAction({
          actionId: 'scope.rename',
          body: { scopeId, name: values.name },
          successMessage: 'Scope name saved.',
          onSuccess: () => {
            form.resetFields();
            props.onClose();
          }
        })}>
          <Form.Item label="Scope ID">
            <Input value={scopeId} readOnly />
          </Form.Item>
          <Form.Item name="name" label="Name" rules={[{ required: true, whitespace: true, message: 'Enter a scope name.' }]}>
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
  const sourceName = stringValue(props.source.name, sourceScopeId || 'scope');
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
      confirmTitle: 'Duplicate scope',
      confirmContent: `Create "${values.name}" from ${scopeLabel(props.source)}? Selected copies: ${selectedSummary}.`,
      successMessage: 'Scope duplicated.',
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
    <Drawer title="Duplicate Scope" open={props.open} onClose={props.onClose} width={680} destroyOnClose>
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
        <Form.Item name="name" label="New name" rules={[{ required: true, whitespace: true, message: 'Enter a name for the copied scope.' }]}>
          <Input autoFocus />
        </Form.Item>
        <Form.Item label="Kind"><Input value={sourceKind} readOnly /></Form.Item>
        <Form.Item label="Parent"><Input value={parentLabel} readOnly /></Form.Item>

        <Typography.Title level={5}>Configuration to copy</Typography.Title>
        <Form.Item name="copyPlugins" valuePropName="checked">
          <Checkbox>Plugin enablement and scope configuration</Checkbox>
        </Form.Item>
        <Form.Item name="copyLanguage" valuePropName="checked">
          <Checkbox>Language-pack installations, locale and timezone</Checkbox>
        </Form.Item>
        <Form.Item name="copyArchivePolicy" valuePropName="checked">
          <Checkbox>Scope-specific archive policy and explicit enrollment</Checkbox>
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
            description="Only configuration attributed directly to this source scope is copied."
          />
        ) : null}
        {options.copyGroups ? (
          <Alert
            type="warning"
            showIcon
            message="Direct group attachments will be shared"
            description="Groups are not cloned. The new scope will attach to the same directly linked groups; inherited community links are excluded."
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
          Duplicate scope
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
    { key: 'archive-policy', label: 'Archive scope-policy entries', count: archivePolicyCount, selected: options.copyArchivePolicy },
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
  const scopeName = stringValue(props.scope.name, scopeId || 'scope');
  const confirmationText = stringValue(Form.useWatch('confirmationText', form));
  const canDelete = Boolean(scopeId && scopeKind !== 'GLOBAL');
  useEffect(() => {
    if (props.open) {
      form.resetFields();
    }
  }, [form, props.open, scopeId]);

  return (
    <Drawer title="Delete Selected Scope" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      {!canDelete ? (
        <Alert type="warning" showIcon message="Select a non-global scope before deleting." />
      ) : (
        <Form<DeleteScopeFormValues> layout="vertical" form={form} onFinish={() => void props.runAction({
          actionId: 'scope.delete',
          body: { scopeId, confirm: true },
          successMessage: 'Scope deleted.',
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
            message={`Delete ${scopeName}`}
            description={`This removes ${scopeId} and related scope data.`}
          />
          <Form.Item
            name="confirmationText"
            label="Type scope ID to delete"
            rules={[
              { required: true, message: 'Enter the scope ID to confirm deletion.' },
              {
                validator: (_rule, value) => stringValue(value) === scopeId
                  ? Promise.resolve()
                  : Promise.reject(new Error('Scope ID does not match the selected scope.'))
              }
            ]}
          >
            <Input autoFocus />
          </Form.Item>
          <Button danger htmlType="submit" icon={<Trash2 size={16} />} disabled={confirmationText !== scopeId}>Delete scope</Button>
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

  const scopeId = stringValue(record.scopeId, 'the selected scope');
  const blockers = formatScopeDeleteBlockers(asRecord(record.blockers));
  return blockers
    ? `Scope ${scopeId} was not deleted. Related scope data remains: ${blockers}.`
    : `Scope ${scopeId} was not deleted.`;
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

function ScopeDetail(props: {
  scope: JsonRecord;
  actions: OperatorConsoleActionDescriptor[];
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
  refreshKey: number;
  runtimeBindingId: string;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const [activeDrawer, setActiveDrawer] = useState<ScopeConfigDrawer | null>(null);
  const scopeId = stringValue(props.scope.id);
  const pluginStore = useOptionalPageData<JsonRecord>(activeDrawer === 'plugins'
    ? withQueryParams('/api/v1/plugin-store/installed', { runtimeBindingId: props.runtimeBindingId })
    : null, props.refreshKey, props.onAuthLost);
  const language = useOptionalPageData<JsonRecord>(activeDrawer === 'language'
    ? withQueryParams('/api/v1/language-packs/control-panel', { runtimeBindingId: props.runtimeBindingId })
    : null, props.refreshKey, props.onAuthLost);
  const archivePolicy = useOptionalPageData<JsonRecord>(activeDrawer === 'archive'
    ? withQueryParams('/api/v1/chat/archive-policy', { runtimeBindingId: props.runtimeBindingId })
    : null, props.refreshKey, props.onAuthLost);
  const permissions = useOptionalPageData<JsonRecord>(activeDrawer === 'roles'
    ? withQueryParams('/api/v1/permissions', { runtimeBindingId: props.runtimeBindingId })
    : null, props.refreshKey, props.onAuthLost);
  useEffect(() => {
    setActiveDrawer(null);
  }, [scopeId]);

  return (
    <>
      <Space direction="vertical" size="large" className="full-width">
        <ScopeSummaryPanel scope={props.scope} />
        <ScopeConfigMenu
          scope={props.scope}
          onOpen={setActiveDrawer}
        />
      </Space>
      <Drawer title="Plugins" open={activeDrawer === 'plugins'} onClose={() => setActiveDrawer(null)} width={980} destroyOnClose>
        <AsyncBoundary state={pluginStore}>
          {(data) => <ScopePluginPanel scope={props.scope} pluginStore={asRecord(data)} actions={props.actions} runAction={props.runAction} refreshKey={props.refreshKey} runtimeBindingId={props.runtimeBindingId} onAuthLost={props.onAuthLost} onChanged={props.onChanged} />}
        </AsyncBoundary>
      </Drawer>
      <Drawer title="Roles" open={activeDrawer === 'roles'} onClose={() => setActiveDrawer(null)} width={760} destroyOnClose>
        <AsyncBoundary state={permissions}>
          {(data) => <ScopeRolesPanel scope={props.scope} roles={roleNames(asRecord(data))} runAction={props.runAction} />}
        </AsyncBoundary>
      </Drawer>
      <Drawer title="Language" open={activeDrawer === 'language'} onClose={() => setActiveDrawer(null)} width={820} destroyOnClose>
        <AsyncBoundary state={language}>
          {(data) => <ScopeLanguagePanel scope={props.scope} languageData={asRecord(data)} runAction={props.runAction} />}
        </AsyncBoundary>
      </Drawer>
      <Drawer title="Chat Archive" open={activeDrawer === 'archive'} onClose={() => setActiveDrawer(null)} width={760} destroyOnClose>
        <AsyncBoundary state={archivePolicy}>
          {(data) => <ScopeArchivePanel scope={props.scope} policy={asRecord(asRecord(data).policy ?? data)} runtimeBindingId={props.runtimeBindingId} onChanged={props.onChanged} />}
        </AsyncBoundary>
      </Drawer>
    </>
  );
}

function ScopeSummaryPanel(props: { scope: JsonRecord }): ReactElement {
  return (
    <article className="resource-list-item scope-summary-panel">
      <div className="resource-list-heading">
        <div className="resource-list-title">
          <Typography.Text strong>Summary</Typography.Text>
          <Typography.Text type="secondary">{stringValue(props.scope.id)}</Typography.Text>
        </div>
        <StatusTag value={props.scope.kind} />
      </div>
      <dl className="resource-list-fields">
        <div className="resource-list-field"><dt>Groups</dt><dd>{asArray(props.scope.groups).length}</dd></div>
        <div className="resource-list-field"><dt>Plugin instances</dt><dd>{asArray(props.scope.pluginInstances).length}</dd></div>
        <div className="resource-list-field"><dt>Role assignments</dt><dd>{asArray(props.scope.roleAssignments).length}</dd></div>
        <div className="resource-list-field"><dt>Language packs</dt><dd>{asArray(props.scope.languagePacks).length}</dd></div>
      </dl>
    </article>
  );
}

function ScopeConfigMenu(props: {
  scope: JsonRecord;
  onOpen: (drawer: ScopeConfigDrawer) => void;
}): ReactElement {
  const instances = asArray(props.scope.pluginInstances).map(asRecord);
  const enabledPlugins = instances.filter((instance) => instance.enabled === true).length;
  const roleAssignments = asArray(props.scope.roleAssignments).length;
  const locale = scopeCurrentLocale(props.scope, {});
  const rows: Array<{ key: ScopeConfigDrawer; title: string; detail: string; tags: string[] }> = [
    {
      key: 'plugins',
      title: 'Plugins',
      detail: `${countLabel(instances.length, 'scope plugin')}, ${countLabel(enabledPlugins, 'enabled plugin')}.`,
      tags: enabledPlugins ? ['enabled'] : ['none enabled']
    },
    {
      key: 'roles',
      title: 'Roles',
      detail: `${countLabel(roleAssignments, 'role assignment')} on this scope.`,
      tags: roleAssignments ? ['assigned'] : ['none']
    },
    {
      key: 'language',
      title: 'Language',
      detail: locale ? `Current locale: ${locale}.` : 'No scope-specific locale is set.',
      tags: locale ? [locale] : ['default']
    },
    {
      key: 'archive',
      title: 'Chat Archive',
      detail: 'Open to review this scope’s archive policy.',
      tags: ['on demand']
    }
  ];
  return (
    <section className="scope-config-menu">
      <Typography.Title level={5}>Configuration</Typography.Title>
      <div className="scope-config-grid">
        {rows.map((row) => (
          <article className="resource-list-item scope-config-row" key={row.key}>
            <div className="scope-config-row-main">
              <Typography.Text strong>{row.title}</Typography.Text>
              <Typography.Text type="secondary">{row.detail}</Typography.Text>
              <Space size={4} wrap className="tag-list">
                {row.tags.map((tag) => <Tag key={tag}>{tag}</Tag>)}
              </Space>
            </div>
            <Button icon={<Settings size={15} />} onClick={() => props.onOpen(row.key)}>Manage</Button>
          </article>
        ))}
      </div>
    </section>
  );
}

function ScopePluginPanel(props: { scope: JsonRecord; pluginStore: JsonRecord; actions: OperatorConsoleActionDescriptor[]; runAction: ReturnType<typeof useOperatorActionRunner>['runAction']; refreshKey: number; runtimeBindingId: string; onAuthLost: () => void; onChanged: () => void }): ReactElement {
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
          placeholder="Search plugins by name or ID"
          onChange={(event) => setQuery(event.target.value)}
        />
      ) : null}
      <div className="scope-plugin-list">
        {visiblePluginRows.map((plugin, index) => {
          const pluginId = stringValue(plugin.pluginId);
          const pluginName = stringValue(plugin.name ?? pluginId, 'Plugin');
          const instance = instances.find((candidate) => stringValue(candidate.pluginId) === pluginId);
          const enabled = instance?.enabled === true;
          const quotaRows = pluginQuotaRows(props.scope, pluginId);
          return (
            <article className="resource-list-item scope-plugin-row" key={pluginId || index}>
              <div className="scope-plugin-row-head">
                <div className="resource-list-title">
                  <Typography.Text strong>{pluginName}</Typography.Text>
                  <Typography.Text type="secondary">{pluginId}</Typography.Text>
                </div>
                <StatusTag value={enabled ? 'enabled' : 'disabled'} />
              </div>
              <Typography.Text type="secondary">
                {instance
                  ? stringValue(plugin.description, 'Settings and tools for this scope.')
                  : 'Enable this plugin before editing scope config.'}
              </Typography.Text>
              <Space wrap>
                <Button disabled={enabled || !scopeId || !pluginId} onClick={() => void props.runAction({ actionId: 'plugin.enable', body: { pluginId, scopeId }, confirm: true, confirmTitle: 'Enable plugin for scope', confirmContent: `Enable ${pluginId} for ${scopeId}?`, successMessage: 'Plugin enabled for scope.' })}>Enable</Button>
                <Button danger disabled={!enabled || !scopeId || !pluginId} onClick={() => void props.runAction({ actionId: 'plugin.disable', body: { pluginId, scopeId }, confirm: true, confirmTitle: 'Disable plugin for scope', confirmContent: `Disable ${pluginId} for ${scopeId}?`, successMessage: 'Plugin disabled for scope.' })}>Disable</Button>
                {quotaRows.length ? <PluginQuotaUsageDrawer pluginId={pluginId} scopeId={scopeId} rows={quotaRows} /> : null}
                {instance ? (
                  <PluginConfigDrawer
                    pluginId={pluginId}
                    pluginName={pluginName}
                    scopeId={scopeId}
                    scopeName={stringValue(props.scope.name, scopeId)}
                    actions={props.actions}
                    runAction={props.runAction}
                    runtimeBindingId={props.runtimeBindingId}
                    refreshKey={props.refreshKey}
                    onAuthLost={props.onAuthLost}
                    onChanged={props.onChanged}
                  />
                ) : null}
              </Space>
            </article>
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
      <Button size="small" icon={<Eye size={15} />} onClick={() => setOpen(true)}>View quota usage</Button>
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

function PluginConfigDrawer(props: {
  pluginId: string;
  pluginName: string;
  scopeId: string;
  scopeName: string;
  actions: OperatorConsoleActionDescriptor[];
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const controls = useOptionalPageData<{ controls: ControlValueResponse[] }>(
    open && props.pluginId && props.scopeId
      ? withQueryParams('/api/v1/operator-console/controls', {
        runtimeBindingId: props.runtimeBindingId, scopeId: props.scopeId, pluginId: props.pluginId
      })
      : null,
    props.refreshKey,
    props.onAuthLost
  );
  const settingsPath = controls.data?.controls.find(control => control.descriptor.ui.settingsPath)?.descriptor.ui.settingsPath;
  useEffect(() => {
    if (open && settingsPath) {
      setOpen(false);
      navigate(withQueryParams(settingsPath, { scopeId: props.scopeId, runtimeBindingId: props.runtimeBindingId }));
    }
  }, [open, settingsPath, navigate, props.scopeId, props.runtimeBindingId]);
  return (
    <>
      <Button
        icon={<Settings size={15} />}
        disabled={!props.pluginId || !props.scopeId}
        onClick={() => setOpen(true)}
      >
        Configure
      </Button>
      <Drawer
        title={(
          <Space direction="vertical" size={0}>
            <Typography.Text strong>{props.pluginName} config</Typography.Text>
            <Typography.Text type="secondary">{props.scopeName} · {props.scopeId}</Typography.Text>
          </Space>
        )}
        open={open}
        onClose={() => setOpen(false)}
        width={980}
        destroyOnClose
      >
        {controls.error && !controls.data ? (
          <Alert type="error" showIcon message="Unable to load plugin controls" description={controls.error}
            action={<Button icon={<RefreshCw size={14} />} onClick={controls.reload}>Retry</Button>} />
        ) : <AsyncBoundary state={controls}>
          {(data) => (
            <PluginConfigEditor
              pluginId={props.pluginId}
              scopeId={props.scopeId}
              actions={props.actions}
              runAction={props.runAction}
              runtimeBindingId={props.runtimeBindingId}
              refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost}
              onChanged={props.onChanged}
              controls={data.controls}
              reloadControls={controls.reload}
            />
          )}
        </AsyncBoundary>}
      </Drawer>
    </>
  );
}

export function PluginConfigEditor(props: { pluginId: string; scopeId: string; actions: OperatorConsoleActionDescriptor[]; runAction: ReturnType<typeof useOperatorActionRunner>['runAction']; runtimeBindingId: string; refreshKey: number; onAuthLost: () => void; onChanged: () => void; controls: ControlValueResponse[]; reloadControls: () => void; sections?: Array<{ title: string; controlIds: string[] }> }): ReactElement {
  const { message } = App.useApp();
  const [settingsParams, setSettingsParams] = useSearchParams();
  const pollAssistant = props.pluginId === 'official.poll-assistant';
  const pluginControls = useMemo(() => pluginScopeControls(props.controls, props.pluginId), [props.controls, props.pluginId]);
  const formControls = pluginControls.filter((control) =>
    (pollAssistant || control.descriptor.ui.widget !== 'builder') &&
    !(control.descriptor.ui.builderId && control.descriptor.ui.hideWhenBuilderMounted)
  );
  const inlineBuilderControlIds = new Set((pollAssistant ? pluginControls.filter((control) => Boolean(control.descriptor.ui.builderId)) : inlineBuilderControlsFor(pluginControls)).map((control) => control.descriptor.id));
  const topLevelBuilderControls = pollAssistant ? [] : uniqueBuilderControlsForTabs(builderControlsFor(pluginControls));
  const relatedActions = relatedControlActions(pluginControls, props.actions);
  const serverConfig = useMemo(() => pluginConfigFromControls(pluginControls), [pluginControls]);
  const [config, setConfig] = useState<JsonRecord>(() => serverConfig);
  const configRef = useRef(config);
  const lastServerConfigRef = useRef(serverConfig);
  const builderContext = { runtimeBindingId: props.runtimeBindingId, scopeId: props.scopeId, pluginId: props.pluginId };

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  useEffect(() => {
    const localHasOptimisticChanges = !sameConfigValue(configRef.current, lastServerConfigRef.current);
    lastServerConfigRef.current = serverConfig;
    if (!localHasOptimisticChanges || sameConfigValue(configRef.current, serverConfig)) {
      configRef.current = serverConfig;
      setConfig(serverConfig);
    }
  }, [serverConfig]);

  if (!pluginControls.length) {
    return <Typography.Text type="secondary">No UI controls are registered for this plugin scope.</Typography.Text>;
  }
  const builderChanged = () => {
    props.reloadControls();
    props.onChanged();
  };
  const saveBuilderConfig = async (
    nextConfig: JsonRecord,
    successMessage?: string | undefined,
    options: OperatorControlBuilderSaveOptions = {}
  ) => {
    if (options.fieldEdit) {
      const edit = options.fieldEdit;
      const response = await api<ControlValueResponse>(`/api/v1/operator-console/controls/${encodeURIComponent(edit.controlId)}`, {
        method: 'PATCH', bodyJson: { ...edit, runtimeBindingId: props.runtimeBindingId, scopeId: props.scopeId }
      });
      let next = structuredClone(configRef.current);
      const control = pluginControls.find(row => row.descriptor.id === edit.controlId)!;
      const root = pluginConfigPath(control)!.split('.');
      const path = [...root, ...edit.fieldPath];
      let parent = next as Record<string | number, unknown>;
      for (const part of path.slice(0, -1)) parent = parent[part] as Record<string | number, unknown>;
      parent[path.at(-1)!] = edit.value;
      if (edit.translateFromSource) next = mergeTranslatedTextField(next, root.join('.'), edit.fieldPath, response.effectiveValue);
      configRef.current = next;
      setConfig(next);
      return;
    }
    const currentConfig = configRef.current;
    const requestedPaths = options.changedConfigPaths
      ? new Set(options.changedConfigPaths.map((path) => path.trim()).filter(Boolean))
      : undefined;
    const eligibleControls = pluginControls.filter((control) => {
      const path = pluginConfigPath(control);
      return Boolean(
        path &&
        (!requestedPaths || requestedPaths.has(path)) &&
        control.descriptor.configurable &&
        hasConfigPath(nextConfig, path)
      );
    });
    if (requestedPaths && eligibleControls.length !== requestedPaths.size) {
      throw new Error('The builder requested an unknown or non-configurable config path.');
    }
    const changedControls = eligibleControls.filter((control) => {
      const path = pluginConfigPath(control)!;
      return !sameConfigValue(valueAtConfigPath(currentConfig, path), valueAtConfigPath(nextConfig, path));
    });
    if (!changedControls.length) {
      return;
    }
    try {
      const savedControls: ControlValueResponse[] = [];
      // Each control shares one configuration row and revision. Save in order.
      for (const control of changedControls) savedControls.push(await api<ControlValueResponse>(`/api/v1/operator-console/controls/${encodeURIComponent(control.descriptor.id)}`, {
        method: 'PATCH',
        bodyJson: {
          value: valueAtConfigPath(nextConfig, pluginConfigPath(control) ?? ''),
          expectedValue: valueAtConfigPath(currentConfig, pluginConfigPath(control) ?? ''),
          runtimeBindingId: props.runtimeBindingId,
          scopeId: props.scopeId
        }
      }));
      const normalized = configWithControlPaths(nextConfig, pluginConfigFromControls(savedControls), changedControls);
      const updatedConfig = configWithControlPaths(configRef.current, normalized, changedControls);
      configRef.current = updatedConfig;
      setConfig(updatedConfig);
      if (successMessage !== '') {
        message.success(successMessage ?? 'Plugin configuration saved.');
      }
      if (options.reloadControls !== false) {
        props.reloadControls();
        props.onChanged();
      }
    } catch (error) {
      message.error(errorMessage(error));
      throw error;
    }
  };
  const renderSettings = (rows: ControlValueResponse[], showSectionTitles: boolean) => (
      <SchemaForm
        controls={rows}
        showSectionTitles={showSectionTitles}
        {...(pollAssistant ? { sectionOrder: 'control' as const } : {})}
        runtimeBindingId={props.runtimeBindingId}
        scopeId={props.scopeId}
        onChanged={() => {
          props.reloadControls();
          props.onChanged();
        }}
        onMessage={(type, content) => void message[type](content)}
        renderAfterControl={(control) => inlineBuilderControlIds.has(control.descriptor.id)
          ? (
            <OperatorControlBuilderHost
              context={builderContext}
              config={config}
              controls={props.controls}
              builderControls={[control]}
              refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost}
              onChanged={builderChanged}
              onConfigSaved={(nextConfig, successMessage, options) => saveBuilderConfig(nextConfig, successMessage, options)}
            />
          )
          : null}
      />
    );
  const pollSections = new Map<string, ControlValueResponse[]>();
  if (pollAssistant) {
    for (const control of formControls) {
      const section = control.descriptor.section;
      pollSections.set(section, [...(pollSections.get(section) ?? []), control]);
    }
  }
  const pollSectionTabs = [...pollSections.entries()]
    .sort((left, right) => Math.min(...left[1].map((control) => control.descriptor.order))
      - Math.min(...right[1].map((control) => control.descriptor.order)))
    .map(([section, rows]) => ({ key: `section:${section}`, label: section,
      children: renderSettings(rows, false) }));
  const workspaceTabs = props.sections?.map(section => ({ key: section.title, label: section.title,
    children: <Space direction="vertical" className="full-width">
      {section.controlIds.map(id => {
        const control = pluginControls.find(row => row.descriptor.id === id);
        if (!control) return null;
        return control.descriptor.ui.builderId
          ? <OperatorControlBuilderHost key={id} context={builderContext} config={config} controls={props.controls}
              builderControls={[control]} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
              onChanged={builderChanged} onConfigSaved={saveBuilderConfig} />
          : <div key={id}>{renderSettings([control], false)}</div>;
      })}
    </Space>
  }));
  const tabItems = workspaceTabs ?? [
    ...topLevelBuilderControls.map((control) => ({
      key: `builder:${control.descriptor.ui.builderId ?? control.descriptor.id}`,
      label: control.descriptor.ui.label ?? control.descriptor.label,
      children: (
        <OperatorControlBuilderHost
          context={builderContext}
          config={config}
          controls={props.controls}
          builderControls={[control]}
          refreshKey={props.refreshKey}
          onAuthLost={props.onAuthLost}
          onChanged={builderChanged}
          onConfigSaved={(nextConfig, successMessage, options) => saveBuilderConfig(nextConfig, successMessage, options)}
        />
      )
    })),
    ...pollSectionTabs,
    ...(!pollAssistant && formControls.length
      ? [{ key: 'settings', label: 'Settings', children: renderSettings(formControls, true) }]
      : [])
  ];
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <PluginRelatedActions
        actions={relatedActions}
        scopeId={props.scopeId}
        runAction={props.runAction}
      />
      {tabItems.length > 1 ? <Tabs items={tabItems} {...(props.sections ? { activeKey: settingsParams.get('section') ?? tabItems[0]?.key ?? '',
        onChange: (key: string) => { const next = new URLSearchParams(settingsParams); next.set('section', key); setSettingsParams(next, { replace: true }); } } : {})} /> : tabItems[0]?.children ?? null}
    </Space>
  );
}

function PluginRelatedActions(props: {
  actions: OperatorConsoleActionDescriptor[];
  scopeId: string;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}): ReactElement | null {
  if (!props.actions.length) {
    return null;
  }
  return (
    <Space wrap>
      {props.actions.map((action) => (
        <Button
          key={action.id}
          danger={Boolean(action.dangerous)}
          icon={action.dangerous ? <ShieldAlert size={15} /> : <Play size={15} />}
          onClick={() => void props.runAction({
            actionId: action.id,
            body: { ...(action.defaultInput ?? {}), scopeId: props.scopeId },
            confirm: action.dangerous === true || action.confirmation?.required === true,
            confirmTitle: action.title,
            confirmContent: action.confirmation?.phrase ? `Confirm ${action.confirmation.phrase}.` : action.description,
            successMessage: `${action.title} completed.`
          })}
        >
          {action.title}
        </Button>
      ))}
    </Space>
  );
}

function relatedControlActions(controls: ControlValueResponse[], actions: OperatorConsoleActionDescriptor[]): OperatorConsoleActionDescriptor[] {
  const relatedActionIds = uniqueStrings(controls.flatMap((control) => control.descriptor.relatedActionIds));
  return relatedActionIds
    .map((actionId) => actions.find((action) => action.id === actionId))
    .filter((action): action is OperatorConsoleActionDescriptor => Boolean(action && action.status === 'implemented'));
}

function uniqueBuilderControlsForTabs(controls: ControlValueResponse[]): ControlValueResponse[] {
  const seen = new Set<string>();
  const result: ControlValueResponse[] = [];
  for (const control of controls) {
    const builderId = control.descriptor.ui.builderId;
    const key = builderId || control.descriptor.id;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(control);
  }
  return result;
}

function pluginScopeControls(controls: ControlValueResponse[], pluginId: string): ControlValueResponse[] {
  return controls.filter((control) => {
    const storage = asRecord(control.descriptor.storage);
    const matchesPlugin = stringValue(storage.pluginId) === pluginId || control.descriptor.id.includes(pluginId);
    return matchesPlugin && (stringValue(storage.path) !== 'enabled' || control.descriptor.ui.widget === 'builder');
  });
}

function pluginConfigFromControls(controls: ControlValueResponse[]): JsonRecord {
  const config: JsonRecord = {};
  for (const control of controls) {
    const path = pluginConfigPath(control);
    if (path) {
      setConfigPath(config, path, control.effectiveValue);
    }
  }
  return config;
}

function pluginConfigPath(control: ControlValueResponse): string | undefined {
  const storage = asRecord(control.descriptor.storage);
  return stringValue(storage.kind) === 'plugin-scope-config' ? stringValue(storage.path) : undefined;
}

function setConfigPath(config: JsonRecord, path: string, value: unknown): void {
  const segments = path.split('.').filter(Boolean);
  let current = config;
  for (const segment of segments.slice(0, -1)) {
    const next = asRecord(current[segment]);
    current[segment] = next;
    current = next;
  }
  const key = segments.at(-1);
  if (key) {
    current[key] = value;
  }
}

function configWithControlPaths(currentConfig: JsonRecord, nextConfig: JsonRecord, controls: ControlValueResponse[]): JsonRecord {
  return mergeConfigPaths(
    currentConfig,
    nextConfig,
    controls.flatMap((control) => pluginConfigPath(control) ?? [])
  );
}

function sameConfigValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function ScopeRolesPanel(props: { scope: JsonRecord; roles: string[]; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const [query, setQuery] = useState('');
  const scopeId = stringValue(props.scope.id);
  const assignments = asArray(props.scope.roleAssignments).map(asRecord);
  const normalizedQuery = query.trim().toLowerCase();
  const visibleAssignments = normalizedQuery
    ? assignments.filter((assignment) => {
      const identity = asRecord(assignment.identity);
      return [
        scopeRoleIdentityLabel(assignment),
        stringValue(identity.wid ?? assignment.principalWid ?? assignment.targetWid),
        stringValue(assignment.roleName)
      ].join(' ').toLowerCase().includes(normalizedQuery);
    })
    : assignments;
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {assignments.length >= 8 ? (
        <Input.Search
          allowClear
          value={query}
          placeholder="Search roles by name, ID, or role"
          onChange={(event) => setQuery(event.target.value)}
        />
      ) : null}
      <div className="scope-role-list">
        {visibleAssignments.map((assignment, index) => {
          const identity = asRecord(assignment.identity);
          const targetWid = stringValue(identity.wid ?? assignment.principalWid ?? assignment.targetWid);
          const currentRole = stringValue(assignment.roleName);
          const choices = uniqueStrings([currentRole, ...props.roles].filter(Boolean));
          const identityLabel = scopeRoleIdentityLabel(assignment);
          return (
            <article className="resource-list-item scope-role-row" key={rowKey(assignment, index)}>
              <div className="resource-list-title">
                <Typography.Text>{identityLabel}</Typography.Text>
                <Typography.Text code>{targetWid}</Typography.Text>
              </div>
              <Select
                disabled={!targetWid || !scopeId}
                value={currentRole || 'none'}
                style={{ minWidth: 180 }}
                options={[{ value: 'none', label: 'none' }, ...choices.map((role) => ({ value: role, label: role }))]}
                onChange={(nextRole) => void saveScopeRole({ runAction: props.runAction, targetWid, scopeId, currentRole, nextRole })}
              />
            </article>
          );
        })}
      </div>
      {!assignments.length ? <Typography.Text type="secondary">No role assignments.</Typography.Text> : null}
      {assignments.length && !visibleAssignments.length ? <Typography.Text type="secondary">No matching role assignments.</Typography.Text> : null}
    </Space>
  );
}

function scopeRoleIdentityLabel(assignment: JsonRecord): string {
  const identity = asRecord(assignment.identity);
  const targetWid = stringValue(identity.wid ?? assignment.principalWid ?? assignment.targetWid);
  return readableDisplayNameForRecord({
    ...identity,
    principalDisplayName: assignment.principalDisplayName,
    principalWid: assignment.principalWid,
    targetWid,
    wid: targetWid
  }) ?? (targetWid || 'Unknown identity');
}

async function saveScopeRole(input: { runAction: ReturnType<typeof useOperatorActionRunner>['runAction']; targetWid: string; scopeId: string; currentRole: string; nextRole: string }): Promise<void> {
  if (input.currentRole) {
    await input.runAction({ actionId: 'permission.revoke', body: { targetWid: input.targetWid, scopeId: input.scopeId, roleName: input.currentRole }, confirm: true, successMessage: 'Previous scope role revoked.' });
  }
  if (input.nextRole !== 'none') {
    await input.runAction({ actionId: 'permission.grant', body: { targetWid: input.targetWid, scopeId: input.scopeId, roleName: input.nextRole }, confirm: true, successMessage: 'Scope role granted.' });
  }
}

function ScopeTimezoneSetting(props: { scope: JsonRecord; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const [value, setValue] = useState<string | null>(stringValue(props.scope.configuredTimezone ?? props.scope.timezone) || null);
  const [resolution, setResolution] = useState(props.scope);
  const [saving, setSaving] = useState(false);
  const source = asRecord(resolution.timezoneSource);
  return <Space direction="vertical">
    <Typography.Text>Scope timezone</Typography.Text>
    <TimezoneInput value={value} disabled={saving} loading={saving} onChange={(timezone) => {
      const previous = value;
      setValue(timezone);
      setSaving(true);
      void props.runAction<JsonRecord>({
        actionId: 'scope.timezone',
        body: { scopeId: stringValue(props.scope.id), timezone },
        refreshOnSuccess: false,
        successMessage: 'Scope timezone saved.'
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
        onChange={(locale) => void props.runAction({ actionId: 'language.set', body: { subjectKind: 'SCOPE', subjectId: scopeId, locale }, confirm: true, successMessage: 'Scope language saved.' })}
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
                successMessage: 'Language pack installed for scope.'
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

function ScopeArchivePanel(props: { scope: JsonRecord; policy: JsonRecord; runtimeBindingId: string; onChanged: () => void }): ReactElement {
  const { message, modal } = App.useApp();
  const scopeId = stringValue(props.scope.id);
  const archiveAllGroupScopes = props.policy.archiveAllManagedGroups !== false;
  const communityAccessAllScopes = props.policy.communityMemberAccess !== false;
  const scopeIds = new Set(asArray(props.policy.scopeIds).map(String));
  const included = archiveAllGroupScopes || scopeIds.has(scopeId);
  const scopePolicy = asRecord(asRecord(props.policy.scopePolicies)[scopeId]);
  const [noticeDraft, setNoticeDraft] = useState(() => stringValue(scopePolicy.noticeTemplate));
  const communityMemberAccess = communityAccessAllScopes || scopePolicy.communityMemberAccess === true;
  const save = async (nextPolicy: JsonRecord) => {
    try {
      const scopePolicies = asRecord(nextPolicy.scopePolicies);
      await api('/api/v1/chat/archive-policy', { method: 'POST', bodyJson: {
        ...nextPolicy,
        scopePolicies: { ...scopePolicies, [scopeId]: { ...asRecord(scopePolicies[scopeId]), noticeTemplate: noticeDraft } },
        runtimeBindingId: props.runtimeBindingId
      } });
      message.success('Archive policy saved.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const saveScopeKey = (key: string, value: unknown) => {
    const nextPolicy = { ...props.policy, scopePolicies: { ...asRecord(props.policy.scopePolicies), [scopeId]: { ...scopePolicy, noticeTemplate: noticeDraft, [key]: value } } };
    if (['includeCommands', 'includeBotMessages', 'communityMemberAccess'].includes(key)) {
      const isAccessChange = key === 'communityMemberAccess';
      modal.confirm({
        title: isAccessChange
          ? 'Change community member archive access'
          : 'Change archive capture',
        content: isAccessChange
          ? 'This changes whether community members can read child-group archives for this scope when the global toggle is off.'
          : 'This changes what content is captured into the archive.',
        okButtonProps: { danger: true },
        onOk: () => void save(nextPolicy)
      });
      return;
    }
    void save(nextPolicy);
  };
  const saveRetentionDays = (value: number | string | null) => {
    const nextPolicy = { ...props.policy };
    if (typeof value === 'number') nextPolicy.retentionDays = value;
    else delete nextPolicy.retentionDays;
    void save(nextPolicy);
  };
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Checkbox disabled={archiveAllGroupScopes} checked={included} onChange={(event) => {
        const nextScopeIds = new Set(scopeIds);
        if (event.target.checked) nextScopeIds.add(scopeId);
        else nextScopeIds.delete(scopeId);
        void save({ ...props.policy, scopeIds: [...nextScopeIds] });
      }}>Archive this scope</Checkbox>
      {archiveAllGroupScopes ? <Typography.Text type="secondary">Global toggle enabled: chat archiving is on for all group scopes.</Typography.Text> : null}
      <Space direction="vertical" size={4}>
        <InputNumber min={1} max={3650} value={typeof props.policy.retentionDays === 'number' ? props.policy.retentionDays : null} onChange={saveRetentionDays} addonAfter="retention days" />
        <Typography.Text type="secondary">Leave blank for indefinite message/search retention. Large media keeps the separate bulky-media retention rule.</Typography.Text>
      </Space>
      <Checkbox disabled={communityAccessAllScopes} checked={communityMemberAccess} onChange={(event) => saveScopeKey('communityMemberAccess', event.target.checked)}>Community member archive access</Checkbox>
      {communityAccessAllScopes ? <Typography.Text type="secondary">Global toggle enabled: community member access is on for all managed community scopes.</Typography.Text> : null}
      <Checkbox checked={Boolean(scopePolicy.includeCommands)} onChange={(event) => saveScopeKey('includeCommands', event.target.checked)}>Include commands</Checkbox>
      <ValueTemplateBuilder label="Private archive notice override" value={noticeDraft}
        variables={CHAT_ARCHIVE_NOTICE_TEMPLATE_DEFINITION.variables} allowDefault multiline maxLength={4000}
        defaultSource={stringValue(props.policy.noticeTemplate) || 'Open the archive: {archiveUrl}'}
        placeholder="Leave blank to use the account notice" onChange={setNoticeDraft}
        onCommit={value => {
          const nextPolicy = { ...props.policy, scopePolicies: { ...asRecord(props.policy.scopePolicies), [scopeId]: { ...scopePolicy, noticeTemplate: value } } };
          void api('/api/v1/chat/archive-policy', { method: 'POST', bodyJson: { ...nextPolicy, runtimeBindingId: props.runtimeBindingId } })
            .catch(error => message.error(errorMessage(error)));
        }} />
      <Checkbox checked={Boolean(scopePolicy.includeBotMessages)} onChange={(event) => saveScopeKey('includeBotMessages', event.target.checked)}>Include bot messages</Checkbox>
    </Space>
  );
}

function countLabel(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : (plural ?? `${singular}s`)}`;
}

function scopeArchiveSummary(scope: JsonRecord, policy: JsonRecord): { detail: string; tags: string[] } {
  const scopeId = stringValue(scope.id);
  const archiveAllGroupScopes = policy.archiveAllManagedGroups !== false;
  const scopeIds = new Set(asArray(policy.scopeIds).map(String));
  const included = archiveAllGroupScopes || scopeIds.has(scopeId);
  const scopePolicy = asRecord(asRecord(policy.scopePolicies)[scopeId]);
  const retention = typeof policy.retentionDays === 'number' ? `${policy.retentionDays} day retention` : 'indefinite retention';
  const tags = [
    archiveAllGroupScopes ? 'global capture' : included ? 'included' : 'not included',
    retention,
    scopePolicy.includeCommands ? 'commands' : 'no commands'
  ];
  const detail = included
    ? `Archive capture is on with ${retention}.`
    : `Archive capture is off with ${retention}.`;
  return { detail, tags };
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
    scopeId,
    countLabel(groupCount, 'group'),
    pluginCount ? countLabel(pluginCount, 'plugin') : '',
    roleCount ? countLabel(roleCount, 'role') : ''
  ].filter(Boolean);
  return (
    <div className={['scope-hierarchy-row', props.selected ? 'selected' : ''].filter(Boolean).join(' ')}>
      <div className="scope-hierarchy-row-main">
        <Typography.Text strong>{stringValue(props.scope.name, scopeId || 'Scope')}</Typography.Text>
        <Tag>{titleCase(stringValue(props.scope.kind, 'scope'))}</Tag>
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
  return [scope.name ?? scope.id ?? 'Scope', scope.kind, scope.id].filter(Boolean).map(String).join(' / ');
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
    return 'This scope';
  }
  if (scopeKey === '__global__') {
    return 'Account-wide';
  }
  return `Scope ${scopeKey}`;
}

function quotaUsageIdentityLabel(identity: JsonRecord): string {
  return displayNameForRecord(identity, 'Unknown identity');
}

function formatRequestCount(count: number): string {
  return `${count.toLocaleString()} request${count === 1 ? '' : 's'}`;
}

function roleNames(data: JsonRecord): string[] {
  return uniqueStrings(asArray(data.roles).map((role) => stringValue(asRecord(role).name)).filter(Boolean));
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

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
