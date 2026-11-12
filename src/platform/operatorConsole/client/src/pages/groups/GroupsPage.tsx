import { ProviderOperationsPanel } from '../whatsapp/ProviderOperationsPanel';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Avatar, Badge, Button, Card, Collapse, Descriptions, Drawer, Empty, Form, Input, Popconfirm, Segmented, Select, Space, Switch, Tabs, Tag, Tooltip, Typography } from 'antd';
import { DangerRow, DangerZone, EntityRow, FactList, Section, SettingRow, StatusLabel, sentenceCase } from '../../components/modern';
import { GitBranch, Play, Plus, RefreshCw, Settings, ShieldAlert, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { EntityRail, EntityWorkspace, WorkbenchLayout, WorkspaceStack } from '../../components/WorkbenchLayout';
import type { JsonRecord } from '../../components/value';
import { SchemaValueInput, StringListInput } from '../../components/SchemaForm';
import type { ControlSchemaMetadata, ControlUiHint } from '../../types';
import { LatestRequestController } from './latestRequest';
import { memberDisplayName, memberOptionPathsForNativeControl, memberOptionsForNativeControl, type WidSelectOption } from './memberOptions';

export type GroupKind = 'community' | 'announcement' | 'child' | 'standalone' | 'orphan';
type GroupInventoryView = 'current' | 'managed' | 'discovered' | 'ignored' | 'left' | 'all';

interface GroupBindingOption {
  runtimeBindingId: string;
  whatsAppSessionId: string;
  whatsAppAccountId: string;
  envFile?: string | undefined;
  label: string;
}

export interface GroupSummary {
  id: string;
  chatId: string;
  displayName: string;
  enrollmentStatus: string;
  managementMode: string;
  scopes?: Array<{
    id: string;
    name: string;
    kind: string;
    directlyAttached: boolean;
    inheritedFromCommunityChatId?: string | undefined;
    inheritedFromCommunityName?: string | undefined;
  }> | undefined;
  communityPolicy?: {
    enabled: boolean;
    createdAt?: string | undefined;
    updatedAt?: string | undefined;
  } | undefined;
  communityMetadata?: {
    linkedParentChatId?: string | undefined;
    isCommunity?: boolean | undefined;
    isCommunityAnnounce?: boolean | undefined;
    metadataSource?: string | undefined;
    observedAt?: string | undefined;
  } | undefined;
  latestCapability?: {
    botIsMember: boolean;
    botIsAdmin: boolean;
    botIsSuperAdmin: boolean;
    checkedAt: string;
  } | undefined;
}

interface CommunityNode {
  community: GroupSummary;
  announcementGroups: GroupSummary[];
  childGroups: GroupSummary[];
}

export interface GroupTreeState {
  ok: boolean;
  groups: GroupSummary[];
  communities: CommunityNode[];
  standaloneGroups: GroupSummary[];
  orphanChildGroups: GroupSummary[];
  bindings: GroupBindingOption[];
  selectedBinding: GroupBindingOption | null;
}

interface ScopeNode {
  id: string;
  kind: string;
  name: string;
  groupCount: number;
  children?: ScopeNode[] | undefined;
}

interface ScopeTreeState {
  roots: ScopeNode[];
}

interface ScopeOption {
  value: string;
  label: string;
  kind: string;
}

interface LiveDetail {
  status?: GroupSummary | null | undefined;
  metadata?: JsonRecord | undefined;
  participants?: Array<{
    wid: string;
    identityId: string;
    isBot: boolean;
    displayName?: string;
    isAdmin: boolean;
    isSuperAdmin: boolean;
  }> | undefined;
  capabilities?: JsonRecord | undefined;
  contacts?: Array<{ wid: string; identityId: string; displayName?: string }> | undefined;
  botIdentityId?: string | undefined;
  nativeControls?: NativeControlsState | undefined;
  liveWarnings?: string[] | undefined;
  liveError?: string | undefined;
}

interface NativeCatalogResponse {
  generatedAt: string;
  controls: NativeControlDescriptor[];
}

interface NativeControlsState {
  targetKind: string;
  role: JsonRecord;
  controls: NativeControlState[];
}

interface NativeControlState {
  descriptor: NativeControlDescriptor;
  availability: NativeControlAvailability;
  currentValue?: unknown;
}

interface NativeControlDescriptor {
  id: string;
  area: string;
  label: string;
  description: string;
  section: string;
  order: number;
  targetKinds: string[];
  requiredRole: string;
  requiredCapabilities: string[];
  mutationKind: string;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  implementation: string;
  bulkSupported: boolean;
  dangerous: boolean;
  runtimeActionId?: string | undefined;
  memberOptionRules?: Array<{
    path: string;
    eligibility: 'known-non-participants' | 'participants' | 'non-admin-participants' | 'admin-participants';
    when?: { path: string; equals: string } | undefined;
  }> | undefined;
  unsupportedReason?: string | undefined;
}

interface NativeControlAvailability {
  visible: boolean;
  enabled: boolean;
  reason?: string | undefined;
  targetKind: string;
  requiredRole: string;
  implementation: string;
}

export function GroupsPage(props: RoutedPageProps): ReactElement {
  const { message, modal } = App.useApp();
  const [selected, setSelected] = useState<{ group: GroupSummary; kind: GroupKind } | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [createChildParentChatId, setCreateChildParentChatId] = useState<string | null>(null);
  const [createCommunityOpen, setCreateCommunityOpen] = useState(false);
  const [inventoryView, setInventoryView] = useState<GroupInventoryView>('current');
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const treePath = useMemo(
    () => runtimeBindingId ? withQueryParams('/api/v1/groups/tree', groupTreeQueryParams(runtimeBindingId, inventoryView)) : null,
    [runtimeBindingId, inventoryView]
  );
  const tree = useOptionalPageData<GroupTreeState>(treePath, props.refreshKey, props.onAuthLost);
  const scopes = useOptionalPageData<ScopeTreeState>(runtimeBindingId ? withQueryParams('/api/v1/scopes/tree', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const nativeCatalog = useOptionalPageData<NativeCatalogResponse>(runtimeBindingId ? withQueryParams('/api/v1/whatsapp/native-controls', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const scopeChoices = useMemo(() => flattenScopeOptions(scopes.data?.roots ?? []), [scopes.data?.roots]);

  useEffect(() => {
    if (!selected || !tree.data) {
      return;
    }
    const next = groupSelectionForChatId(tree.data, selected.group.chatId);
    if (next && (next.group !== selected.group || next.kind !== selected.kind)) {
      setSelected(next);
    } else if (!next) {
      setSelected(null);
    }
  }, [selected?.group.chatId, selected?.group, selected?.kind, tree.data]);

  useEffect(() => {
    setSelected(null);
  }, [runtimeBindingId, inventoryView]);

  const run = async (work: () => Promise<unknown>, success: string): Promise<unknown | undefined> => {
    try {
      const result = await work();
      const operation = nativeControlOperationProgress(result);
      const failedSteps = failedOperationSteps(result);
      if (operation?.status === 'queued' || operation?.status === 'running') {
        message.info(`${success} The operation is running in the background.`);
      } else if (operation?.status === 'failed') {
        message.error(operation.error ?? `${success} The operation failed.`);
      } else if (failedSteps.length > 0) {
        message.warning(`${success} ${failedSteps.length} step(s) need attention.`);
      } else {
        message.success(success);
      }
      if (operation?.status !== 'queued' && operation?.status !== 'running') {
        tree.reload();
      }
      return result;
    } catch (error) {
      message.error(errorMessage(error));
      return undefined;
    }
  };

  return (
    <>
      <WorkspaceStack>
        <Card>
          <Space wrap className="operator-toolbar">
            <Button disabled={!runtimeBindingId} icon={<RefreshCw size={16} />} onClick={() => void run(() => api('/api/v1/groups/discover', { method: 'POST', bodyJson: { runtimeBindingId } }), 'WhatsApp groups refreshed.')}>Refresh from WhatsApp</Button>
            <Button disabled={!runtimeBindingId} type="primary" icon={<Plus size={16} />} onClick={() => setCreateGroupOpen(true)}>Create group</Button>
            <Button disabled={!runtimeBindingId} icon={<GitBranch size={16} />} onClick={() => setCreateCommunityOpen(true)}>Create community</Button>
            <Button disabled={!runtimeBindingId} onClick={() => {
              let inviteLink='';
              modal.confirm({title:'Join by WhatsApp invite link',content:<Space direction="vertical" className="full-width"><Typography.Paragraph>This joins as the selected WhatsApp account. Group administrators may need to approve the request. Bot enrollment is separate.</Typography.Paragraph><Input aria-label="WhatsApp invite link" placeholder="https://chat.whatsapp.com/…" onChange={event=>{inviteLink=event.target.value;}} /></Space>,okText:'Join / request access',onOk:async()=>{
                const result=await api<{status:string}>('/api/v1/whatsapp/group-join',{method:'POST',bodyJson:{runtimeBindingId,inviteLink,confirm:true}});
                message.success(result.status === 'joined' ? 'WhatsApp membership confirmed. Refresh groups to open it.' : 'Join submitted. Membership is awaiting confirmation or administrator approval.');tree.reload();
              }});
            }}>Join by invite</Button>
            <Segmented
              value={inventoryView}
              options={[
                { label: 'Current', value: 'current' },
                { label: 'Enrolled', value: 'managed' },
                { label: 'Discovered', value: 'discovered' },
                { label: 'Ignored', value: 'ignored' },
                { label: 'Left', value: 'left' },
                { label: 'All', value: 'all' }
              ]}
              onChange={(value) => setInventoryView(value as GroupInventoryView)}
            />
          </Space>
          {!runtimeBindingId ? (
            <Alert
              className="groups-runtime-alert"
              type="info"
              showIcon
              message="Select a bot in the header to manage groups and communities."
            />
          ) : null}
        </Card>

        {runtimeBindingId && tree.data && nativeCatalog.data ? (
          <BulkNativeControlsCard
            runtimeBindingId={runtimeBindingId}
            groups={tree.data.groups}
            controls={nativeCatalog.data.controls}
            modal={modal}
            onChanged={tree.reload}
          />
        ) : null}

        {runtimeBindingId ? (
          <AsyncBoundary state={tree}>
            {(data) => {
              const effectiveSelected = selected ?? firstGroupSelection(data);
              return (
                <WorkbenchLayout
                  className="groups-communities-page"
                  rail={(
                    <EntityRail title="Groups & Communities">
                      <GroupHierarchy
                        data={data}
                        onInspect={setSelected}
                        onCreateChild={setCreateChildParentChatId}
                      />
                    </EntityRail>
                  )}
                  workspace={(
                    <GroupDetailWorkspace
                      conversationPath={props.manifest.modules.flatMap(module => module.pages).find(page => page.renderer === 'chatArchive')?.path}
                      selected={effectiveSelected}
                      runtimeBindingId={runtimeBindingId}
                      scopes={scopeChoices}
                      nativeCatalogControls={nativeCatalog.data?.controls}
                      modal={modal}
                      onChanged={tree.reload}
                    />
                  )}
                />
              );
            }}
          </AsyncBoundary>
        ) : null}
      </WorkspaceStack>

      <CreateGroupDrawer
        open={createGroupOpen}
        scopes={scopeChoices}
        runtimeBindingId={runtimeBindingId}
        onClose={() => setCreateGroupOpen(false)}
        onCreated={() => {
          setCreateGroupOpen(false);
          tree.reload();
        }}
      />
      <CreateCommunityChildGroupDrawer
        open={Boolean(createChildParentChatId)}
        parentCommunity={tree.data?.communities
          .map((node) => node.community)
          .find((community) => community.chatId === createChildParentChatId)}
        scopes={scopeChoices}
        runtimeBindingId={runtimeBindingId}
        onClose={() => setCreateChildParentChatId(null)}
        onCreated={() => {
          setCreateChildParentChatId(null);
          tree.reload();
        }}
      />
      <CreateCommunityDrawer
        open={createCommunityOpen}
        runtimeBindingId={runtimeBindingId}
        onClose={() => setCreateCommunityOpen(false)}
        onCreated={() => {
          setCreateCommunityOpen(false);
          tree.reload();
        }}
      />
    </>
  );
}

function GroupHierarchy(props: {
  data: GroupTreeState;
  onInspect: (selection: { group: GroupSummary; kind: GroupKind }) => void;
  onCreateChild: (parentCommunityChatId: string) => void;
}): ReactElement {
  return (
    <Space direction="vertical" size="large" className="full-width">
      {props.data.communities.length ? (
        <section>
          <Typography.Title level={4}>Communities</Typography.Title>
          <Space direction="vertical" size="middle" className="full-width">
            {props.data.communities.map((community) => (
              <CommunityCard
                key={community.community.chatId}
                node={community}
                onInspect={props.onInspect}
                onCreateChild={props.onCreateChild}
              />
            ))}
          </Space>
        </section>
      ) : null}

      <GroupSection
        title="Standalone Groups"
        empty="No standalone groups"
        groups={props.data.standaloneGroups}
        kind="standalone"
        onInspect={props.onInspect}
      />
      <GroupSection
        title="Orphaned Community Children"
        empty="No orphaned child groups"
        groups={props.data.orphanChildGroups}
        kind="orphan"
        onInspect={props.onInspect}
      />
    </Space>
  );
}

function CommunityCard(props: {
  node: CommunityNode;
  onInspect: (selection: { group: GroupSummary; kind: GroupKind }) => void;
  onCreateChild: (parentCommunityChatId: string) => void;
}): ReactElement {
  const childCount = props.node.childGroups.length;
  const announcementCount = props.node.announcementGroups.length;
  return (
    <Card
      className="community-card"
      title={
        <Space direction="vertical" size={2} className="full-width">
          <GroupTitle group={props.node.community} kind="community" />
          <GroupMeta group={props.node.community} />
        </Space>
      }
      extra={
        <Space wrap>
          <Badge count={childCount} size="small"><Tag>child groups</Tag></Badge>
          <Button size="small" icon={<Plus size={15} />} onClick={() => props.onCreateChild(props.node.community.chatId)}>Child group</Button>
          <Button size="small" icon={<Settings size={15} />} onClick={() => props.onInspect({ group: props.node.community, kind: 'community' })}>Manage</Button>
        </Space>
      }
    >
      <Space direction="vertical" size="small" className="full-width">
        {announcementCount ? (
          <div className="group-card-grid">
            {props.node.announcementGroups.map((group) => (
              <GroupCard key={group.chatId} group={group} kind="announcement" onInspect={props.onInspect} />
            ))}
          </div>
        ) : null}
        <div className="group-card-grid">
          {props.node.childGroups.map((group) => (
            <GroupCard key={group.chatId} group={group} kind="child" onInspect={props.onInspect} />
          ))}
          {!props.node.childGroups.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No child groups" /> : null}
        </div>
      </Space>
    </Card>
  );
}

function GroupSection(props: {
  title: string;
  empty: string;
  groups: GroupSummary[];
  kind: GroupKind;
  onInspect: (selection: { group: GroupSummary; kind: GroupKind }) => void;
}): ReactElement {
  return (
    <section>
      <Typography.Title level={4}>{props.title}</Typography.Title>
      {props.groups.length ? (
        <div className="group-card-grid">
          {props.groups.map((group) => <GroupCard key={group.chatId} group={group} kind={props.kind} onInspect={props.onInspect} />)}
        </div>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.empty} />}
    </section>
  );
}

function GroupCard(props: {
  group: GroupSummary;
  kind: GroupKind;
  onInspect: (selection: { group: GroupSummary; kind: GroupKind }) => void;
}): ReactElement {
  return (
    <article className="group-card">
      <div className="group-card-header">
        <GroupTitle group={props.group} kind={props.kind} />
        <Tooltip title="Manage">
          <Button aria-label="Manage group" size="small" type="text" icon={<Settings size={15} />} onClick={() => props.onInspect({ group: props.group, kind: props.kind })} />
        </Tooltip>
      </div>
      <GroupMeta group={props.group} />
    </article>
  );
}

function GroupTitle(props: { group: GroupSummary; kind: GroupKind }): ReactElement {
  return (
    <Space size={6} wrap className="group-card-title">
      <Typography.Text strong className="group-card-primary-label">{props.group.displayName || props.group.chatId}</Typography.Text>
      <Tag color={kindColor(props.kind)}>{kindLabel(props.kind)}</Tag>
    </Space>
  );
}

function GroupMeta(props: { group: GroupSummary }): ReactElement {
  const scopeNames = (props.group.scopes ?? []).map((scope) => scope.name || scope.id);
  return (
    <Space direction="vertical" size={2} className="group-card-meta">
      <Typography.Text className="group-card-chat-id" type="secondary" copyable title={props.group.chatId}>{props.group.chatId}</Typography.Text>
      <Space wrap>
        <Tag color={enrollmentStatusColor(props.group.enrollmentStatus)}>{props.group.enrollmentStatus}</Tag>
        <Tag>{props.group.managementMode}</Tag>
        <BotRoleTag capability={props.group.latestCapability} />
        {scopeNames.slice(0, 3).map((scope) => <Tag key={scope}>{scope}</Tag>)}
      </Space>
    </Space>
  );
}

function BotRoleTag(props: { capability: GroupSummary["latestCapability"] }): ReactElement {
  if (!props.capability) {
    return <Tag>capability unknown</Tag>;
  }
  if (props.capability.botIsSuperAdmin) {
    return <Tag color="gold">super admin</Tag>;
  }
  if (props.capability.botIsAdmin) {
    return <Tag color="green">admin</Tag>;
  }
  if (props.capability.botIsMember) {
    return <Tag color="blue">member</Tag>;
  }
  return <Tag color="orange">not member</Tag>;
}

function BulkNativeControlsCard(props: {
  runtimeBindingId: string;
  groups: GroupSummary[];
  controls: NativeControlDescriptor[];
  modal: ReturnType<typeof App.useApp>['modal'];
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [targetChatIds, setTargetChatIds] = useState<string[]>([]);
  const [controlId, setControlId] = useState<string | undefined>();
  const [draft, setDraft] = useState<unknown>({});
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<unknown>(null);
  const [bulkMemberLiveDetails, setBulkMemberLiveDetails] = useState<LiveDetail[]>([]);
  const [bulkMemberOptionsLoading, setBulkMemberOptionsLoading] = useState(false);
  const controls = props.controls
    .filter((control) => control.bulkSupported)
    .sort((left, right) => left.section.localeCompare(right.section) || left.order - right.order);
  const selectedControl = controls.find((control) => control.id === controlId);
  const groupOptions = props.groups.map((group) => ({
    value: group.chatId,
    label: group.displayName || group.chatId,
    reference: group.chatId,
    searchText: `${group.displayName || ''} ${group.chatId}`.trim()
  }));

  useEffect(() => {
    if (selectedControl) {
      setDraft(defaultForNativeSchema(selectedControl.schema));
      setResult(null);
    }
  }, [selectedControl?.id]);

  useEffect(() => {
    let cancelled = false;
    if (selectedControl?.mutationKind !== 'members' || !targetChatIds.length) {
      setBulkMemberLiveDetails([]);
      setBulkMemberOptionsLoading(false);
      return () => {
        cancelled = true;
      };
    }
    setBulkMemberOptionsLoading(true);
    void Promise.all(targetChatIds.map(async (chatId) => {
      try {
        const query = runtimeBindingQuery(props.runtimeBindingId);
        return await api<LiveDetail>(`/api/v1/groups/${encodeURIComponent(chatId)}/live${query ? `?${query}` : ''}`);
      } catch {
        return null;
      }
    })).then((details) => {
      if (!cancelled) {
        setBulkMemberLiveDetails(details.filter((detail): detail is LiveDetail => Boolean(detail)));
      }
    }).finally(() => {
      if (!cancelled) {
        setBulkMemberOptionsLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedControl?.id, selectedControl?.mutationKind, targetChatIds.join('\n'), props.runtimeBindingId]);

  const execute = async (dryRun: boolean) => {
    if (!selectedControl || !targetChatIds.length) {
      message.warning('Choose a control and at least one target.');
      return;
    }
    const work = async (confirm = false) => {
      setRunning(true);
      try {
        const response = await api('/api/v1/whatsapp/native-controls/bulk', {
          method: 'POST',
          bodyJson: {
            runtimeBindingId: props.runtimeBindingId,
            controlId: selectedControl.id,
            targetChatIds,
            value: draft,
            dryRun,
            continueOnError: true,
            confirm
          }
        });
        setResult(response);
        const failedSteps = failedOperationSteps(response);
        if (failedSteps.length) {
          message.warning(`${dryRun ? 'Bulk preview complete.' : 'Bulk mutation complete.'} ${failedSteps.length} target(s) need attention.`);
        } else {
          message.success(dryRun ? 'Bulk preview complete.' : 'Bulk mutation complete.');
        }
        props.onChanged();
      } catch (error) {
        message.error(errorMessage(error));
      } finally {
        setRunning(false);
      }
    };
    if (!dryRun && selectedControl.dangerous) {
      props.modal.confirm({
        title: `Apply ${selectedControl.label}?`,
        content: `This will attempt ${selectedControl.label} on ${targetChatIds.length} target(s).`,
        okText: 'Apply',
        okButtonProps: { danger: true },
        onOk: () => work(true)
      });
      return;
    }
    await work(false);
  };

  return (
    <Card title="Bulk Native Controls">
      <Space direction="vertical" size="middle" className="full-width">
        <StringListInput
          className="full-width"
          mode="multiple"
          allowClear
          optionFilterProp="searchText"
          placeholder="Select groups or communities"
          value={targetChatIds}
          options={groupOptions}
          onChange={setTargetChatIds}
        />
        <Select
          className="full-width"
          showSearch
          optionFilterProp="label"
          placeholder="Choose a native control"
          value={controlId}
          options={controls.map((control) => ({
            value: control.id,
            label: `${control.section} / ${control.label}${control.implementation === 'implemented' ? '' : ' (unavailable)'}`
          }))}
          onChange={setControlId}
        />
        {selectedControl ? (
          <NativeControlInput
            descriptor={selectedControl}
            draft={draft}
            disabled={running || selectedControl.implementation !== 'implemented'}
            stringOptionsByPath={nativeControlStringOptions(selectedControl, bulkMemberLiveDetails, draft)}
            onChange={setDraft}
            onCommit={setDraft}
          />
        ) : null}
        {bulkMemberOptionsLoading ? <Typography.Text type="secondary">Loading member options...</Typography.Text> : null}
        {selectedControl && selectedControl.implementation !== 'implemented' ? (
          <Alert type="info" showIcon message={selectedControl?.unsupportedReason ?? 'This native control is not implemented by the selected runtime yet.'} />
        ) : null}
        <Space wrap>
          <Button disabled={!selectedControl || !targetChatIds.length || running} loading={running} icon={<RefreshCw size={15} />} onClick={() => void execute(true)}>Preview</Button>
          <Button disabled={!selectedControl || !targetChatIds.length || running || selectedControl.implementation !== 'implemented'} loading={running} danger={Boolean(selectedControl?.dangerous)} type="primary" icon={selectedControl?.dangerous ? <ShieldAlert size={15} /> : <Play size={15} />} onClick={() => void execute(false)}>Apply</Button>
        </Space>
        {result ? (
          <>
            <OperationResultSummary result={result} />
            <ResourceView value={result as JsonRecord} />
          </>
        ) : null}
      </Space>
    </Card>
  );
}

function NativeControlsPanel(props: {
  chatId: string;
  runtimeBindingId?: string | undefined;
  live?: LiveDetail | null | undefined;
  nativeControls?: NativeControlsState | undefined;
  catalogControls?: NativeControlDescriptor[] | undefined;
  sections?: string[] | undefined;
  excludeSections?: string[] | undefined;
  defaults?: Record<string, unknown> | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const included = new Set(props.sections ?? []);
  const excluded = new Set(props.excludeSections ?? []);
  const controls = nativeControlStatesWithCatalogDescriptors(props.nativeControls?.controls ?? [], props.catalogControls)
    .filter((control) => (!included.size || included.has(control.descriptor.section)) && !excluded.has(control.descriptor.section))
    .sort((left, right) => left.descriptor.section.localeCompare(right.descriptor.section) || left.descriptor.order - right.descriptor.order);
  if (!props.nativeControls) {
    return (
      <Alert
        type="info"
        showIcon
        message={props.live?.liveError
          ? 'These settings need WhatsApp to answer first.'
          : 'Loading WhatsApp settings…'}
      />
    );
  }
  if (!controls.length) {
    return <Typography.Text type="secondary">Nothing to change here.</Typography.Text>;
  }
  const bySection = new Map<string, NativeControlState[]>();
  for (const control of controls) {
    const rows = bySection.get(control.descriptor.section) ?? [];
    rows.push(control);
    bySection.set(control.descriptor.section, rows);
  }
  return (
    <Collapse
      className="native-control-collapse"
      defaultActiveKey={[...bySection.keys()].slice(0, 2)}
      items={[...bySection.entries()].map(([section, rows]) => ({
        key: section,
        label: sentenceCase(section),
        children: (
          <Space direction="vertical" size="middle" className="full-width">
            {rows.map((control) => (
              <NativeControlField
                key={control.descriptor.id}
                chatId={props.chatId}
                runtimeBindingId={props.runtimeBindingId}
                control={control}
                defaultValue={props.defaults?.[control.descriptor.id]}
                live={props.live}
                modal={props.modal}
                run={props.run}
              />
            ))}
          </Space>
        )
      }))}
    />
  );
}

function nativeControlStatesWithCatalogDescriptors(states: NativeControlState[], catalogControls: NativeControlDescriptor[] | undefined): NativeControlState[] {
  if (!catalogControls?.length) {
    return states;
  }
  const catalogById = new Map(catalogControls.map((descriptor) => [descriptor.id, descriptor]));
  return states.map((state) => {
    const catalogDescriptor = catalogById.get(state.descriptor.id);
    return catalogDescriptor ? { ...state, descriptor: { ...state.descriptor, ...catalogDescriptor } } : state;
  });
}

function NativeControlField(props: {
  chatId: string;
  runtimeBindingId?: string | undefined;
  control: NativeControlState;
  defaultValue?: unknown;
  live?: LiveDetail | LiveDetail[] | null | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const { descriptor, availability } = props.control;
  const [draft, setDraft] = useState<unknown>(() => nativeControlDraft(props.control, props.defaultValue));
  const [lastResult, setLastResult] = useState<unknown>(undefined);
  const [operationPollError, setOperationPollError] = useState<string | null>(null);
  const runRef = useRef(props.run);
  runRef.current = props.run;
  const activeOperation = nativeControlOperationProgress(lastResult);
  const operationPending = activeOperation?.status === 'queued' || activeOperation?.status === 'running';
  const draftResetKey = nativeControlDraftResetKey(props.control, props.defaultValue);
  useEffect(() => {
    setDraft(nativeControlDraft(props.control, props.defaultValue));
    setLastResult(undefined);
    setOperationPollError(null);
  }, [draftResetKey]);
  useEffect(() => {
    if (!operationPending || !activeOperation || !props.runtimeBindingId) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const result = await api(
          withQueryParams(
            `/api/v1/whatsapp/native-controls/operations/${encodeURIComponent(activeOperation.operationId)}`,
            { runtimeBindingId: props.runtimeBindingId }
          )
        );
        if (cancelled) {
          return;
        }
        setOperationPollError(null);
        const progress = nativeControlOperationProgress(result);
        if (progress?.status === 'queued' || progress?.status === 'running') {
          setLastResult(result);
          timer = setTimeout(() => void poll(), 3_000);
          return;
        }
        const remembered = await runRef.current(
          () => Promise.resolve(result),
          `${descriptor.label} applied.`
        );
        if (!cancelled) {
          setLastResult(remembered);
        }
      } catch (error) {
        if (!cancelled) {
          setOperationPollError(errorMessage(error));
          timer = setTimeout(() => void poll(), 5_000);
        }
      }
    };
    timer = setTimeout(() => void poll(), 1_500);
    return () => {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [activeOperation?.operationId, descriptor.label, operationPending, props.runtimeBindingId]);
  const disabled = !availability.enabled;
  const actionLike = descriptor.mutationKind === 'action' ||
    descriptor.mutationKind === 'destructive' ||
    descriptor.ui.widget === 'action';
  const explicitApplyOnly = descriptor.dangerous && nativeControlUsesStringListInput(descriptor);

  const commit = async (value: unknown = draft) => {
    if (disabled) {
      return;
    }
    const work = () => api('/api/v1/whatsapp/native-controls/mutate', {
      method: 'POST',
      bodyJson: {
        runtimeBindingId: props.runtimeBindingId,
        chatId: props.chatId,
        controlId: descriptor.id,
        value,
        confirm: descriptor.dangerous
      }
    });
    const runAndRemember = async () => {
      const result = await props.run(work, `${descriptor.label} applied.`);
      setLastResult(result);
    };
    if (descriptor.dangerous) {
      props.modal.confirm({
        title: `Apply ${descriptor.label}?`,
        content: descriptor.description,
        okText: 'Apply',
        okButtonProps: { danger: true },
        onOk: runAndRemember
      });
      return;
    }
    await runAndRemember();
  };

  return (
    <Card size="small" className="native-control-card">
      <Space direction="vertical" size="small" className="full-width">
        <Space wrap>
          <Typography.Text strong>{descriptor.label}</Typography.Text>
          <Tag>{descriptor.area}</Tag>
          <Tag color={descriptor.implementation === 'implemented' ? 'green' : descriptor.implementation === 'experimental' ? 'orange' : 'default'}>{descriptor.implementation}</Tag>
          {descriptor.dangerous ? <Tag color="red">dangerous</Tag> : null}
        </Space>
        <Typography.Text type="secondary">{descriptor.description}</Typography.Text>
        {!availability.enabled ? <Alert type="warning" showIcon message={availability.reason ?? 'Unavailable for this target.'} /> : null}
        {!actionLike ? (
          <NativeControlInput
            descriptor={descriptor}
            draft={draft}
            disabled={disabled}
            stringOptionsByPath={nativeControlStringOptions(descriptor, props.live, draft)}
            autoCommitStringLists={!explicitApplyOnly}
            onChange={setDraft}
            onCommit={(value) => {
              if (descriptor.mutationKind === 'image' || explicitApplyOnly) {
                setDraft(value);
                return;
              }
              void commit(value);
            }}
          />
        ) : null}
        <Button
          disabled={disabled || operationPending}
          loading={operationPending}
          danger={descriptor.dangerous}
          icon={descriptor.dangerous ? <ShieldAlert size={15} /> : <Play size={15} />}
          onClick={() => void commit()}
        >
          {operationPending ? 'Running' : actionLike ? 'Run' : 'Apply'}
        </Button>
        {operationPollError ? (
          <Alert
            type="warning"
            showIcon
            message="Operation status is temporarily unavailable"
            description={`${operationPollError} Status polling will retry automatically.`}
          />
        ) : null}
        {lastResult !== undefined ? (
          <>
            <OperationResultSummary result={lastResult} />
            <ResourceView value={lastResult as JsonRecord} />
          </>
        ) : null}
      </Space>
    </Card>
  );
}

function OperationResultSummary(props: { result: unknown }): ReactElement | null {
  const steps = operationAttentionSteps(props.result);
  if (!steps.length) {
    return null;
  }
  const failedSteps = steps.filter((step) => step.status === 'failed' || step.status === 'partial');
  const participantSteps = steps.filter((step) => step.kind === 'participant');
  return (
    <Space direction="vertical" size="small" className="full-width">
      <Alert
        type={operationSummaryAlertType(steps, failedSteps)}
        showIcon
        message={operationSummaryMessage(steps, failedSteps, participantSteps)}
        description={failedSteps.length ? failedSteps.map(operationStepFailureDescription).join(' ') : undefined}
      />
      <Space direction="vertical" size={4} className="full-width">
        {steps.map((step, index) => (
          <Space key={`${step.name}-${index}`} wrap size="small">
            <Tag color={operationStepColor(step.status)}>{step.status}</Tag>
            <Typography.Text>{step.label ?? operationStepLabel(step.name)}</Typography.Text>
            {step.detail ? <Typography.Text type="secondary" copyable>{step.detail}</Typography.Text> : null}
            {step.message ? <Typography.Text type="secondary">{step.message}</Typography.Text> : null}
          </Space>
        ))}
      </Space>
    </Space>
  );
}

interface NativeControlOperationProgress {
  operationId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  error?: string | undefined;
}

function nativeControlOperationProgress(result: unknown): NativeControlOperationProgress | undefined {
  const direct = recordValue(result);
  const nested = recordValue(direct?.result);
  for (const candidate of [direct, nested]) {
    if (
      typeof candidate?.operationId === 'string' &&
      (
        candidate.status === 'queued' ||
        candidate.status === 'running' ||
        candidate.status === 'succeeded' ||
        candidate.status === 'failed'
      )
    ) {
      return {
        operationId: candidate.operationId,
        status: candidate.status,
        ...(typeof candidate.error === 'string' ? { error: candidate.error } : {})
      };
    }
  }
  return undefined;
}

interface OperationStepView {
  name: string;
  status: string;
  kind?: 'operation' | 'participant' | 'bulk-target' | undefined;
  label?: string | undefined;
  detail?: string | undefined;
  message?: string | undefined;
}

function failedOperationSteps(result: unknown): OperationStepView[] {
  return operationAttentionSteps(result).filter((step) => step.status === 'failed' || step.status === 'partial');
}

function operationAttentionSteps(result: unknown): OperationStepView[] {
  return [
    ...operationSteps(result),
    ...participantResultSteps(result),
    ...bulkTargetSteps(result)
  ];
}

function operationSteps(result: unknown): OperationStepView[] {
  const record = resultRecords(result).find((entry) => Array.isArray(entry.steps));
  const rawSteps = Array.isArray(record?.steps) ? record.steps : [];
  return rawSteps.flatMap((step) => {
    const stepRecord = recordValue(step);
    if (!stepRecord) {
      return [];
    }
    const name = typeof stepRecord?.name === 'string' ? stepRecord.name : undefined;
    const status = typeof stepRecord?.status === 'string' ? stepRecord.status : undefined;
    if (!name || !status) {
      return [];
    }
    return [{
      name,
      status,
      kind: 'operation',
      ...(typeof stepRecord.message === 'string' ? { message: stepRecord.message } : {})
    }];
  });
}

function participantResultSteps(result: unknown): OperationStepView[] {
  return resultRecords(result).flatMap((record) => {
    const rawResults = Array.isArray(record.results) ? record.results : [];
    return rawResults.flatMap((entry) => {
      const entryRecord = recordValue(entry);
      if (!entryRecord || typeof entryRecord.participantWid !== 'string' || typeof entryRecord.status !== 'string') {
        return [];
      }
      const displayName = typeof entryRecord.displayName === 'string' && entryRecord.displayName.trim()
        ? entryRecord.displayName.trim()
        : undefined;
      const operation = typeof entryRecord.operation === 'string' ? entryRecord.operation : 'role change';
      return [{
        name: `${operation}:${entryRecord.participantWid}`,
        status: entryRecord.status,
        kind: 'participant',
        label: displayName ?? entryRecord.participantWid,
        ...(displayName ? { detail: entryRecord.participantWid } : {}),
        ...(typeof entryRecord.message === 'string' ? { message: entryRecord.message } : {})
      }];
    });
  });
}

function bulkTargetSteps(result: unknown): OperationStepView[] {
  const record = recordValue(result);
  const rawResults = Array.isArray(record?.results) ? record.results : [];
  return rawResults.flatMap((entry) => {
    const entryRecord = recordValue(entry);
    if (!entryRecord || typeof entryRecord.chatId !== 'string' || typeof entryRecord.status !== 'string') {
      return [];
    }
    if (entryRecord.status === 'succeeded' || entryRecord.status === 'would_run' || entryRecord.status === 'skipped') {
      return [];
    }
    return [{
      name: `bulk:${entryRecord.chatId}`,
      status: entryRecord.status,
      kind: 'bulk-target',
      label: entryRecord.chatId,
      ...(typeof entryRecord.reason === 'string' ? { message: entryRecord.reason } : {})
    }];
  });
}

function resultRecords(result: unknown): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  let current = recordValue(result);
  while (current && !seen.has(current) && records.length < 4) {
    records.push(current);
    seen.add(current);
    current = recordValue(current.result);
  }
  return records;
}

function operationSummaryAlertType(
  steps: OperationStepView[],
  failedSteps: OperationStepView[]
): 'success' | 'warning' | 'error' {
  if (!failedSteps.length) {
    return 'success';
  }
  return failedSteps.length === steps.length && failedSteps.some((step) => step.status === 'failed')
    ? 'error'
    : 'warning';
}

function operationSummaryMessage(
  steps: OperationStepView[],
  failedSteps: OperationStepView[],
  participantSteps: OperationStepView[]
): string {
  if (participantSteps.length) {
    const failedParticipants = participantSteps.filter((step) => step.status === 'failed' || step.status === 'partial');
    return failedParticipants.length
      ? `${failedParticipants.length} of ${participantSteps.length} participant role changes need attention.`
      : `All ${participantSteps.length} participant role changes completed.`;
  }
  return failedSteps.length
    ? `${failedSteps.length} of ${steps.length} operation items need attention.`
    : `All ${steps.length} operation items completed.`;
}

function operationStepFailureDescription(step: OperationStepView): string {
  const label = step.label ?? operationStepLabel(step.name);
  return step.message ? `${label}: ${step.message}` : label;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function operationStepColor(status: string): string {
  switch (status) {
    case 'succeeded':
      return 'green';
    case 'failed':
      return 'red';
    case 'partial':
      return 'orange';
    case 'skipped':
      return 'default';
    default:
      return 'blue';
  }
}

function operationStepLabel(name: string): string {
  const labels: Record<string, string> = {
    listCommunityChildren: 'List community children',
    dismantleCommunityChild: 'Dismantle community child',
    readMetadata: 'Read metadata',
    checkCapabilities: 'Check capabilities',
    resolveBotIdentity: 'Resolve bot identity',
    fetchParticipants: 'Fetch participants',
    removeParticipants: 'Remove participants',
    unlinkCommunity: 'Unlink from community',
    leaveGroup: 'Leave group',
    verifyWhatsAppAbsence: 'Verify WhatsApp absence',
    deleteChat: 'Delete chat',
    managementCleanup: 'Management cleanup'
  };
  return labels[name] ?? name;
}

function NativeControlInput(props: {
  descriptor: NativeControlDescriptor;
  draft: unknown;
  disabled: boolean;
  stringOptionsByPath?: Record<string, WidSelectOption[]> | undefined;
  autoCommitStringLists?: boolean | undefined;
  onChange: (value: unknown) => void;
  onCommit: (value: unknown) => void;
}): ReactElement {
  return (
    <SchemaValueInput
      schema={props.descriptor.schema}
      ui={props.descriptor.ui.widget === 'action' ? { widget: 'text' } : props.descriptor.ui}
      value={props.draft}
      disabled={props.disabled}
      stringOptionsByPath={props.stringOptionsByPath}
      autoCommitStringLists={props.autoCommitStringLists}
      onChange={props.onChange}
      onCommit={props.onCommit}
    />
  );
}

function nativeControlUsesStringListInput(descriptor: NativeControlDescriptor): boolean {
  return (
    (descriptor.schema.type === 'secret' && descriptor.schema.format === 'json') ||
    descriptor.ui.widget === 'tags' ||
    (descriptor.schema.type === 'array' && (!descriptor.schema.items || descriptor.schema.items.type === 'string'))
  );
}

function nativeControlDraft(control: NativeControlState, defaultValue: unknown): unknown {
  return control.currentValue ?? defaultValue ?? defaultForNativeSchema(control.descriptor.schema);
}

function nativeControlDraftResetKey(control: NativeControlState, defaultValue: unknown): string {
  return [
    control.descriptor.id,
    stableUnknownKey(control.currentValue),
    stableUnknownKey(defaultValue)
  ].join('\n');
}

function stableUnknownKey(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function defaultForNativeSchema(schema: ControlSchemaMetadata): unknown {
  if (schema.type === 'array') return [];
  if (schema.type === 'boolean') return false;
  if (schema.type === 'number') return 0;
  if (schema.type === 'object') {
    return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, child]) => [key, defaultForNativeSchema(child)]));
  }
  if (schema.type === 'enum') return schema.enum?.[0]?.value ?? '';
  return '';
}

function nativeControlStringOptions(control: NativeControlDescriptor, live: LiveDetail | LiveDetail[] | null | undefined, draft: unknown): Record<string, WidSelectOption[]> | undefined {
  if (control.mutationKind !== 'members') {
    return undefined;
  }
  const optionsByPath: Record<string, WidSelectOption[]> = {};
  for (const path of memberOptionPathsForNativeControl(control)) {
    const options = widOptionsForNativeControl(control, live, draft, path);
    if (options.length) {
      optionsByPath[path] = options;
    }
  }
  return Object.keys(optionsByPath).length ? optionsByPath : undefined;
}

function widOptionsForNativeControl(control: NativeControlDescriptor, live: LiveDetail | LiveDetail[] | null | undefined, draft: unknown, path: string): WidSelectOption[] {
  return memberOptionsForNativeControl(control, live, draft, path);
}

export function GroupDetailWorkspace(props: {
  embedded?: boolean;
  conversationPath?: string | undefined;
  selected: { group: GroupSummary; kind: GroupKind } | null;
  runtimeBindingId?: string | undefined;
  scopes: ScopeOption[];
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [live, setLive] = useState<LiveDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const group = props.selected?.group;
  const selectedTargetKey = group ? `${props.runtimeBindingId ?? ''}\n${group.chatId}` : '';
  const groupRef = useRef(group);
  const targetKeyRef = useRef(selectedTargetKey);
  const liveRequests = useRef(new LatestRequestController());
  groupRef.current = group;
  targetKeyRef.current = selectedTargetKey;

  const loadLive = useCallback(async () => {
    const chatId = groupRef.current?.chatId;
    if (!chatId) return;
    const requestTargetKey = `${props.runtimeBindingId ?? ''}\n${chatId}`;
    const request = liveRequests.current.begin();
    const isCurrent = () => request.isCurrent() && targetKeyRef.current === requestTargetKey;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (props.runtimeBindingId) params.set('runtimeBindingId', props.runtimeBindingId);
      const query = params.toString();
      const detail = await api<LiveDetail>(
        `/api/v1/groups/${encodeURIComponent(chatId)}/live${query ? `?${query}` : ''}`,
        { signal: request.signal }
      );
      if (isCurrent()) {
        setLive(detail);
      }
    } catch (error) {
      if (isCurrent()) {
        setLive({ status: groupRef.current ?? null, participants: [], liveError: errorMessage(error) });
      }
    } finally {
      if (isCurrent()) {
        request.finish();
        setLoading(false);
      }
    }
  }, [props.runtimeBindingId]);

  useEffect(() => {
    setLive(null);
    if (group) {
      void loadLive();
    } else {
      liveRequests.current.cancel();
      setLoading(false);
    }
    return () => liveRequests.current.cancel();
  }, [group?.chatId, loadLive]);

  const run = async (work: () => Promise<unknown>, success: string): Promise<unknown | undefined> => {
    try {
      const result = await work();
      const operation = nativeControlOperationProgress(result);
      const failedSteps = failedOperationSteps(result);
      if (operation?.status === 'queued' || operation?.status === 'running') {
        message.info(`${success} The operation is running in the background.`);
      } else if (operation?.status === 'failed') {
        message.error(operation.error ?? `${success} The operation failed.`);
      } else if (failedSteps.length > 0) {
        message.warning(`${success} ${failedSteps.length} step(s) need attention.`);
      } else {
        message.success(success);
      }
      if (operation?.status !== 'queued' && operation?.status !== 'running') {
        props.onChanged();
        await loadLive();
      }
      return result;
    } catch (error) {
      message.error(errorMessage(error));
      return undefined;
    }
  };

  if (props.embedded && group) {
    const kind = props.selected?.kind ?? 'standalone';
    return <EmbeddedGroupSettings group={group} kind={kind} live={live} loading={loading} loadLive={loadLive} run={run}
      runtimeBindingId={props.runtimeBindingId} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} />;
  }

  return (
    <EntityWorkspace
      title={group?.displayName ?? 'Group'}
      description={group?.chatId}
      emptyDescription="Select a group or community to manage WhatsApp settings, members, scopes, and lifecycle."
    >
      {group ? (
        <WorkspaceStack>
          {props.conversationPath && props.selected?.kind !== 'community' ? <Button href={`${props.conversationPath}?${new URLSearchParams({runtimeBindingId:props.runtimeBindingId ?? '',chatId:group.chatId})}`}>Open conversation & archive</Button> : null}
          <LiveDetailFeedback live={live} loading={loading} onRetry={loadLive} />
          <Tabs
            defaultActiveKey={props.embedded ? 'settings' : 'overview'}
            items={[
              {
                key: 'overview',
                label: 'Overview',
                children: <OverviewTab group={group} kind={props.selected?.kind ?? 'standalone'} live={live} loading={loading} onRefresh={loadLive} />
              },
              {
                key: 'management',
                label: 'Bot enrollment',
                children: <ManagementTab group={group} kind={props.selected?.kind ?? 'standalone'} runtimeBindingId={props.runtimeBindingId} run={run} />
              },
              {
                key: 'members',
                label: 'Members',
                children: <MembersTab group={group} runtimeBindingId={props.runtimeBindingId} live={live} loading={loading} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} run={run} />
              },
              {
                key: 'requests',
                label: 'Join requests',
                children: props.runtimeBindingId ? <ProviderOperationsPanel runtimeBindingId={props.runtimeBindingId} chatId={group.chatId} target="group" /> : null
              },
              {
                key: 'settings',
                label: 'WhatsApp Settings',
                children: <SettingsTab group={group} runtimeBindingId={props.runtimeBindingId} live={live} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} run={run} />
              },
              {
                key: 'community',
                label: 'Community Links',
                children: <CommunityLinksTab group={group} runtimeBindingId={props.runtimeBindingId} live={live} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} run={run} />
              },
              {
                key: 'scopes',
                label: 'Shared settings',
                children: <ScopesTab group={group} scopes={props.scopes} runtimeBindingId={props.runtimeBindingId} run={run} />
              },
              {
                key: 'danger',
                label: 'Danger Zone',
                children: <DangerTab group={group} kind={props.selected?.kind ?? 'standalone'} runtimeBindingId={props.runtimeBindingId} live={live} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} run={run} />
              }
            ].filter(tab => !props.embedded || !['overview', 'scopes'].includes(tab.key))}
          />
        </WorkspaceStack>
      ) : null}
    </EntityWorkspace>
  );
}

const GROUP_SECTIONS = [
  { id: 'members', label: 'Members' },
  { id: 'settings', label: 'Group settings' },
  { id: 'bot', label: 'Bot' },
  { id: 'community', label: 'Community' },
  { id: 'actions', label: 'More actions' },
  { id: 'danger', label: 'Danger zone' }
];

const ENROLLMENT_LABELS: Record<string, string> = {
  ENROLLED: 'Managed by the bot', DISCOVERED: 'Seen, not managed', IGNORED: 'Ignored', LEFT: 'The bot left this group'
};
const MODE_LABELS: Record<string, string> = { OBSERVE: 'Only watch', ASSIST: 'Help when asked', MANAGE: 'Fully manage' };

/** The group's WhatsApp settings inside Chats: one scrolling page, like WhatsApp's own group info. */
function EmbeddedGroupSettings(props: {
  group: GroupSummary;
  kind: GroupKind;
  live: LiveDetail | null;
  loading: boolean;
  loadLive: () => Promise<void>;
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
  runtimeBindingId?: string | undefined;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
}): ReactElement {
  const [showActions, setShowActions] = useState(false);
  useEffect(() => { setShowActions(false); }, [props.group.chatId]);
  const participants = props.live?.participants ?? [];
  const admins = participants.filter((participant) => participant.isAdmin || participant.isSuperAdmin).length;
  const jump = (id: string) => document.getElementById(`group-section-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const isCommunity = Boolean(props.group.communityMetadata?.isCommunity);
  return <div className="group-settings">
    <LiveDetailFeedback live={props.live} loading={props.loading} onRetry={props.loadLive} />
    <Section>
      <FactList facts={[
        { label: 'Type', value: kindLabel(props.kind) },
        { label: 'Members', value: props.live ? `${participants.length}${admins ? ` · ${admins} ${admins === 1 ? 'admin' : 'admins'}` : ''}` : props.loading ? 'Loading…' : 'Unknown' },
        { label: 'Bot', value: ENROLLMENT_LABELS[props.group.enrollmentStatus] ?? props.group.enrollmentStatus },
        { label: 'What the bot does', value: MODE_LABELS[props.group.managementMode] ?? props.group.managementMode },
        { label: 'WhatsApp ID', value: null, copy: props.group.chatId, technical: true },
        { label: 'Parent community', value: null, copy: props.group.communityMetadata?.linkedParentChatId ?? undefined, technical: true }
      ]} />
      <Space wrap size={6} className="group-section-nav">
        {GROUP_SECTIONS.filter((section) => section.id !== 'community' || isCommunity || props.group.communityMetadata?.linkedParentChatId || props.kind !== 'standalone')
          .map((section) => <Button key={section.id} size="small" onClick={() => jump(section.id)}>{section.label}</Button>)}
        <Button size="small" type="text" icon={<RefreshCw size={14} />} loading={props.loading} onClick={() => void props.loadLive()}>Refresh from WhatsApp</Button>
      </Space>
    </Section>
    <Section id="group-section-members" title="Members" description="People in this group and their WhatsApp roles. Add, remove or promote members here.">
      <MembersTab group={props.group} runtimeBindingId={props.runtimeBindingId} live={props.live} loading={props.loading} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} run={props.run} />
    </Section>
    <Section id="group-section-settings" title="Group settings" description="WhatsApp's own settings for this group, changed through the bot's account.">
      <SettingsTab group={props.group} runtimeBindingId={props.runtimeBindingId} live={props.live} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} run={props.run} />
    </Section>
    <Section id="group-section-bot" title="Bot" description="Whether the bot looks after this group, and how much it does.">
      <ManagementTab group={props.group} kind={props.kind} runtimeBindingId={props.runtimeBindingId} run={props.run} />
    </Section>
    <Section id="group-section-community" title="Community" description="How this group fits into its WhatsApp community.">
      <CommunityLinksTab group={props.group} runtimeBindingId={props.runtimeBindingId} live={props.live} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} run={props.run} />
    </Section>
    <Section id="group-section-actions" title="Join requests and more actions" description="Approve join requests and run other WhatsApp actions for this group."
      actions={showActions ? undefined : <Button size="small" onClick={() => setShowActions(true)}>Show</Button>}>
      {showActions && props.runtimeBindingId ? <ProviderOperationsPanel runtimeBindingId={props.runtimeBindingId} chatId={props.group.chatId} target="group" /> : null}
    </Section>
    <div id="group-section-danger">
      <DangerZone description="These change WhatsApp itself through the bot's account.">
        <DangerTab group={props.group} kind={props.kind} runtimeBindingId={props.runtimeBindingId} live={props.live} nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} run={props.run} />
      </DangerZone>
    </div>
  </div>;
}

function LiveDetailFeedback(props: {
  live: LiveDetail | null;
  loading: boolean;
  onRetry: () => Promise<void>;
}): ReactElement | null {
  if (props.loading) {
    return <Alert type="info" showIcon message="Getting the latest details from WhatsApp…" />;
  }
  const retry = <Button size="small" icon={<RefreshCw size={14} />} onClick={() => void props.onRetry()}>Retry</Button>;
  if (props.live?.liveError) {
    return (
      <Alert
        type="error"
        showIcon
        message="WhatsApp did not answer"
        description={props.live.liveError}
        action={retry}
      />
    );
  }
  if (props.live?.liveWarnings?.length) {
    return (
      <Alert
        type="warning"
        showIcon
        message="Some details could not be read from WhatsApp"
        description={(
          <ul>
            {props.live.liveWarnings.map((warning, index) => <li key={`${index}:${warning}`}>{warning}</li>)}
          </ul>
        )}
        action={retry}
      />
    );
  }
  return null;
}

function OverviewTab(props: {
  group: GroupSummary;
  kind: GroupKind;
  live: LiveDetail | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
}): ReactElement {
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Button loading={props.loading} icon={<RefreshCw size={15} />} onClick={() => void props.onRefresh()}>Refresh live details</Button>
      <Descriptions bordered column={1} size="small">
        <Descriptions.Item label="Type">{kindLabel(props.kind)}</Descriptions.Item>
        <Descriptions.Item label="Chat ID">{props.group.chatId}</Descriptions.Item>
        <Descriptions.Item label="Enrollment">{props.group.enrollmentStatus}</Descriptions.Item>
        <Descriptions.Item label="Mode">{props.group.managementMode}</Descriptions.Item>
        <Descriptions.Item label="Parent community">{props.group.communityMetadata?.linkedParentChatId ?? 'None'}</Descriptions.Item>
        <Descriptions.Item label="Participant count">{props.live?.participants?.length ?? 'Unknown'}</Descriptions.Item>
      </Descriptions>
      <Card title="Capabilities">
        <ResourceView value={props.live?.capabilities ?? props.group.latestCapability ?? {}} />
      </Card>
      <Card title="Live Metadata">
        <ResourceView value={props.live?.metadata ?? props.group.communityMetadata ?? {}} />
      </Card>
    </Space>
  );
}

function ManagementTab(props: {
  group: GroupSummary;
  kind: GroupKind;
  runtimeBindingId?: string | undefined;
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const { modal } = App.useApp();
  const [savingInheritance, setSavingInheritance] = useState(false);
  const isCommunity = props.kind === 'community' || props.group.communityMetadata?.isCommunity === true;
  const inheritedScopes = (props.group.scopes ?? [])
    .filter((scope) => scope.kind === 'COMMUNITY_LIKE' && scope.directlyAttached);
  const inheritanceEnabled = props.group.communityPolicy?.enabled === true;
  const target = groupManagementBody(props.runtimeBindingId);
  const runCommunityPolicyAction = async (body: Record<string, unknown>, success: string) => {
    setSavingInheritance(true);
    try {
      await props.run(
        () => api('/api/v1/operator-console/actions/group.communityInherit', {
          method: 'POST',
          bodyJson: {
            ...target,
            ...body,
            chatId: props.group.chatId,
            confirm: true
          }
        }),
        success
      );
    } finally {
      setSavingInheritance(false);
    }
  };
  const confirmCommunityInheritance = (enabled: boolean) => {
    modal.confirm({
      title: enabled ? 'Enable community inheritance' : 'Disable community inheritance',
      content: enabled
        ? 'Child groups linked to this community will inherit its directly attached community-like scopes and management mode.'
        : 'Inherited scope links will be removed from child groups. Direct child attachments and current management modes will be preserved.',
      okText: enabled ? 'Enable' : 'Disable',
      okButtonProps: { danger: true },
      onOk: () => runCommunityPolicyAction({ enabled }, enabled ? 'Community inheritance enabled.' : 'Community inheritance disabled.')
    });
  };
  const patchEnrollment = (action: 'enroll' | 'unenroll' | 'ignore' | 'unignore' | 'restore' | 'markLeft', success: string) =>
    props.run(
      () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/enrollment`, {
        method: 'PATCH',
        bodyJson: {
          ...target,
          action,
          displayName: props.group.displayName || props.group.chatId
        }
      }),
      success
    );
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <div className="m-setting-rows">
        <SettingRow label="Status" help="Managed groups get the bot's plugins and settings.">
          <StatusLabel tone={props.group.enrollmentStatus === 'ENROLLED' ? 'ok' : props.group.enrollmentStatus === 'LEFT' ? 'critical' : 'neutral'}>{ENROLLMENT_LABELS[props.group.enrollmentStatus] ?? props.group.enrollmentStatus}</StatusLabel>
        </SettingRow>
        <SettingRow label="What the bot does here" help="Only watch keeps the archive; help when asked answers commands; fully manage also runs plugins on its own.">
          <Select
            value={props.group.managementMode}
            style={{ minWidth: 180 }}
            aria-label="What the bot does here"
            options={['OBSERVE', 'ASSIST', 'MANAGE'].map((mode) => ({ value: mode, label: MODE_LABELS[mode] ?? mode }))}
            onChange={(mode) => void props.run(
              () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/management-mode`, {
                method: 'PATCH',
                bodyJson: { ...target, mode }
              }),
              'Saved.'
            )}
          />
        </SettingRow>
        {isCommunity ? (
          <SettingRow label="Share settings with its groups" help={inheritedScopes.length
            ? `The community's groups use: ${inheritedScopes.map((scope) => scope.name).join(', ')}.`
            : 'Attach a community shared setting to this community first.'}>
              <Switch
                checked={inheritanceEnabled}
                loading={savingInheritance}
                disabled={savingInheritance || (!inheritanceEnabled && inheritedScopes.length === 0)}
                onChange={confirmCommunityInheritance}
                aria-label="Share settings with its groups"
              />
          </SettingRow>
        ) : null}
      </div>
      <Space wrap>
        {props.group.enrollmentStatus === 'ENROLLED' ? (
          <Popconfirm
            title="Stop managing this group?"
            description="The bot stops running plugins here and the group leaves its shared settings. The bot stays in the WhatsApp group."
            okText="Remove"
            okButtonProps={{ danger: true }}
            onConfirm={() => void patchEnrollment('unenroll', 'Group removed from bot management.')}
          >
            <Button danger>Stop managing</Button>
          </Popconfirm>
        ) : (
          <Button type="primary" onClick={() => void patchEnrollment('enroll', 'Group enrolled in bot management.')}>Start managing</Button>
        )}
        {props.group.enrollmentStatus === 'IGNORED' ? (
          <Button onClick={() => void patchEnrollment('unignore', 'Group restored from ignored state.')}>Stop ignoring</Button>
        ) : (
          <Button onClick={() => void patchEnrollment('ignore', 'Group ignored.')}>Ignore</Button>
        )}
        {props.group.enrollmentStatus === 'LEFT' ? (
          <Button onClick={() => void patchEnrollment('restore', 'Group restored to discovered state.')}>Restore</Button>
        ) : null}
        <Popconfirm
          title="Mark this group as left?"
          description="Only WABP's records change. The bot does not leave the WhatsApp group."
          okText="Mark left"
          okButtonProps={{ danger: true }}
          onConfirm={() => void patchEnrollment('markLeft', 'Group marked left.')}
        >
          <Button danger>Mark as left</Button>
        </Popconfirm>
      </Space>
    </Space>
  );
}

function MembersTab(props: {
  group: GroupSummary;
  runtimeBindingId?: string | undefined;
  live: LiveDetail | null;
  loading: boolean;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const participants = props.live?.participants ?? [];
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <NativeControlsPanel
        chatId={props.group.chatId}
        runtimeBindingId={props.runtimeBindingId}
        live={props.live}
        nativeControls={props.live?.nativeControls}
        catalogControls={props.nativeCatalogControls}
        sections={['Group Members', 'Group Admins', 'Community Members', 'Community Admins']}
        modal={props.modal}
        run={props.run}
      />
      {participants.length ? (
        <div className="m-list member-list">
          {participants.map((participant) => {
            const displayName = memberDisplayName(participant, props.live?.contacts);
            const phone = /@(s\.whatsapp\.net|c\.us)$/.test(participant.wid) ? `+${participant.wid.split('@')[0]?.split(':')[0]}` : '';
            const named = displayName !== participant.wid;
            return (
              <EntityRow key={participant.identityId}
                leading={<Avatar size={34}>{named ? displayName.replace(/[^\p{L}]/gu, '').slice(0, 1).toUpperCase() : '?'}</Avatar>}
                title={named ? displayName : phone || 'Unknown member'}
                subtitle={named && phone ? phone : undefined}
                meta={participant.isSuperAdmin ? <StatusLabel tone="warning">Owner</StatusLabel> : participant.isAdmin ? <StatusLabel tone="ok">Admin</StatusLabel> : null} />
            );
          })}
        </div>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.loading ? 'Loading members…' : 'WhatsApp did not send the member list'} />}
    </Space>
  );
}

function SettingsTab(props: {
  group: GroupSummary;
  runtimeBindingId?: string | undefined;
  live: LiveDetail | null;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <NativeControlsPanel
        chatId={props.group.chatId}
        runtimeBindingId={props.runtimeBindingId}
        live={props.live}
        nativeControls={props.live?.nativeControls}
        catalogControls={props.nativeCatalogControls}
        excludeSections={['Group Members', 'Group Admins', 'Community Members', 'Community Admins', 'Community Structure', 'Danger Zone']}
        modal={props.modal}
        run={props.run}
      />
      <Collapse ghost className="raw-details" items={[{key:'details',label:'Everything WhatsApp reports about this group',children:<ResourceView value={props.live?.metadata ?? {}}/>}]}/>
    </Space>
  );
}

function CommunityLinksTab(props: {
  group: GroupSummary;
  runtimeBindingId?: string | undefined;
  live: LiveDetail | null;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const parent = props.group.communityMetadata?.linkedParentChatId;
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <FactList facts={[
        { label: 'Part of a community', value: parent ? 'Yes' : 'No' },
        { label: 'Is a community', value: props.group.communityMetadata?.isCommunity ? 'Yes' : 'No' },
        { label: 'Announcement group', value: props.group.communityMetadata?.isCommunityAnnounce ? 'Yes' : 'No' },
        { label: 'Parent community', value: null, copy: parent ?? undefined, technical: true }
      ]} />
      <NativeControlsPanel
        chatId={props.group.chatId}
        runtimeBindingId={props.runtimeBindingId}
        live={props.live}
        nativeControls={props.live?.nativeControls}
        catalogControls={props.nativeCatalogControls}
        sections={['Community Structure', 'Community Admission', 'General Chat']}
        defaults={{
          'community.groups.unlink': { parentCommunityChatId: parent ?? '' }
        }}
        modal={props.modal}
        run={props.run}
      />
      {!parent && !props.group.communityMetadata?.isCommunity ? <Typography.Text type="secondary">This group is not part of a community.</Typography.Text> : null}
    </Space>
  );
}

export function ScopesTab(props: {
  group: GroupSummary;
  scopes: ScopeOption[];
  runtimeBindingId?: string | undefined;
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const [form] = Form.useForm<{ scopeId: string }>();
  const attached = props.group.scopes ?? [];
  const directlyAttachedIds = new Set(attached.filter((scope) => scope.directlyAttached).map((scope) => scope.id));
  const available = props.scopes.filter((scope) => !directlyAttachedIds.has(scope.value));
  const target = groupManagementBody(props.runtimeBindingId);
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Form
        form={form}
        layout="vertical"
        onFinish={(values) => void props.run(async () => {
          await api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/scopes/${encodeURIComponent(values.scopeId)}`, {
            method: 'POST',
            bodyJson: {
              ...target,
              displayName: props.group.displayName || props.group.chatId
            }
          });
          form.resetFields();
        }, 'Scope attached.')}
      >
        <Form.Item name="scopeId" label="Attach scope directly" rules={[{ required: true, message: 'Choose a scope.' }]}>
          <Select
            showSearch
            options={available}
            optionFilterProp="label"
            placeholder={available.length ? 'Choose a scope' : 'No unattached scopes'}
          />
        </Form.Item>
        <Button type="primary" htmlType="submit" disabled={!available.length}>Attach scope directly</Button>
      </Form>
      {attached.length ? (
        <div className="scope-chip-list">
          {attached.map((scope) => (
            <Space key={scope.id} wrap>
              <Tag>{scope.name} / {scope.kind}</Tag>
              {scope.directlyAttached ? <Tag color="blue">Direct</Tag> : null}
              {scope.inheritedFromCommunityChatId ? (
                <Tag color="purple">
                  Inherited from {scope.inheritedFromCommunityName || scope.inheritedFromCommunityChatId}
                </Tag>
              ) : null}
              {scope.directlyAttached ? (
                <Popconfirm
                  title="Detach direct scope?"
                  description={scope.inheritedFromCommunityChatId
                    ? 'The direct attachment will be removed, but the group will remain covered through community inheritance.'
                    : 'The group remains known, but this scope will no longer target it.'}
                  okText="Detach"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void props.run(
                    () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/scopes/${encodeURIComponent(scope.id)}?${runtimeBindingQuery(props.runtimeBindingId)}`, { method: 'DELETE' }),
                    scope.inheritedFromCommunityChatId ? 'Direct attachment removed; inherited coverage remains.' : 'Scope detached.'
                  )}
                >
                  <Button size="small" danger icon={<Trash2 size={14} />}>Detach</Button>
                </Popconfirm>
              ) : null}
            </Space>
          ))}
        </div>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No scopes attached" />}
    </Space>
  );
}

function DangerTab(props: {
  group: GroupSummary;
  kind: GroupKind;
  runtimeBindingId?: string | undefined;
  live: LiveDetail | null;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const confirm = (title: string, content: string, work: () => Promise<unknown>, success: string) => {
    props.modal.confirm({
      title,
      content,
      okText: title,
      okButtonProps: { danger: true },
      onOk: () => props.run(work, success)
    });
  };
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <DangerRow title="Leave this group" description="The bot's WhatsApp account leaves the group." action={<Button danger icon={<Trash2 size={15} />} onClick={() => confirm(
        'Leave group',
        'The bot\'s WhatsApp account leaves this group. You can add it back from WhatsApp.',
        () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/leave`, { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId } }),
        'Group left.'
      )}>Leave group</Button>} />
      <NativeControlsPanel
        chatId={props.group.chatId}
        runtimeBindingId={props.runtimeBindingId}
        live={props.live}
        nativeControls={props.live?.nativeControls}
        catalogControls={props.nativeCatalogControls}
        sections={['Danger Zone']}
        modal={props.modal}
        run={props.run}
      />
    </Space>
  );
}

export function CreateGroupDrawer(props: {
  open: boolean;
  scopes: Array<{ value: string; label: string }>;
  runtimeBindingId?: string | undefined;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (props.open) {
      form.resetFields();
    }
  }, [form, props.open]);
  return (
    <Drawer title="Create Group" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        onFinish={async (values) => {
          setSaving(true);
          try {
            await api('/api/v1/groups', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values } });
            message.success('Group created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <Form.Item name="title" label="Group name" rules={[{ required: true, message: 'Group name is required.' }]}><Input /></Form.Item>
        <Form.Item name="participantWids" label="Initial members"><StringListInput tokenSeparators={[',', ' ']} placeholder="Known contact, phone, or WID" /></Form.Item>
        <Form.Item name="scopeId" label="Attach to scope"><Select allowClear showSearch optionFilterProp="label" options={props.scopes} /></Form.Item>
        <Form.Item name="autoSendInviteV4" label="Send private invite when direct add is blocked" valuePropName="checked" initialValue><Switch /></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving}>Create group</Button>
      </Form>
    </Drawer>
  );
}

export function CreateCommunityChildGroupDrawer(props: {
  open: boolean;
  parentCommunity?: GroupSummary | undefined;
  scopes: Array<{ value: string; label: string }>;
  runtimeBindingId?: string | undefined;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [parentLive, setParentLive] = useState<LiveDetail | null>(null);
  const [memberLoadError, setMemberLoadError] = useState<string | null>(null);
  const creatorOptions = useMemo(() => communityCreatorOptions(parentLive), [parentLive]);
  const attendeeOptions = useMemo(() => communityAttendeeOptions(parentLive), [parentLive]);

  useEffect(() => {
    form.resetFields();
    setParentLive(null);
    setMemberLoadError(null);
    if (!props.open || !props.parentCommunity || !props.runtimeBindingId) {
      return;
    }
    let active = true;
    setLoadingMembers(true);
    const params = new URLSearchParams({ runtimeBindingId: props.runtimeBindingId });
    void api<LiveDetail>(`/api/v1/groups/${encodeURIComponent(props.parentCommunity.chatId)}/live?${params.toString()}`)
      .then((live) => {
        if (active) setParentLive(live);
      })
      .catch((error) => {
        if (active) setMemberLoadError(errorMessage(error));
      })
      .finally(() => {
        if (active) setLoadingMembers(false);
      });
    return () => {
      active = false;
    };
  }, [form, props.open, props.parentCommunity?.chatId, props.runtimeBindingId]);

  return (
    <Drawer title="Create Community Child Group" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        onFinish={async (values) => {
          if (!props.parentCommunity) return;
          setSaving(true);
          try {
            await api(`/api/v1/communities/${encodeURIComponent(props.parentCommunity.chatId)}/groups`, {
              method: 'POST',
              bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values }
            });
            message.success('Community child group created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <Descriptions size="small" column={1} className="operator-form-context">
          <Descriptions.Item label="Parent community">{props.parentCommunity?.displayName || props.parentCommunity?.chatId || 'Unavailable'}</Descriptions.Item>
          {props.parentCommunity?.displayName ? <Descriptions.Item label="Reference">{props.parentCommunity.chatId}</Descriptions.Item> : null}
        </Descriptions>
        {memberLoadError ? <Alert type="error" showIcon message="Could not load community members" description={memberLoadError} /> : null}
        <Form.Item name="title" label="Group name" rules={[{ required: true, message: 'Group name is required.' }]}><Input /></Form.Item>
        <Form.Item
          name="creatorParticipantIdentityId"
          label="Creator"
          extra="This is the sole requested human during standalone creation. Provisioning pauses until WhatsApp confirms that they are actually present."
          rules={[{ required: true, message: 'Choose the group creator.' }]}
        >
          <Select
            showSearch
            loading={loadingMembers}
            disabled={Boolean(memberLoadError) || !props.parentCommunity}
            optionFilterProp="searchText"
            placeholder="Choose a community member"
            options={creatorOptions}
          />
        </Form.Item>
        <Form.Item
          name="participantWids"
          label="Post-link attendees"
          extra="These members are added or privately invited after the child group is linked. Individual failures do not fail child-group creation."
        >
          <StringListInput
            tokenSeparators={[',', ' ']}
            placeholder="Choose a community member or enter a phone/WID"
            options={attendeeOptions}
            loading={loadingMembers}
          />
        </Form.Item>
        <Form.Item name="scopeId" label="Attach to scope"><Select allowClear showSearch optionFilterProp="label" options={props.scopes} /></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving} disabled={!creatorOptions.length || Boolean(memberLoadError)}>Create child group</Button>
      </Form>
    </Drawer>
  );
}

function communityCreatorOptions(live: LiveDetail | null): Array<{ value: string; label: string; searchText: string }> {
  return uniqueCommunityMemberOptions(live).map((option) => ({
    value: option.identityId,
    label: option.reference ? `${String(option.label)} — ${option.reference}` : String(option.label),
    searchText: option.searchText ?? `${String(option.label)} ${option.reference ?? ''}`
  }));
}

function communityAttendeeOptions(live: LiveDetail | null): Array<{ value: string; label: string; reference?: string; searchText: string }> {
  return uniqueCommunityMemberOptions(live);
}

function uniqueCommunityMemberOptions(live: LiveDetail | null): Array<{
  identityId: string;
  value: string;
  label: string;
  reference?: string;
  searchText: string;
}> {
  const contacts = live?.contacts;
  const byIdentity = new Map<string, {
    identityId: string;
    value: string;
    label: string;
    reference?: string;
    searchText: string;
  }>();
  for (const participant of live?.participants ?? []) {
    if (participant.isBot || !participant.identityId || !participant.wid) continue;
    const displayName = memberDisplayName(participant, contacts);
    byIdentity.set(participant.identityId, {
      identityId: participant.identityId,
      value: participant.wid,
      label: displayName,
      ...(displayName !== participant.wid ? { reference: participant.wid } : {}),
      searchText: `${displayName} ${participant.wid} ${participant.identityId}`
    });
  }
  return [...byIdentity.values()].sort((left, right) => left.label.localeCompare(right.label));
}

export function CreateCommunityDrawer(props: {
  open: boolean;
  runtimeBindingId?: string | undefined;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  return (
    <Drawer title="Create Community" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Alert type="warning" showIcon message="Community creation uses private WhatsApp Web feature-provider internals and may be rejected by that provider." />
      <Form
        form={form}
        layout="vertical"
        className="drawer-form"
        onFinish={async (values) => {
          setSaving(true);
          try {
            await api('/api/v1/communities', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values } });
            message.success('Community created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <Form.Item name="title" label="Community name" rules={[{ required: true, message: 'Community name is required.' }]}><Input /></Form.Item>
        <Form.Item name="description" label="Description"><Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} /></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving}>Create community</Button>
      </Form>
    </Drawer>
  );
}

function flattenScopeOptions(nodes: ScopeNode[]): ScopeOption[] {
  const options: ScopeOption[] = [];
  const visit = (node: ScopeNode) => {
    options.push({
      value: node.id,
      label: `${node.name || node.id} / ${node.kind}`,
      kind: node.kind
    });
    for (const child of node.children ?? []) {
      visit(child);
    }
  };
  for (const node of nodes) {
    visit(node);
  }
  return options.sort((left, right) => left.label.localeCompare(right.label));
}

export function groupSelectionForChatId(tree: GroupTreeState, chatId: string): { group: GroupSummary; kind: GroupKind } | null {
  for (const node of tree.communities) {
    if (node.community.chatId === chatId) {
      return { group: node.community, kind: 'community' };
    }
    const announcement = node.announcementGroups.find((group) => group.chatId === chatId);
    if (announcement) {
      return { group: announcement, kind: 'announcement' };
    }
    const child = node.childGroups.find((group) => group.chatId === chatId);
    if (child) {
      return { group: child, kind: 'child' };
    }
  }
  const orphan = tree.orphanChildGroups.find((group) => group.chatId === chatId);
  if (orphan) {
    return { group: orphan, kind: 'orphan' };
  }
  const standalone = tree.standaloneGroups.find((group) => group.chatId === chatId);
  if (standalone) {
    return { group: standalone, kind: 'standalone' };
  }
  const group = tree.groups.find((candidate) => candidate.chatId === chatId);
  return group ? { group, kind: 'standalone' } : null;
}

function firstGroupSelection(tree: GroupTreeState): { group: GroupSummary; kind: GroupKind } | null {
  const community = tree.communities[0];
  if (community) {
    return { group: community.community, kind: 'community' };
  }
  const standalone = tree.standaloneGroups[0];
  if (standalone) {
    return { group: standalone, kind: 'standalone' };
  }
  const orphan = tree.orphanChildGroups[0];
  if (orphan) {
    return { group: orphan, kind: 'orphan' };
  }
  const group = tree.groups[0];
  return group ? { group, kind: 'standalone' } : null;
}

function groupManagementBody(runtimeBindingId: string | undefined): Record<string, string> {
  return runtimeBindingId ? { runtimeBindingId } : {};
}

function groupTreeQueryParams(runtimeBindingId: string, view: GroupInventoryView): Record<string, string | boolean | undefined> {
  switch (view) {
    case 'managed':
      return { runtimeBindingId, filter: 'ENROLLED' };
    case 'discovered':
      return { runtimeBindingId, filter: 'DISCOVERED' };
    case 'ignored':
      return { runtimeBindingId, filter: 'IGNORED' };
    case 'left':
      return { runtimeBindingId, filter: 'LEFT', includeInactive: true };
    case 'all':
      return { runtimeBindingId, includeInactive: true };
    case 'current':
      return { runtimeBindingId };
  }
}

function runtimeBindingQuery(runtimeBindingId: string | undefined): string {
  const params = new URLSearchParams();
  if (runtimeBindingId) params.set('runtimeBindingId', runtimeBindingId);
  return params.toString();
}

function kindLabel(kind: GroupKind): string {
  switch (kind) {
    case 'community':
      return 'Community';
    case 'announcement':
      return 'Announcement';
    case 'child':
      return 'Child group';
    case 'orphan':
      return 'Orphan child';
    case 'standalone':
      return 'Group';
  }
}

function kindColor(kind: GroupKind): string {
  switch (kind) {
    case 'community':
      return 'blue';
    case 'announcement':
      return 'purple';
    case 'child':
      return 'cyan';
    case 'orphan':
      return 'orange';
    case 'standalone':
      return 'default';
  }
}

function enrollmentStatusColor(status: string): string {
  switch (status) {
    case 'ENROLLED':
      return 'green';
    case 'DISCOVERED':
      return 'blue';
    case 'IGNORED':
      return 'orange';
    case 'LEFT':
      return 'red';
    default:
      return 'default';
  }
}
