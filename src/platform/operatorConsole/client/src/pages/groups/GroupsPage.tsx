import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, App, Badge, Button, Card, Descriptions, Drawer, Empty, Form, Input, Select, Space, Switch, Tabs, Tag, Tooltip, Typography } from 'antd';
import { GitBranch, Plus, RefreshCw, Settings, ShieldAlert, Trash2, UserMinus, UserPlus } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import type { JsonRecord } from '../../components/value';

type GroupKind = 'community' | 'announcement' | 'child' | 'standalone' | 'orphan';

interface GroupBindingOption {
  botBindingId: string;
  botAccountId: string;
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

interface LiveDetail {
  status?: GroupSummary | null | undefined;
  metadata?: JsonRecord | undefined;
  participants?: Array<{ wid: string; displayName?: string; isAdmin: boolean; isSuperAdmin: boolean }> | undefined;
  capabilities?: JsonRecord | undefined;
  contacts?: Array<{ wid: string; displayName?: string }> | undefined;
}

export function GroupsPage(props: RoutedPageProps): ReactElement {
  const { message, modal } = App.useApp();
  const [selectedBindingId, setSelectedBindingId] = useState<string | undefined>();
  const [selected, setSelected] = useState<{ group: GroupSummary; kind: GroupKind } | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState<{ open: boolean; parentCommunityChatId?: string | undefined }>({ open: false });
  const [createCommunityOpen, setCreateCommunityOpen] = useState(false);
  const query = new URLSearchParams();
  if (selectedBindingId) query.set('botBindingId', selectedBindingId);
  const queryString = query.toString();
  const tree = usePageData<GroupTreeState>(`/api/v1/groups/tree${queryString ? `?${queryString}` : ''}`, props.refreshKey, props.onAuthLost);
  const selectedBinding = tree.data?.bindings.find((binding) => binding.botBindingId === selectedBindingId)
    ?? tree.data?.selectedBinding;
  const envFile = selectedBinding?.envFile;

  useEffect(() => {
    if (!selectedBindingId && tree.data?.selectedBinding?.botBindingId) {
      setSelectedBindingId(tree.data.selectedBinding.botBindingId);
    }
  }, [selectedBindingId, tree.data?.selectedBinding?.botBindingId]);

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
      <Space direction="vertical" size="large" className="full-width groups-communities-page">
        <Card>
          <Space wrap className="operator-toolbar">
            <Select
              value={selectedBinding?.botBindingId}
              loading={tree.loading}
              style={{ minWidth: 300 }}
              options={(tree.data?.bindings ?? []).map((binding) => ({
                value: binding.botBindingId,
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
          {(data) => (
            <>
              {data.communities.length ? (
                <section>
                  <Typography.Title level={4}>Communities</Typography.Title>
                  <Space direction="vertical" size="middle" className="full-width">
                    {data.communities.map((community) => (
                      <CommunityCard
                        key={community.community.chatId}
                        node={community}
                        onInspect={setSelected}
                        onCreateChild={(parentCommunityChatId) => setCreateGroupOpen({ open: true, parentCommunityChatId })}
                      />
                    ))}
                  </Space>
                </section>
              ) : null}

              <GroupSection
                title="Standalone Groups"
                empty="No standalone groups"
                groups={data.standaloneGroups}
                kind="standalone"
                onInspect={setSelected}
              />
              <GroupSection
                title="Orphaned Community Children"
                empty="No orphaned child groups"
                groups={data.orphanChildGroups}
                kind="orphan"
                onInspect={setSelected}
              />
            </>
          )}
        </AsyncBoundary>
      </Space>

      <CreateGroupDrawer
        open={createGroupOpen.open}
        parentCommunityChatId={createGroupOpen.parentCommunityChatId}
        communities={tree.data?.communities.map((node) => node.community) ?? []}
        scopes={scopeOptions(tree.data?.groups ?? [])}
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
      <GroupDetailDrawer
        selected={selected}
        envFile={envFile}
        modal={modal}
        onClose={() => setSelected(null)}
        onChanged={tree.reload}
      />
    </>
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

function GroupDetailDrawer(props: {
  selected: { group: GroupSummary; kind: GroupKind } | null;
  envFile?: string | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  onClose: () => void;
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
      message.error(errorMessage(error));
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
    <Drawer
      title={group?.displayName ?? 'Group'}
      open={Boolean(group)}
      onClose={props.onClose}
      width={820}
      destroyOnClose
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
              children: <ScopesTab group={group} />
            },
            {
              key: 'danger',
              label: 'Danger Zone',
              children: <DangerTab group={group} kind={props.selected?.kind ?? 'standalone'} envFile={props.envFile} modal={props.modal} run={run} />
            }
          ]}
        />
      ) : null}
    </Drawer>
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

function ScopesTab(props: { group: GroupSummary }): ReactElement {
  return (props.group.scopes?.length ?? 0) > 0 ? (
    <div className="scope-chip-list">
      {props.group.scopes?.map((scope) => (
        <Tag key={scope.id}>{scope.name} / {scope.kind}</Tag>
      ))}
    </div>
  ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No scopes attached" />;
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
      <Alert type="warning" showIcon message="These actions mutate WhatsApp state through the selected bot account." />
      <Button danger icon={<Trash2 size={15} />} onClick={() => confirm(
        'Leave group',
        'The bot account will leave this group and the platform will mark it LEFT.',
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

function scopeOptions(groups: GroupSummary[]): Array<{ value: string; label: string }> {
  const scopes = new Map<string, { value: string; label: string }>();
  for (const group of groups) {
    for (const scope of group.scopes ?? []) {
      scopes.set(scope.id, { value: scope.id, label: `${scope.name || scope.id} / ${scope.kind}` });
    }
  }
  return [...scopes.values()].sort((left, right) => left.label.localeCompare(right.label));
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
