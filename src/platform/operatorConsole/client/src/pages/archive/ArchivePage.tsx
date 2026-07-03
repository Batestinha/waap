import type { ReactElement, ReactNode } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Card, Checkbox, DatePicker, Descriptions, Drawer, Form, Input, InputNumber, Select, Space, Statistic, Switch, Tag, Tabs, Tooltip, Typography } from 'antd';
import { Download, Eye, FileJson, FileText, History, RefreshCw, Search, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { ResourceView } from '../../components/ResourceView';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, formatCell, stringValue } from '../../components/value';
import type { ChatArchiveState } from '../../types';
import { api, errorMessage, withQueryParams } from '../../api/client';

const DEFAULT_ARCHIVE_FILTERS: ArchiveFilters = { query: '', chatId: '', authorWid: '', since: '', until: '', limit: '50' };

export function ArchivePage(props: RoutedPageProps): ReactElement {
  const [draftFilters, setDraftFilters] = useState<ArchiveFilters>(DEFAULT_ARCHIVE_FILTERS);
  const [appliedFilters, setAppliedFilters] = useState<ArchiveFilters>(DEFAULT_ARCHIVE_FILTERS);
  const [selectedHistoryChatIds, setSelectedHistoryChatIds] = useState<string[]>([]);
  const [historyReplayOptions, setHistoryReplayOptions] = useState<HistoryReplayOptions>({ limit: 500, since: '', until: '' });
  const [historyReplayRunning, setHistoryReplayRunning] = useState(false);
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const query = useMemo(() => {
    const entries = Object.entries({ ...appliedFilters, runtimeBindingId })
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '');
    return new URLSearchParams(entries);
  }, [appliedFilters, runtimeBindingId]);
  const archive = useOptionalPageData<ChatArchiveState>(runtimeBindingId ? `/api/v1/chat/archive?${query.toString()}` : null, props.refreshKey, props.onAuthLost);
  const managedGroups = useOptionalPageData<GroupTreeState>(
    runtimeBindingId ? withQueryParams('/api/v1/groups/tree', { runtimeBindingId, filter: 'ENROLLED' }) : null,
    props.refreshKey,
    props.onAuthLost
  );
  const historyGroups = useMemo(() => managedArchiveGroups(managedGroups.data), [managedGroups.data]);
  const archiveActions = useOperatorActionRunner(() => {
    archive.reload();
  }, runtimeBindingId);
  const [selectedMessage, setSelectedMessage] = useState<unknown | null>(null);
  const applyFilters = (nextFilters: ArchiveFilters = draftFilters): void => {
    if (sameArchiveFilters(appliedFilters, nextFilters)) {
      archive.reload();
    }
    setAppliedFilters(nextFilters);
  };
  const clearFilters = (): void => {
    setDraftFilters(DEFAULT_ARCHIVE_FILTERS);
    if (sameArchiveFilters(appliedFilters, DEFAULT_ARCHIVE_FILTERS)) {
      archive.reload();
    }
    setAppliedFilters(DEFAULT_ARCHIVE_FILTERS);
  };

  useEffect(() => {
    setSelectedHistoryChatIds([]);
  }, [runtimeBindingId]);

  useEffect(() => {
    const available = new Set(historyGroups.map((group) => group.chatId));
    setSelectedHistoryChatIds((current) => current.filter((chatId) => available.has(chatId)));
  }, [historyGroups]);

  const replaySelectedHistory = async (): Promise<void> => {
    if (!selectedHistoryChatIds.length) {
      return;
    }
    setHistoryReplayRunning(true);
    try {
      await archiveActions.runAction<ArchiveReplayResult>({
        actionId: 'chatArchive.replayNow',
        body: replayRequestBody(selectedHistoryChatIds, historyReplayOptions),
        confirm: true,
        confirmTitle: 'Fetch pre-enrollment history',
        confirmContent: `Fetch eligible existing WhatsApp messages for ${selectedHistoryChatIds.length} selected managed group${selectedHistoryChatIds.length === 1 ? '' : 's'}?`,
        successMessage: 'History fetch completed.'
      });
    } finally {
      setHistoryReplayRunning(false);
    }
  };

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Select a bot in the header to browse chat archive data and retention policy." />;
  }

  return (
    <AsyncBoundary state={archive}>
      {(data) => {
        const chats = asArray(data.chats).map(asRecord);
        const results = asArray(data.results);
        return (
          <>
            <Tabs
              items={[
                {
                  key: 'conversations',
                  label: 'Conversations',
                  children: (
                    <Space direction="vertical" size="large" className="full-width">
                      <ArchiveSummary data={data} />
                      <ArchiveHistoryBackfillCard
                        groups={historyGroups}
                        loading={managedGroups.loading}
                        error={managedGroups.error}
                        selectedChatIds={selectedHistoryChatIds}
                        options={historyReplayOptions}
                        replayResult={archiveActions.result}
                        running={historyReplayRunning}
                        onSelectionChange={setSelectedHistoryChatIds}
                        onOptionsChange={setHistoryReplayOptions}
                        onReloadGroups={managedGroups.reload}
                        onReplay={() => void replaySelectedHistory()}
                      />
                      <ArchiveSearchCard chats={chats} filters={draftFilters} setFilters={setDraftFilters} onSearch={() => applyFilters()} onClear={clearFilters} />
                      <Card title="Archived Chats">
                      <ArchiveChatGroups
                        chats={chats}
                        filters={appliedFilters}
                        runtimeBindingId={runtimeBindingId}
                        onDeleted={archive.reload}
                        onSelectChat={(chatId) => {
                          const nextFilters = { ...draftFilters, chatId };
                          setDraftFilters(nextFilters);
                          applyFilters(nextFilters);
                        }}
                      />
                      </Card>
                      <Card title="Transcript Results">
                        <ResourceList rows={results} onInspect={setSelectedMessage} />
                      </Card>
                      <Card title="Community Grouping">
                        <ResourceList rows={communityRows(chats)} preferredColumns={['communityName', 'scopeId', 'chatCount', 'archivedMessageCount']} />
                      </Card>
                    </Space>
                  )
                },
                {
                  key: 'policy',
                  label: 'Retention & Capture Policy',
                  children: <ArchivePolicy policy={data.policy} runtimeBindingId={runtimeBindingId} onChanged={archive.reload} />
                }
              ]}
            />
            <Drawer title="Message Detail" open={selectedMessage !== null} onClose={() => setSelectedMessage(null)} width={720}>
              <Space direction="vertical" size="large" className="full-width">
                <MessageMediaLinks message={selectedMessage} runtimeBindingId={runtimeBindingId} />
                <ResourceView value={selectedMessage} />
              </Space>
            </Drawer>
          </>
        );
      }}
    </AsyncBoundary>
  );
}

function ArchiveSummary(props: { data: ChatArchiveState }): ReactElement {
  const chats = asArray(props.data.chats).map(asRecord);
  const database = asRecord(props.data.database);
  const totalMessages = chats.reduce((sum, chat) => sum + Number(chat.archivedMessageCount ?? chat.messageCount ?? 0), 0);
  const retired = chats.filter((chat) => chat.retired === true).length;
  return (
    <div className="page-grid three-column">
      <Card>
        <Statistic title="Archived Chats" value={chats.length} />
        <Typography.Text type="secondary">{retired} retired</Typography.Text>
      </Card>
      <Card><Statistic title="Archived Messages" value={totalMessages} /></Card>
      <Card>
        <Descriptions size="small" column={1}>
          <Descriptions.Item label="Database"><StatusTag value={database.ok === false ? 'attention' : 'ok'} /></Descriptions.Item>
          <Descriptions.Item label="Message">{stringValue(database.message ?? database.error, 'healthy')}</Descriptions.Item>
        </Descriptions>
      </Card>
    </div>
  );
}

function ArchiveHistoryBackfillCard(props: {
  groups: ManagedArchiveGroup[];
  loading: boolean;
  error: string;
  selectedChatIds: string[];
  options: HistoryReplayOptions;
  replayResult: unknown;
  running: boolean;
  onSelectionChange: (chatIds: string[]) => void;
  onOptionsChange: (options: HistoryReplayOptions) => void;
  onReloadGroups: () => void;
  onReplay: () => void;
}): ReactElement {
  const allChatIds = props.groups.map((group) => group.chatId);
  const selected = new Set(props.selectedChatIds);
  const allSelected = allChatIds.length > 0 && allChatIds.every((chatId) => selected.has(chatId));
  const sectionRows = historyGroupSections(props.groups);
  const updateOptions = (patch: Partial<HistoryReplayOptions>) => props.onOptionsChange({ ...props.options, ...patch });

  return (
    <Card
      title="Managed Group History Backfill"
      extra={<Button size="small" icon={<RefreshCw size={15} />} loading={props.loading} onClick={props.onReloadGroups}>Refresh groups</Button>}
    >
      <Space direction="vertical" size="middle" className="full-width">
        {props.error ? <Alert type="error" showIcon message={props.error} /> : null}
        <Space wrap className="operator-toolbar">
          <Checkbox
            checked={allSelected}
            indeterminate={props.selectedChatIds.length > 0 && !allSelected}
            disabled={!allChatIds.length}
            onChange={(event) => props.onSelectionChange(event.target.checked ? allChatIds : [])}
          >
            Select all
          </Checkbox>
          <InputNumber
            min={1}
            max={5000}
            value={props.options.limit}
            onChange={(value) => updateOptions({ limit: typeof value === 'number' ? value : 500 })}
            addonAfter="messages"
          />
          <DatePicker.RangePicker
            showTime
            onChange={(dates) => updateOptions({
              since: dates?.[0]?.toDate().toISOString() ?? '',
              until: dates?.[1]?.toDate().toISOString() ?? ''
            })}
          />
          <Button
            type="primary"
            icon={<History size={15} />}
            loading={props.running}
            disabled={!props.selectedChatIds.length}
            onClick={props.onReplay}
          >
            Fetch pre-enrollment history
          </Button>
        </Space>

        {props.loading && !props.groups.length ? (
          <Typography.Text type="secondary">Loading managed groups...</Typography.Text>
        ) : null}
        {!props.loading && !props.groups.length ? (
          <Typography.Text type="secondary">No enrolled managed groups found.</Typography.Text>
        ) : null}
        {sectionRows.length ? (
          <div className="archive-history-group-list">
            {sectionRows.map((section) => (
              <ArchiveHistoryGroupSection
                key={section.title}
                title={section.title}
                groups={section.groups}
                selected={selected}
                onSelectionChange={props.onSelectionChange}
              />
            ))}
          </div>
        ) : null}
        <ArchiveReplaySummary result={props.replayResult} />
      </Space>
    </Card>
  );
}

function ArchiveHistoryGroupSection(props: {
  title: string;
  groups: ManagedArchiveGroup[];
  selected: Set<string>;
  onSelectionChange: (chatIds: string[]) => void;
}): ReactElement {
  const sectionChatIds = props.groups.map((group) => group.chatId);
  const selectedCount = sectionChatIds.filter((chatId) => props.selected.has(chatId)).length;
  const toggleSection = (checked: boolean) => {
    const next = new Set(props.selected);
    for (const chatId of sectionChatIds) {
      if (checked) {
        next.add(chatId);
      } else {
        next.delete(chatId);
      }
    }
    props.onSelectionChange([...next]);
  };

  return (
    <section className="archive-history-group-section">
      <div className="archive-history-group-section-heading">
        <Checkbox
          checked={selectedCount === sectionChatIds.length}
          indeterminate={selectedCount > 0 && selectedCount < sectionChatIds.length}
          onChange={(event) => toggleSection(event.target.checked)}
        >
          {props.title}
        </Checkbox>
        <Tag>{selectedCount}/{sectionChatIds.length}</Tag>
      </div>
      <div className="archive-history-group-grid">
        {props.groups.map((group) => (
          <ArchiveHistoryGroupRow
            key={group.chatId}
            group={group}
            checked={props.selected.has(group.chatId)}
            onChange={(checked) => {
              const next = new Set(props.selected);
              if (checked) {
                next.add(group.chatId);
              } else {
                next.delete(group.chatId);
              }
              props.onSelectionChange([...next]);
            }}
          />
        ))}
      </div>
    </section>
  );
}

function ArchiveHistoryGroupRow(props: {
  group: ManagedArchiveGroup;
  checked: boolean;
  onChange: (checked: boolean) => void;
}): ReactElement {
  return (
    <div className="archive-history-group-row">
      <Checkbox checked={props.checked} onChange={(event) => props.onChange(event.target.checked)} />
      <div className="archive-history-group-row-main">
        <Typography.Text strong>{props.group.displayName}</Typography.Text>
        <Typography.Text type="secondary">{props.group.chatId}</Typography.Text>
        <Space size={[6, 6]} wrap>
          <Tag>{props.group.kind}</Tag>
          {props.group.scopes.map((scope) => <Tag key={scope}>{scope}</Tag>)}
        </Space>
      </div>
    </div>
  );
}

function ArchiveReplaySummary(props: { result: unknown }): ReactElement | null {
  const result = asArchiveReplayResult(props.result);
  if (!result) {
    return null;
  }
  return (
    <div className="archive-replay-summary">
      <Statistic title="Groups" value={result.chatCount} />
      <Statistic title="Fetched" value={result.totals.fetched} />
      <Statistic title="Archived" value={result.totals.archived} />
      <Statistic title="Skipped" value={result.totals.skipped} />
    </div>
  );
}

function ArchiveSearchCard(props: {
  chats: Array<Record<string, unknown>>;
  filters: ArchiveFilters;
  setFilters: (updater: (current: ArchiveFilters) => ArchiveFilters) => void;
  onSearch: () => void;
  onClear: () => void;
}): ReactElement {
  return (
    <Card title="Search">
      <Space wrap>
        <Input.Search placeholder="Search messages" value={props.filters.query} onChange={(event) => props.setFilters((current) => ({ ...current, query: event.target.value }))} onSearch={props.onSearch} />
        <Select
          allowClear
          showSearch
          placeholder="Chat"
          style={{ minWidth: 260 }}
          value={props.filters.chatId || undefined}
          options={props.chats.map((chat) => ({ value: stringValue(chat.chatId), label: stringValue(chat.name ?? chat.chatId) }))}
          onChange={(value) => props.setFilters((current) => ({ ...current, chatId: value ?? '' }))}
        />
        <Input placeholder="Author WID" value={props.filters.authorWid} onChange={(event) => props.setFilters((current) => ({ ...current, authorWid: event.target.value }))} />
        <InputNumber min={1} max={100} value={Number(props.filters.limit || 50)} onChange={(value) => props.setFilters((current) => ({ ...current, limit: value ? String(value) : '' }))} addonAfter="results" />
        <DatePicker.RangePicker onChange={(_dates, strings) => props.setFilters((current) => ({ ...current, since: strings[0] ?? '', until: strings[1] ?? '' }))} />
        <Button type="primary" icon={<Search size={15} />} onClick={props.onSearch}>Search</Button>
        <Button onClick={props.onClear}>Clear</Button>
      </Space>
    </Card>
  );
}

type ArchiveFilters = {
  query: string;
  chatId: string;
  authorWid: string;
  since: string;
  until: string;
  limit: string;
};

function sameArchiveFilters(left: ArchiveFilters, right: ArchiveFilters): boolean {
  return left.query === right.query &&
    left.chatId === right.chatId &&
    left.authorWid === right.authorWid &&
    left.since === right.since &&
    left.until === right.until &&
    left.limit === right.limit;
}

interface HistoryReplayOptions {
  limit: number;
  since: string;
  until: string;
}

interface ArchiveReplayResult {
  chatCount: number;
  totals: {
    fetched: number;
    archived: number;
    skipped: number;
  };
}

interface GroupTreeState {
  groups?: GroupSummary[] | undefined;
  communities?: CommunityNode[] | undefined;
  standaloneGroups?: GroupSummary[] | undefined;
  orphanChildGroups?: GroupSummary[] | undefined;
}

interface CommunityNode {
  community: GroupSummary;
  announcementGroups?: GroupSummary[] | undefined;
  childGroups?: GroupSummary[] | undefined;
}

interface GroupSummary {
  chatId: string;
  displayName?: string | undefined;
  enrollmentStatus?: string | undefined;
  managementMode?: string | undefined;
  scopes?: Array<{ id?: string | undefined; name?: string | undefined; kind?: string | undefined }> | undefined;
}

interface ManagedArchiveGroup {
  chatId: string;
  displayName: string;
  kind: string;
  section: string;
  scopes: string[];
}

function replayRequestBody(chatIds: string[], options: HistoryReplayOptions): Record<string, unknown> {
  return {
    chatIds,
    limit: options.limit,
    ...(options.since ? { since: options.since } : {}),
    ...(options.until ? { until: options.until } : {})
  };
}

function managedArchiveGroups(tree: GroupTreeState | null): ManagedArchiveGroup[] {
  if (!tree) {
    return [];
  }
  const rows = new Map<string, ManagedArchiveGroup>();
  const add = (group: GroupSummary | undefined, kind: string, section: string) => {
    if (!group?.chatId || group.enrollmentStatus !== 'ENROLLED') {
      return;
    }
    rows.set(group.chatId, {
      chatId: group.chatId,
      displayName: group.displayName?.trim() || group.chatId,
      kind,
      section,
      scopes: (group.scopes ?? [])
        .map((scope) => scope.name?.trim() || scope.id?.trim() || '')
        .filter(Boolean)
    });
  };

  for (const node of tree.communities ?? []) {
    const communityName = node.community.displayName?.trim() || node.community.chatId;
    add(node.community, 'Community', communityName);
    for (const group of node.announcementGroups ?? []) {
      add(group, 'Announcement', communityName);
    }
    for (const group of node.childGroups ?? []) {
      add(group, 'Group', communityName);
    }
  }
  for (const group of tree.standaloneGroups ?? []) {
    add(group, 'Group', 'Standalone Groups');
  }
  for (const group of tree.orphanChildGroups ?? []) {
    add(group, 'Group', 'Orphaned Community Children');
  }
  for (const group of tree.groups ?? []) {
    if (!rows.has(group.chatId)) {
      add(group, 'Group', 'Managed Groups');
    }
  }

  return [...rows.values()].sort((left, right) =>
    left.section.localeCompare(right.section) ||
    left.displayName.localeCompare(right.displayName) ||
    left.chatId.localeCompare(right.chatId)
  );
}

function historyGroupSections(groups: ManagedArchiveGroup[]): Array<{ title: string; groups: ManagedArchiveGroup[] }> {
  const sections = new Map<string, ManagedArchiveGroup[]>();
  for (const group of groups) {
    sections.set(group.section, [...(sections.get(group.section) ?? []), group]);
  }
  return [...sections.entries()].map(([title, sectionGroups]) => ({ title, groups: sectionGroups }));
}

function asArchiveReplayResult(value: unknown): ArchiveReplayResult | null {
  const record = asRecord(value);
  const totals = asRecord(record.totals);
  if (!Number.isFinite(Number(record.chatCount)) || !Number.isFinite(Number(totals.fetched))) {
    return null;
  }
  return {
    chatCount: Number(record.chatCount),
    totals: {
      fetched: Number(totals.fetched),
      archived: Number(totals.archived ?? 0),
      skipped: Number(totals.skipped ?? 0)
    }
  };
}

function ArchiveChatGroups(props: { chats: Array<Record<string, unknown>>; filters: ArchiveFilters; runtimeBindingId: string; onDeleted: () => void; onSelectChat: (chatId: string) => void }): ReactElement {
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const chat of props.chats) {
    const community = stringValue(chat.communityDisplayName ?? chat.communityName ?? chat.communityChatId ?? chat.communityId, 'Ungrouped');
    groups.set(community, [...(groups.get(community) ?? []), chat]);
  }
  if (!props.chats.length) {
    return <Typography.Text type="secondary">No archived chats yet.</Typography.Text>;
  }
  return (
    <Space direction="vertical" size="large" className="full-width archive-community-list">
      {Array.from(groups.entries()).map(([community, chats]) => (
        <section className="archive-community" key={community}>
          <Typography.Title level={5}>{community}</Typography.Title>
          <div className="archive-chat-list">
            {chats.map((chat, index) => (
              <ArchiveChatCard
                key={stringValue(chat.chatId, String(index))}
                chat={chat}
                filters={props.filters}
                runtimeBindingId={props.runtimeBindingId}
                onDeleted={props.onDeleted}
                onSelectChat={props.onSelectChat}
              />
            ))}
          </div>
        </section>
      ))}
    </Space>
  );
}

function ArchiveChatCard(props: { chat: Record<string, unknown>; filters: ArchiveFilters; runtimeBindingId: string; onDeleted: () => void; onSelectChat: (chatId: string) => void }): ReactElement {
  const { message, modal } = App.useApp();
  const [deleting, setDeleting] = useState(false);
  const chatId = stringValue(props.chat.chatId);
  const displayName = stringValue(
    props.chat.chatDisplayName ??
    props.chat.groupDisplayName ??
    props.chat.displayName ??
    props.chat.name ??
    props.chat.title,
    chatId || 'Archived chat'
  );
  const fields = archiveChatFields(props.chat);
  const deleteArchive = (): void => {
    modal.confirm({
      title: 'Delete archived chat',
      content: `Delete archived messages and media for ${displayName}? This does not delete the WhatsApp group.`,
      okText: 'Delete archive',
      okType: 'danger',
      async onOk() {
        setDeleting(true);
        try {
          await api(withQueryParams('/api/v1/chat/archive', {
            runtimeBindingId: props.runtimeBindingId,
            chatId
          }), { method: 'DELETE' });
          message.success('Archived chat deleted.');
          props.onDeleted();
        } catch (error) {
          message.error(errorMessage(error));
        } finally {
          setDeleting(false);
        }
      }
    });
  };
  return (
    <article className="archive-chat-card">
      <div className="archive-chat-card-heading">
        <div className="archive-chat-title">
          <Typography.Text type="secondary">Group Display Name</Typography.Text>
          <Typography.Title level={4}>{displayName}</Typography.Title>
          <Typography.Text type="secondary">{chatId}</Typography.Text>
        </div>
        <Space size={4} wrap>
          <Button size="small" type="text" icon={<Search size={15} />} onClick={() => props.onSelectChat(chatId)}>Search</Button>
          <ArchiveExportButtons chatId={chatId} filters={props.filters} runtimeBindingId={props.runtimeBindingId} />
          <Tooltip title="Delete archived chat">
            <Button
              aria-label="Delete archived chat"
              danger
              disabled={!chatId}
              icon={<Trash2 size={15} />}
              loading={deleting}
              size="small"
              type="text"
              onClick={deleteArchive}
            />
          </Tooltip>
        </Space>
      </div>
      <dl className="archive-chat-fields">
        {fields.map((field) => (
          <div className="archive-chat-field" key={field.label}>
            <dt>{field.label}</dt>
            <dd>{field.value}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}

function archiveChatFields(chat: Record<string, unknown>): Array<{ label: string; value: ReactNode }> {
  const entries: Array<[string, unknown]> = [
    ['Chat ID', chat.chatId],
    ['Archived Messages', chat.archivedMessageCount ?? chat.messageCount],
    ['First Message', chat.firstMessageAt],
    ['Last Message', chat.lastMessageAt],
    ['Retired', chat.retired === true ? 'Yes' : 'No'],
    ['Context', chat.context],
    ['Group ID', chat.groupId],
    ['Scope', chat.scopeId],
    ['Community Chat', chat.communityChatId]
  ];
  return entries
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([label, value]) => ({ label, value: formatCell(value) }));
}

function ArchiveExportButtons(props: { chatId: string; filters: ArchiveFilters; runtimeBindingId: string }): ReactElement {
  const exportUrl = (format: string, disposition = 'attachment') => {
    const params = new URLSearchParams({ chatId: props.chatId, format });
    params.set('runtimeBindingId', props.runtimeBindingId);
    params.set('disposition', disposition);
    if (props.filters.since) params.set('since', props.filters.since);
    if (props.filters.until) params.set('until', props.filters.until);
    return `/api/v1/chat/archive-export?${params.toString()}`;
  };
  return (
    <Space size={4}>
      <Button aria-label="View HTML export" size="small" type="text" icon={<Eye size={15} />} onClick={() => window.open(exportUrl('html', 'inline'), '_blank', 'noopener,noreferrer')} />
      <Button aria-label="Download HTML export" size="small" type="text" icon={<Download size={15} />} onClick={() => window.location.assign(exportUrl('html'))} />
      <Button size="small" type="text" icon={<FileText size={15} />} onClick={() => window.location.assign(exportUrl('txt'))}>TXT</Button>
      <Button size="small" type="text" icon={<FileJson size={15} />} onClick={() => window.location.assign(exportUrl('json'))}>JSON</Button>
    </Space>
  );
}

function ArchivePolicy(props: { policy: unknown; runtimeBindingId: string; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const record = asRecord(props.policy);
  return (
    <Card>
      <Form
        layout="vertical"
        initialValues={{
          archiveAllManagedGroups: record.archiveAllManagedGroups !== false,
          communityMemberAccess: record.communityMemberAccess !== false,
          retentionDays: typeof record.retentionDays === 'number' ? record.retentionDays : null,
          scopeIds: asArray(record.scopeIds).map(String)
        }}
        onValuesChange={async (_changed, values) => {
          try {
            const retentionDays = typeof values.retentionDays === 'number' ? Number(values.retentionDays) : undefined;
            await api('/api/v1/chat/archive-policy', {
              method: 'POST',
              bodyJson: {
                archiveAllManagedGroups: values.archiveAllManagedGroups,
                communityMemberAccess: values.communityMemberAccess,
                ...(typeof retentionDays === 'number' ? { retentionDays } : {}),
                scopeIds: Array.isArray(values.scopeIds) ? values.scopeIds : [],
                scopePolicies: asRecord(record.scopePolicies),
                runtimeBindingId: props.runtimeBindingId
              }
            });
            props.onChanged();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item
          name="archiveAllManagedGroups"
          label="Turn on chat archiving for all group scopes"
          valuePropName="checked"
          extra="When enabled, every enrolled managed group is archived even if its scope is turned off below."
        >
          <Switch />
        </Form.Item>
        <Form.Item
          name="communityMemberAccess"
          label="Turn on community member access for all managed community scopes"
          valuePropName="checked"
          extra="When enabled, community members can read child-group archives even if that access is turned off in an individual scope."
        >
          <Switch />
        </Form.Item>
        <Form.Item
          name="retentionDays"
          label="Retention days"
          extra="Leave blank for indefinite message/search retention. Large media keeps the separate bulky-media retention rule."
        >
          <InputNumber min={1} max={3650} addonAfter="days" />
        </Form.Item>
        <Form.Item name="scopeIds" label="Manual scope IDs"><Select mode="tags" tokenSeparators={[',', '\n']} /></Form.Item>
      </Form>
    </Card>
  );
}

function MessageMediaLinks(props: { message: unknown | null; runtimeBindingId: string }): ReactElement | null {
  const record = asRecord(props.message);
  const mediaRows = [
    ...asArray(record.media),
    ...asArray(record.mediaItems),
    ...(record.mediaId ? [{ mediaId: record.mediaId, filename: record.mediaFilename }] : [])
  ].map(asRecord);
  if (!mediaRows.length) return null;
  return (
    <Card title="Media">
      <Space direction="vertical" className="full-width">
        {mediaRows.map((media, index) => {
          const mediaId = stringValue(media.mediaId ?? media.id);
          return (
            <Space key={mediaId || index} wrap>
              <Typography.Text>{stringValue(media.filename ?? media.name ?? mediaId, 'media')}</Typography.Text>
              <Button disabled={!mediaId} href={withQueryParams(`/api/v1/chat/archive/media/${encodeURIComponent(mediaId)}/download`, { runtimeBindingId: props.runtimeBindingId })} icon={<Download size={15} />}>Download</Button>
            </Space>
          );
        })}
      </Space>
    </Card>
  );
}

function communityRows(chats: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown>>();
  for (const chat of chats) {
    const communityName = stringValue(chat.communityName ?? chat.communityId ?? 'Ungrouped');
    const scopeId = stringValue(chat.scopeId);
    const key = `${communityName}:${scopeId}`;
    const current = rows.get(key) ?? { communityName, scopeId, chatCount: 0, archivedMessageCount: 0 };
    current.chatCount = Number(current.chatCount) + 1;
    current.archivedMessageCount = Number(current.archivedMessageCount) + Number(chat.archivedMessageCount ?? chat.messageCount ?? 0);
    rows.set(key, current);
  }
  return [...rows.values()];
}
