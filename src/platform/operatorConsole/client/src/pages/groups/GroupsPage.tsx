import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Alert, App, Badge, Button, Card, Descriptions, Drawer, Empty, Form, Input, Popconfirm, Select, Space, Switch, Tabs, Tag, Tooltip, Typography } from 'antd';
import { GitBranch, Plus, RefreshCw, Settings, ShieldAlert, Trash2, UserMinus, UserPlus } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { EntityRail, EntityWorkspace, WorkbenchLayout, WorkspaceStack } from '../../components/WorkbenchLayout';
import type { JsonRecord } from '../../components/value';

type GroupKind = 'community' | 'announcement' | 'child' | 'standalone' | 'orphan';

interface GroupBindingOption {
  runtimeBindingId: string;
  whatsAppSessionId: string;
  botProfileId: string;
  envFile?: string | undefined;
  label: string;
}

interface GroupSummary {
  id: string;
  chatId: string;
  displayName: string;
  enrollmentStatus: string;
  managementMode: string;
  scopes?: Array<{ id: string; name: string; kind: string }> | undefined;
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
    checkedAt: string;
  } | undefined;
}

interface CommunityNode {
  community: GroupSummary;
  announcementGroups: GroupSummary[];
  childGroups: GroupSummary[];
}

interface GroupTreeState {
  ok: boolean;
  groups: GroupSummary[];
  communities: CommunityNode[];
  standaloneGroups: GroupSummary[];
  orphanChildGroups: GroupSummary[];
  bindings: GroupBindingOption[];
  selectedBinding: GroupBindingOption;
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
  participants?: Array<{ wid: string; displayName?: string; isAdmin: boolean; isSuperAdmin: boolean }> | undefined;
  capabilities?: JsonRecord | undefined;
  contacts?: Array<{ wid: string; displayName?: string }> | undefined;
  liveError?: string | undefined;
}

export function GroupsPage(props: RoutedPageProps): ReactElement {
  const { message, modal } = App.useApp();
  const [selectedBindingId, setSelectedBindingId] = useState<string | undefined>();
  const [selected, setSelected] = useState<{ group: GroupSummary; kind: GroupKind } | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState<{ open: boolean; parentCommunityChatId?: string | undefined }>({ open: false });
  const [createCommunityOpen, setCreateCommunityOpen] = useState(false);
  const query = new URLSearchParams();
  if (selectedBindingId) query.set('runtimeBindingId', selectedBindingId);
  const queryString = query.toString();
  const tree = usePageData<GroupTreeState>(`/api/v1/groups/tree${queryString ? `?${queryString}` : ''}`, props.refreshKey, props.onAuthLost);
  const scopes = usePageData<ScopeTreeState>('/api/v1/scopes/tree', props.refreshKey, props.onAuthLost);
  const scopeChoices = useMemo(() => flattenScopeOptions(scopes.data?.roots ?? []), [scopes.data?.roots]);
  const selectedBinding = tree.data?.bindings.find((binding) => binding.runtimeBindingId === selectedBindingId)
    ?? tree.data?.selectedBinding;
  const envFile = selectedBinding?.envFile;

  useEffect(() => {
    if (!selectedBindingId && tree.data?.selectedBinding?.runtimeBindingId) {
      setSelectedBindingId(tree.data.selectedBinding.runtimeBindingId);
    }
  }, [selectedBindingId, tree.data?.selectedBinding?.runtimeBindingId]);

  useEffect(() => {
    if (!selected || !tree.data) {
      return;
    }
    const next = groupSelectionForChatId(tree.data, selected.group.chatId);
    if (next && (next.group !== selected.group || next.kind !== selected.kind)) {
      setSelected(next);
    }
  }, [selected?.group.chatId, selected?.group, selected?.kind, tree.data]);

  const run = async (work: () => Promise<unknown>, success: string) => {
    try {
      await work();
      message.success(success);
      tree.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <>
      <WorkspaceStack>
        <Card>
          <Space wrap className="operator-toolbar">
            <Select
              value={selectedBinding?.runtimeBindingId}
              loading={tree.loading}
              style={{ minWidth: 300 }}
              options={(tree.data?.bindings ?? []).map((binding) => ({
                value: binding.runtimeBindingId,
                label: binding.label
              }))}
              onChange={(value) => {
                setSelectedBindingId(value);
                setSelected(null);
              }}
            />
            <Button icon={<RefreshCw size={16} />} onClick={() => void run(() => api('/api/v1/groups/discover', { method: 'POST', bodyJson: { envFile } }), 'WhatsApp groups refreshed.')}>Refresh from WhatsApp</Button>
            <Button type="primary" icon={<Plus size={16} />} onClick={() => setCreateGroupOpen({ open: true })}>Create group</Button>
            <Button icon={<GitBranch size={16} />} onClick={() => setCreateCommunityOpen(true)}>Create community</Button>
          </Space>
        </Card>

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
                      onCreateChild={(parentCommunityChatId) => setCreateGroupOpen({ open: true, parentCommunityChatId })}
                    />
                  </EntityRail>
                )}
                workspace={(
                  <GroupDetailWorkspace
                    selected={effectiveSelected}
                    envFile={envFile}
                    runtimeBindingId={selectedBinding?.runtimeBindingId}
                    scopes={scopeChoices}
                    modal={modal}
                    onChanged={tree.reload}
                  />
                )}
              />
            );
          }}
        </AsyncBoundary>
      </WorkspaceStack>

      <CreateGroupDrawer
        open={createGroupOpen.open}
        parentCommunityChatId={createGroupOpen.parentCommunityChatId}
        communities={tree.data?.communities.map((node) => node.community) ?? []}
        scopes={scopeChoices}
        envFile={envFile}
        onClose={() => setCreateGroupOpen({ open: false })}
        onCreated={() => {
          setCreateGroupOpen({ open: false });
          tree.reload();
        }}
      />
      <CreateCommunityDrawer
        open={createCommunityOpen}
        envFile={envFile}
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
      title={<GroupTitle group={props.node.community} kind="community" />}
      extra={
        <Space wrap>
          <Badge count={childCount} size="small"><Tag>child groups</Tag></Badge>
          <Button size="small" icon={<Plus size={15} />} onClick={() => props.onCreateChild(props.node.community.chatId)}>Child group</Button>
          <Button size="small" icon={<Settings size={15} />} onClick={() => props.onInspect({ group: props.node.community, kind: 'community' })}>Manage</Button>
        </Space>
      }
    >
      <Space direction="vertical" size="small" className="full-width">
        <GroupMeta group={props.node.community} />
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
          <Button size="small" type="text" icon={<Settings size={15} />} onClick={() => props.onInspect({ group: props.group, kind: props.kind })} />
        </Tooltip>
      </div>
      <GroupMeta group={props.group} />
    </article>
  );
}

function GroupTitle(props: { group: GroupSummary; kind: GroupKind }): ReactElement {
  return (
    <Space size={6} wrap>
      <Typography.Text strong>{props.group.displayName || props.group.chatId}</Typography.Text>
      <Tag color={kindColor(props.kind)}>{kindLabel(props.kind)}</Tag>
      <Tag>{props.group.enrollmentStatus}</Tag>
    </Space>
  );
}

function GroupMeta(props: { group: GroupSummary }): ReactElement {
  const scopeNames = (props.group.scopes ?? []).map((scope) => scope.name || scope.id);
  return (
    <Space direction="vertical" size={2} className="group-card-meta">
      <Typography.Text type="secondary" copyable>{props.group.chatId}</Typography.Text>
      <Space wrap>
        <Tag>{props.group.managementMode}</Tag>
        {props.group.latestCapability?.botIsAdmin ? <Tag color="green">bot admin</Tag> : props.group.latestCapability ? <Tag color="orange">bot not admin</Tag> : <Tag>capability unknown</Tag>}
        {scopeNames.slice(0, 3).map((scope) => <Tag key={scope}>{scope}</Tag>)}
      </Space>
    </Space>
  );
}

function GroupDetailWorkspace(props: {
  selected: { group: GroupSummary; kind: GroupKind } | null;
  envFile?: string | undefined;
  runtimeBindingId?: string | undefined;
  scopes: ScopeOption[];
  modal: ReturnType<typeof App.useApp>['modal'];
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [live, setLive] = useState<LiveDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const group = props.selected?.group;

  const loadLive = async () => {
    if (!group) return;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (props.envFile) params.set('envFile', props.envFile);
      setLive(await api<LiveDetail>(`/api/v1/groups/${encodeURIComponent(group.chatId)}/live?${params.toString()}`));
    } catch (error) {
      setLive({ status: group, participants: [], liveError: errorMessage(error) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLive(null);
    if (group) void loadLive();
  }, [group?.chatId, props.envFile]);

  const run = async (work: () => Promise<unknown>, success: string) => {
    try {
      await work();
      message.success(success);
      props.onChanged();
      await loadLive();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <EntityWorkspace
      title={group?.displayName ?? 'Group'}
      description={group?.chatId}
      emptyDescription="Select a group or community to manage WhatsApp settings, members, scopes, and lifecycle."
    >
      {group ? (
        <Tabs
          items={[
            {
              key: 'overview',
              label: 'Overview',
              children: <OverviewTab group={group} kind={props.selected?.kind ?? 'standalone'} live={live} loading={loading} onRefresh={loadLive} />
            },
            {
              key: 'management',
              label: 'Management',
              children: <ManagementTab group={group} envFile={props.envFile} runtimeBindingId={props.runtimeBindingId} run={run} />
            },
            {
              key: 'members',
              label: 'Members',
              children: <MembersTab group={group} envFile={props.envFile} live={live} loading={loading} run={run} />
            },
            {
              key: 'settings',
              label: 'WhatsApp Settings',
              children: <SettingsTab group={group} envFile={props.envFile} live={live} run={run} />
            },
            {
              key: 'community',
              label: 'Community Links',
              children: <CommunityLinksTab group={group} envFile={props.envFile} run={run} />
            },
            {
              key: 'scopes',
              label: 'Scopes',
              children: <ScopesTab group={group} scopes={props.scopes} envFile={props.envFile} runtimeBindingId={props.runtimeBindingId} run={run} />
            },
            {
              key: 'danger',
              label: 'Danger Zone',
              children: <DangerTab group={group} kind={props.selected?.kind ?? 'standalone'} envFile={props.envFile} modal={props.modal} run={run} />
            }
          ]}
        />
      ) : null}
    </EntityWorkspace>
  );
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
      {props.live?.liveError ? (
        <Alert type="warning" showIcon message="Live WhatsApp details are unavailable" description={props.live.liveError} />
      ) : null}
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
  envFile?: string | undefined;
  runtimeBindingId?: string | undefined;
  run: (work: () => Promise<unknown>, success: string) => Promise<void>;
}): ReactElement {
  const target = groupManagementBody(props.envFile, props.runtimeBindingId);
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
      <Descriptions bordered column={1} size="small">
        <Descriptions.Item label="Enrollment">{props.group.enrollmentStatus}</Descriptions.Item>
        <Descriptions.Item label="Management mode">
          <Select
            value={props.group.managementMode}
            style={{ minWidth: 180 }}
            options={['OBSERVE', 'ASSIST', 'MANAGE'].map((mode) => ({ value: mode, label: mode }))}
            onChange={(mode) => void props.run(
              () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/management-mode`, {
                method: 'PATCH',
                bodyJson: { ...target, mode }
              }),
              'Management mode updated.'
            )}
          />
        </Descriptions.Item>
      </Descriptions>
      <Space wrap>
        {props.group.enrollmentStatus === 'ENROLLED' ? (
          <Popconfirm
            title="Remove from bot management?"
            description="This detaches scope links and returns the group to discovered state without leaving WhatsApp."
            okText="Remove"
            okButtonProps={{ danger: true }}
            onConfirm={() => void patchEnrollment('unenroll', 'Group removed from bot management.')}
          >
            <Button danger>Remove from management</Button>
          </Popconfirm>
        ) : (
          <Button type="primary" onClick={() => void patchEnrollment('enroll', 'Group enrolled in bot management.')}>Enroll in management</Button>
        )}
        {props.group.enrollmentStatus === 'IGNORED' ? (
          <Button onClick={() => void patchEnrollment('unignore', 'Group restored from ignored state.')}>Unignore</Button>
        ) : (
          <Button onClick={() => void patchEnrollment('ignore', 'Group ignored.')}>Ignore</Button>
        )}
        {props.group.enrollmentStatus === 'LEFT' ? (
          <Button onClick={() => void patchEnrollment('restore', 'Group restored to discovered state.')}>Restore</Button>
        ) : null}
        <Popconfirm
          title="Mark group left?"
          description="This only changes platform state. It does not make the bot leave WhatsApp."
          okText="Mark left"
          okButtonProps={{ danger: true }}
          onConfirm={() => void patchEnrollment('markLeft', 'Group marked left.')}
        >
          <Button danger>Mark left</Button>
        </Popconfirm>
      </Space>
    </Space>
  );
}

function MembersTab(props: {
  group: GroupSummary;
  envFile?: string | undefined;
  live: LiveDetail | null;
  loading: boolean;
  run: (work: () => Promise<unknown>, success: string) => Promise<void>;
}): ReactElement {
  const [form] = Form.useForm<{ participantWids: string[] }>();
  const participants = props.live?.participants ?? [];
  const contactOptions = (props.live?.contacts ?? []).map((contact) => ({
    value: contact.wid,
    label: contact.displayName ? `${contact.displayName} / ${contact.wid}` : contact.wid
  }));
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Form
        layout="vertical"
        form={form}
        onFinish={(values) => void props.run(async () => {
          await api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/participants`, {
            method: 'POST',
            bodyJson: { envFile: props.envFile, participantWids: values.participantWids }
          });
          form.resetFields();
        }, 'Participants added.')}
      >
        <Form.Item name="participantWids" label="Add members" rules={[{ required: true, message: 'Choose or enter at least one member.' }]}>
          <Select mode="tags" options={contactOptions} tokenSeparators={[',', ' ']} placeholder="Known contact, phone, or WID" />
        </Form.Item>
        <Button type="primary" htmlType="submit" icon={<UserPlus size={15} />}>Add members</Button>
      </Form>
      {participants.length ? (
        <div className="member-list">
          {participants.map((participant) => (
            <article className="member-row" key={participant.wid}>
              <div>
                <Typography.Text strong>{participant.displayName || participant.wid}</Typography.Text>
                <Typography.Text type="secondary">{participant.wid}</Typography.Text>
              </div>
              <Space wrap>
                {participant.isSuperAdmin ? <Tag color="gold">super admin</Tag> : participant.isAdmin ? <Tag color="green">admin</Tag> : <Tag>member</Tag>}
                <Button size="small" onClick={() => void props.run(() => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/participants/${encodeURIComponent(participant.wid)}/${participant.isAdmin ? 'demote' : 'promote'}`, { method: 'POST', bodyJson: { envFile: props.envFile } }), participant.isAdmin ? 'Member demoted.' : 'Member promoted.')}>{participant.isAdmin ? 'Demote' : 'Promote'}</Button>
                <Button size="small" danger icon={<UserMinus size={15} />} onClick={() => void props.run(() => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/participants/${encodeURIComponent(participant.wid)}?${envQuery(props.envFile)}`, { method: 'DELETE' }), 'Member removed.')}>Remove</Button>
              </Space>
            </article>
          ))}
        </div>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.loading ? 'Loading members' : 'No live member data'} />}
    </Space>
  );
}

function SettingsTab(props: {
  group: GroupSummary;
  envFile?: string | undefined;
  live: LiveDetail | null;
  run: (work: () => Promise<unknown>, success: string) => Promise<void>;
}): ReactElement {
  const [form] = Form.useForm();
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Alert type="info" showIcon message="Only settings exposed by the active WhatsApp runtime can be changed here." />
      <Form
        form={form}
        layout="vertical"
        initialValues={{ subject: props.group.displayName, description: '', messagesAdminsOnly: false, infoAdminsOnly: false }}
        onFinish={(values) => void props.run(() => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/settings`, {
          method: 'PATCH',
          bodyJson: { envFile: props.envFile, ...values }
        }), 'WhatsApp settings updated.')}
      >
        <Form.Item name="subject" label="Subject" rules={[{ required: true, message: 'Subject is required.' }]}><Input /></Form.Item>
        <Form.Item name="description" label="Description"><Input.TextArea autoSize={{ minRows: 3, maxRows: 8 }} /></Form.Item>
        <Form.Item name="messagesAdminsOnly" label="Only admins can send messages" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name="infoAdminsOnly" label="Only admins can edit group info" valuePropName="checked"><Switch /></Form.Item>
        <Space wrap>
          <Button type="primary" htmlType="submit" icon={<Settings size={15} />}>Save settings</Button>
          <Button danger icon={<ShieldAlert size={15} />} onClick={() => void props.run(() => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/revoke-invite`, { method: 'POST', bodyJson: { envFile: props.envFile } }), 'Invite link revoked.')}>Revoke invite</Button>
        </Space>
      </Form>
      <Card title="Current Live Settings">
        <ResourceView value={props.live?.metadata ?? {}} />
      </Card>
    </Space>
  );
}

function CommunityLinksTab(props: {
  group: GroupSummary;
  envFile?: string | undefined;
  run: (work: () => Promise<unknown>, success: string) => Promise<void>;
}): ReactElement {
  const parent = props.group.communityMetadata?.linkedParentChatId;
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Descriptions bordered column={1} size="small">
        <Descriptions.Item label="Parent community">{parent ?? 'None'}</Descriptions.Item>
        <Descriptions.Item label="Is community">{String(Boolean(props.group.communityMetadata?.isCommunity))}</Descriptions.Item>
        <Descriptions.Item label="Announcement group">{String(Boolean(props.group.communityMetadata?.isCommunityAnnounce))}</Descriptions.Item>
      </Descriptions>
      {parent ? (
        <Button danger icon={<GitBranch size={15} />} onClick={() => void props.run(() => api(`/api/v1/communities/${encodeURIComponent(parent)}/groups/${encodeURIComponent(props.group.chatId)}?${envQuery(props.envFile)}`, { method: 'DELETE' }), 'Group detached from community.')}>Detach from community</Button>
      ) : <Alert type="info" showIcon message="This group is not linked to a parent community." />}
    </Space>
  );
}

function ScopesTab(props: {
  group: GroupSummary;
  scopes: ScopeOption[];
  envFile?: string | undefined;
  runtimeBindingId?: string | undefined;
  run: (work: () => Promise<unknown>, success: string) => Promise<void>;
}): ReactElement {
  const [form] = Form.useForm<{ scopeId: string }>();
  const attached = props.group.scopes ?? [];
  const attachedIds = new Set(attached.map((scope) => scope.id));
  const available = props.scopes.filter((scope) => !attachedIds.has(scope.value));
  const target = groupManagementBody(props.envFile, props.runtimeBindingId);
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
        <Form.Item name="scopeId" label="Attach scope" rules={[{ required: true, message: 'Choose a scope.' }]}>
          <Select
            showSearch
            options={available}
            optionFilterProp="label"
            placeholder={available.length ? 'Choose a scope' : 'No unattached scopes'}
          />
        </Form.Item>
        <Button type="primary" htmlType="submit" disabled={!available.length}>Attach scope</Button>
      </Form>
      {attached.length ? (
        <div className="scope-chip-list">
          {attached.map((scope) => (
            <Space key={scope.id} wrap>
              <Tag>{scope.name} / {scope.kind}</Tag>
              <Popconfirm
                title="Detach scope?"
                description="The group remains known, but this scope will no longer target it."
                okText="Detach"
                okButtonProps={{ danger: true }}
                onConfirm={() => void props.run(
                  () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/scopes/${encodeURIComponent(scope.id)}?${managementQuery(props.envFile, props.runtimeBindingId)}`, { method: 'DELETE' }),
                  'Scope detached.'
                )}
              >
                <Button size="small" danger>Detach</Button>
              </Popconfirm>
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
  envFile?: string | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<void>;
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
  const isCommunity = props.kind === 'community';
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Alert type="warning" showIcon message="These actions mutate WhatsApp state through the selected WhatsApp session." />
      <Button danger icon={<Trash2 size={15} />} onClick={() => confirm(
        'Leave group',
        'The WhatsApp session will leave this group and the platform will mark it LEFT.',
        () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/leave`, { method: 'POST', bodyJson: { envFile: props.envFile } }),
        'Group left.'
      )}>Leave group</Button>
      <Button danger icon={<Trash2 size={15} />} onClick={() => confirm(
        'Delete group',
        'This removes removable members, detaches from a parent community if linked, then leaves the group.',
        () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/delete-for-everyone`, { method: 'POST', bodyJson: { envFile: props.envFile } }),
        'Group deletion started.'
      )}>Delete group</Button>
      {isCommunity ? (
        <>
          <Button danger icon={<Trash2 size={15} />} onClick={() => confirm(
            'Delete community',
            'This removes removable members from the community parent and leaves it. Child groups are preserved.',
            () => api(`/api/v1/communities/${encodeURIComponent(props.group.chatId)}/delete`, { method: 'POST', bodyJson: { envFile: props.envFile, deleteChildren: false } }),
            'Community deletion started.'
          )}>Delete community only</Button>
          <Button danger icon={<Trash2 size={15} />} onClick={() => confirm(
            'Delete community and children',
            'This deletes child groups first, then removes removable community members and leaves the community.',
            () => api(`/api/v1/communities/${encodeURIComponent(props.group.chatId)}/delete`, { method: 'POST', bodyJson: { envFile: props.envFile, deleteChildren: true } }),
            'Community recursive deletion started.'
          )}>Delete community + all children</Button>
        </>
      ) : null}
    </Space>
  );
}

function CreateGroupDrawer(props: {
  open: boolean;
  parentCommunityChatId?: string | undefined;
  communities: GroupSummary[];
  scopes: Array<{ value: string; label: string }>;
  envFile?: string | undefined;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (props.open) {
      form.setFieldsValue({ parentCommunityChatId: props.parentCommunityChatId });
    }
  }, [props.open, props.parentCommunityChatId]);
  return (
    <Drawer title={props.parentCommunityChatId ? 'Create Child Group' : 'Create Group'} open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        onFinish={async (values) => {
          setSaving(true);
          try {
            await api('/api/v1/groups', { method: 'POST', bodyJson: { envFile: props.envFile, ...values } });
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
        <Form.Item name="participantWids" label="Initial members"><Select mode="tags" tokenSeparators={[',', ' ']} placeholder="Known contact, phone, or WID" /></Form.Item>
        <Form.Item name="parentCommunityChatId" label="Parent community">
          <Select allowClear options={props.communities.map((community) => ({ value: community.chatId, label: community.displayName || community.chatId }))} />
        </Form.Item>
        <Form.Item name="scopeId" label="Attach to scope"><Select allowClear options={props.scopes} /></Form.Item>
        <Form.Item name="autoSendInviteV4" label="Send private invite when direct add is blocked" valuePropName="checked" initialValue><Switch /></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving}>Create group</Button>
      </Form>
    </Drawer>
  );
}

function CreateCommunityDrawer(props: {
  open: boolean;
  envFile?: string | undefined;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  return (
    <Drawer title="Create Community" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Alert type="warning" showIcon message="Community creation uses private WhatsApp Web internals and may be rejected by the active runtime." />
      <Form
        form={form}
        layout="vertical"
        className="drawer-form"
        onFinish={async (values) => {
          setSaving(true);
          try {
            await api('/api/v1/communities', { method: 'POST', bodyJson: { envFile: props.envFile, ...values } });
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

function groupSelectionForChatId(tree: GroupTreeState, chatId: string): { group: GroupSummary; kind: GroupKind } | null {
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

function groupManagementBody(envFile: string | undefined, runtimeBindingId: string | undefined): Record<string, string> {
  return Object.fromEntries([
    envFile ? ['envFile', envFile] : undefined,
    runtimeBindingId ? ['runtimeBindingId', runtimeBindingId] : undefined
  ].filter((entry): entry is [string, string] => Boolean(entry)));
}

function managementQuery(envFile: string | undefined, runtimeBindingId: string | undefined): string {
  const params = new URLSearchParams();
  if (envFile) params.set('envFile', envFile);
  if (runtimeBindingId) params.set('runtimeBindingId', runtimeBindingId);
  return params.toString();
}

function envQuery(envFile: string | undefined): string {
  const params = new URLSearchParams();
  if (envFile) params.set('envFile', envFile);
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
