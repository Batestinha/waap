import type { ReactElement, ReactNode } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Card, DatePicker, Descriptions, Drawer, Dropdown, Form, Input, InputNumber, Select, Space, Statistic, Switch, Tag, Tabs, Tooltip, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { CheckSquare, Download, Eye, FileJson, FileText, History, RefreshCw, Search, Trash2, X } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { ResourceView } from '../../components/ResourceView';
import { StringListInput, type StringListInputOption } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, formatCell, stringValue } from '../../components/value';
import type { ChatArchiveState } from '../../types';
import { api, errorMessage, withQueryParams } from '../../api/client';
import {
  archiveHistoryCandidates,
  archiveChatSections,
  archiveChatSelectOptions,
  type ArchiveChatEntry,
  type ArchiveChatSection,
  type GroupTreeState,
  type ManagedArchiveGroup
} from './archiveHierarchy';
import { ArchiveObjectView } from './ArchiveObjectView';

const DEFAULT_ARCHIVE_FILTERS: ArchiveFilters = { query: '', chatId: '', authorWid: '', since: '', until: '', limit: '50' };
type HistoryReplayMode = 'allKnownNonEmptyChats' | 'knownPrivateChats';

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
  const groupTree = useOptionalPageData<GroupTreeState>(
    runtimeBindingId ? withQueryParams('/api/v1/groups/tree', { runtimeBindingId, includeInactive: true }) : null,
    props.refreshKey,
    props.onAuthLost
  );
  const historyConversations = useMemo(
    () => archiveHistoryCandidates(archive.data?.historyCandidates, groupTree.data),
    [archive.data, groupTree.data]
  );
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
    const available = new Set(historyConversations.map((group) => group.chatId));
    setSelectedHistoryChatIds((current) => current.filter((chatId) => available.has(chatId)));
  }, [historyConversations]);

  const runHistoryReplay = async (
    chatIds: string[],
    confirmTitle: string,
    confirmContent: string,
    successMessage: string,
    mode: HistoryReplayMode = 'allKnownNonEmptyChats'
  ): Promise<void> => {
    setHistoryReplayRunning(true);
    try {
      await archiveActions.runAction<ArchiveReplayResult>({
        actionId: 'chatArchive.replayNow',
        body: replayRequestBody(chatIds, historyReplayOptions, mode),
        confirm: true,
        confirmTitle,
        confirmContent,
        successMessage
      });
    } finally {
      setHistoryReplayRunning(false);
    }
  };
  const replaySelectedHistory = async (): Promise<void> => {
    if (!selectedHistoryChatIds.length) {
      return;
    }
    await runHistoryReplay(
      selectedHistoryChatIds,
      'Fetch selected history',
      `Fetch existing WhatsApp messages for ${selectedHistoryChatIds.length} selected conversation${selectedHistoryChatIds.length === 1 ? '' : 's'}?`,
      'History fetch completed.'
    );
  };
  const replayKnownPrivateHistory = async (chatIds: string[]): Promise<void> => {
    if (!chatIds.length) {
      return;
    }
    await runHistoryReplay(
      chatIds,
      'Fetch private messages',
      `Fetch existing WhatsApp messages for ${chatIds.length} known private conversation${chatIds.length === 1 ? '' : 's'} with this bot?`,
      'Private message fetch completed.',
      'knownPrivateChats'
    );
  };

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Select a bot in the header to browse chat archive data and retention policy." />;
  }

  return (
    <AsyncBoundary state={archive}>
      {(data) => {
        const chats = asArray(data.chats).map(asRecord);
        const results = asArray(data.results);
        const sections = groupTree.data ? archiveChatSections(groupTree.data, chats) : [];
        const chatOptions = archiveChatSelectOptions(sections);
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
                      <ArchiveDiagnostics data={data.diagnostics} />
                      <ArchiveHistoryBackfillCard
                        groups={historyConversations}
                        loading={groupTree.loading}
                        error={groupTree.error}
                        selectedChatIds={selectedHistoryChatIds}
                        options={historyReplayOptions}
                        replayResult={archiveActions.result}
                        running={historyReplayRunning}
                        onSelectionChange={setSelectedHistoryChatIds}
                        onOptionsChange={setHistoryReplayOptions}
                        onReloadGroups={groupTree.reload}
                        onReplay={() => void replaySelectedHistory()}
                        onReplayKnownPrivate={(chatIds) => void replayKnownPrivateHistory(chatIds)}
                      />
                      <ArchiveSearchCard chatOptions={chatOptions} filters={draftFilters} setFilters={setDraftFilters} onSearch={() => applyFilters()} onClear={clearFilters} />
                      <Card title="Archived Chats">
                        <ArchiveChatGroups
                          sections={sections}
                          hierarchyLoading={groupTree.loading}
                          hierarchyError={groupTree.error}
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
                <ArchiveObjectView message={selectedMessage} />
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

function ArchiveDiagnostics(props: { data: unknown }): ReactElement | null {
  const diagnostics = asRecord(props.data);
  const total = Number(diagnostics.total ?? 0);
  const [filter, setFilter] = useState('');
  if (!props.data || total <= 0) {
    return null;
  }
  const byDisposition = asRecord(diagnostics.byDisposition);
  const byMessageType = asRecord(diagnostics.byMessageType);
  const recent = asArray(diagnostics.recent).map(asRecord);
  const needle = filter.trim().toLocaleLowerCase();
  const filteredRecent = needle
    ? recent.filter((row) => [
        row.chatDisplayName,
        row.chatId,
        row.waMsgId,
        row.messageType,
        row.reason,
        row.providerId,
        ...asArray(row.detectedObjectTypes)
      ].some((value) => String(value ?? '').toLocaleLowerCase().includes(needle)))
    : recent;
  return (
    <Card title="Retained Technical Diagnostics">
      <Space direction="vertical" size="middle" className="full-width">
        <Alert
          type="info"
          showIcon
          message="These rows are retained for diagnosis and replay, but are excluded from conversations, search, and exports."
        />
        <div className="page-grid three-column">
          <Card size="small"><Statistic title="Retained rows" value={total} /></Card>
          <Card size="small"><Statistic title="Technical" value={Number(byDisposition.technical_hidden ?? 0)} /></Card>
          <Card size="small"><Statistic title="Unsupported" value={Number(byDisposition.unsupported_diagnostic ?? 0)} /></Card>
        </div>
        <Space wrap>
          {Object.entries(byMessageType)
            .sort((left, right) => Number(right[1]) - Number(left[1]))
            .slice(0, 12)
            .map(([messageType, count]) => <Tag key={messageType}>{messageType}: {Number(count)}</Tag>)}
        </Space>
        <Input
          allowClear
          prefix={<Search size={15} />}
          placeholder="Filter recent diagnostics by conversation, type, reason, or ID"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <Space direction="vertical" size="small" className="full-width">
          {filteredRecent.map((row) => {
            const chatName = stringValue(row.chatDisplayName, stringValue(row.chatId, 'Unknown conversation'));
            const detectedTypes = asArray(row.detectedObjectTypes).map((value) => String(value));
            return (
              <Card key={stringValue(row.waMsgId)} size="small">
                <Space direction="vertical" size={2} className="full-width">
                  <Space wrap>
                    <Typography.Text strong>{chatName}</Typography.Text>
                    <Tag>{stringValue(row.messageType, 'unknown')}</Tag>
                    <StatusTag value={stringValue(row.disposition, 'attention')} />
                  </Space>
                  {chatName !== row.chatId ? <Typography.Text type="secondary" copyable>{stringValue(row.chatId)}</Typography.Text> : null}
                  <Typography.Text type="secondary">
                    {stringValue(row.reason, 'unspecified')} · {formatCell(row.timestamp)}
                  </Typography.Text>
                  {detectedTypes.length > 0 ? (
                    <Typography.Text type="secondary">Detected fields: {detectedTypes.join(', ')}</Typography.Text>
                  ) : null}
                  <Typography.Text type="secondary" copyable>{stringValue(row.waMsgId)}</Typography.Text>
                </Space>
              </Card>
            );
          })}
          {filteredRecent.length === 0 ? <Typography.Text type="secondary">No recent diagnostics match this filter.</Typography.Text> : null}
        </Space>
      </Space>
    </Card>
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
  onReplayKnownPrivate: (chatIds: string[]) => void;
}): ReactElement {
  const allChatIds = props.groups.map((group) => group.chatId);
  const privateChats = props.groups.filter(isPrivateHistoryCandidate);
  const groupChats = props.groups.filter((group) => !isPrivateHistoryCandidate(group));
  const scopedGroups = groupChats.filter((group) => group.scoped);
  const unscopedManagedGroups = groupChats.filter((group) => !group.scoped && group.category === 'unscoped-managed');
  const unmanagedGroups = groupChats.filter((group) => !group.scoped && group.category !== 'unscoped-managed');
  const updateOptions = (patch: Partial<HistoryReplayOptions>) => props.onOptionsChange({ ...props.options, ...patch });
  const updateSectionSelection = (sectionChatIds: string[], nextSelectedChatIds: string[]) => {
    const sectionChatIdSet = new Set(sectionChatIds);
    props.onSelectionChange([
      ...props.selectedChatIds.filter((chatId) => !sectionChatIdSet.has(chatId)),
      ...nextSelectedChatIds
    ]);
  };

  return (
    <Card
      title="Conversation History Backfill"
      extra={<Button size="small" icon={<RefreshCw size={15} />} loading={props.loading} onClick={props.onReloadGroups}>Refresh</Button>}
    >
      <Space direction="vertical" size="middle" className="full-width">
        {props.error ? <Alert type="error" showIcon message={props.error} /> : null}
        <Space wrap className="operator-toolbar">
          <Button
            size="small"
            icon={<CheckSquare size={15} />}
            disabled={!allChatIds.length}
            onClick={() => props.onSelectionChange(allChatIds)}
          >
            Select all
          </Button>
          <Button
            size="small"
            icon={<X size={15} />}
            disabled={!props.selectedChatIds.length}
            onClick={() => props.onSelectionChange([])}
          >
            Clear
          </Button>
          <Typography.Text type="secondary">{props.selectedChatIds.length}/{allChatIds.length} selected</Typography.Text>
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
        </Space>
        <ArchiveHistorySelectionSection
          title="Scoped groups"
          groups={scopedGroups}
          placeholder="Select groups"
          selectedChatIds={props.selectedChatIds}
          onSelectionChange={(chatIds) => updateSectionSelection(scopedGroups.map((group) => group.chatId), chatIds)}
        />
        {unscopedManagedGroups.length > 0 ? (
          <ArchiveHistorySelectionSection
            title="Unscoped managed groups"
            groups={unscopedManagedGroups}
            placeholder="Select groups"
            selectedChatIds={props.selectedChatIds}
            onSelectionChange={(chatIds) => updateSectionSelection(unscopedManagedGroups.map((group) => group.chatId), chatIds)}
          />
        ) : null}
        {unmanagedGroups.length > 0 ? (
          <ArchiveHistorySelectionSection
            title="Unmanaged group chats"
            groups={unmanagedGroups}
            placeholder="Select groups"
            selectedChatIds={props.selectedChatIds}
            onSelectionChange={(chatIds) => updateSectionSelection(unmanagedGroups.map((group) => group.chatId), chatIds)}
          />
        ) : null}
        <ArchiveHistorySelectionSection
          title="Private messages"
          groups={privateChats}
          placeholder="Select private messages"
          selectedChatIds={props.selectedChatIds}
          onSelectionChange={(chatIds) => updateSectionSelection(privateChats.map((group) => group.chatId), chatIds)}
        />
        <Space wrap className="operator-toolbar">
          <Button
            type="primary"
            icon={<History size={15} />}
            loading={props.running}
            disabled={!props.selectedChatIds.length}
            onClick={props.onReplay}
          >
            Fetch history
          </Button>
          <Button
            icon={<History size={15} />}
            loading={props.running}
            disabled={!privateChats.length}
            onClick={() => props.onReplayKnownPrivate(privateChats.map((chat) => chat.chatId))}
          >
            Fetch private messages
          </Button>
        </Space>

        {props.loading && !props.groups.length ? (
          <Typography.Text type="secondary">Loading conversations...</Typography.Text>
        ) : null}
        {!props.loading && !props.groups.length ? (
          <Typography.Text type="secondary">No conversations found.</Typography.Text>
        ) : null}
        <ArchiveReplaySummary result={props.replayResult} />
      </Space>
    </Card>
  );
}

function ArchiveHistorySelectionSection(props: {
  title: string;
  groups: ManagedArchiveGroup[];
  placeholder: string;
  selectedChatIds: string[];
  onSelectionChange: (chatIds: string[]) => void;
}): ReactElement {
  const chatIds = props.groups.map((group) => group.chatId);
  const selected = props.selectedChatIds.filter((chatId) => chatIds.includes(chatId));
  const options = archiveHistoryGroupOptions(props.groups);
  return (
    <section className="archive-history-candidate-section">
      <Space direction="vertical" size="small" className="full-width">
        <Space wrap className="operator-toolbar">
          <Typography.Text strong>{props.title}</Typography.Text>
          <Tag>{selected.length}/{chatIds.length}</Tag>
          <Button
            size="small"
            icon={<CheckSquare size={15} />}
            disabled={!chatIds.length}
            onClick={() => props.onSelectionChange(chatIds)}
          >
            Select all
          </Button>
          <Button
            size="small"
            icon={<X size={15} />}
            disabled={!selected.length}
            onClick={() => props.onSelectionChange([])}
          >
            Clear
          </Button>
        </Space>
        <StringListInput
          mode="multiple"
          allowClear
          className="archive-history-backfill-select"
          disabled={!options.length}
          placeholder={props.placeholder}
          value={selected}
          options={options}
          optionFilterProp="searchText"
          popupMatchSelectWidth={420}
          maxTagCount="responsive"
          onChange={props.onSelectionChange}
        />
      </Space>
    </section>
  );
}

function isPrivateHistoryCandidate(group: ManagedArchiveGroup): boolean {
  return group.category === 'private' || group.kind === 'Private chat';
}

function ArchiveReplaySummary(props: { result: unknown }): ReactElement | null {
  const result = asArchiveReplayResult(props.result);
  if (!result) {
    return null;
  }
  return (
    <div className="archive-replay-summary">
      <Statistic title="Conversations" value={result.chatCount} />
      <Statistic title="Fetched" value={result.totals.fetched} />
      <Statistic title="Archived" value={result.totals.archived} />
      <Statistic title="Skipped" value={result.totals.skipped} />
    </div>
  );
}

function ArchiveSearchCard(props: {
  chatOptions: Array<{ value: string; label: string }>;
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
          options={props.chatOptions}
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

function replayRequestBody(chatIds: string[], options: HistoryReplayOptions, mode: HistoryReplayMode): Record<string, unknown> {
  return {
    mode,
    limit: options.limit,
    ...(chatIds.length > 0 ? { chatIds } : {}),
    ...(options.since ? { since: options.since } : {}),
    ...(options.until ? { until: options.until } : {})
  };
}

function archiveHistoryGroupOptions(groups: ManagedArchiveGroup[]): StringListInputOption[] {
  return groups.map((group) => {
    const messageCounts = [
      group.ledgerMessageCount ? `ledger ${group.ledgerMessageCount}` : '',
      group.archivedMessageCount ? `archived ${group.archivedMessageCount}` : ''
    ].filter(Boolean).join(' / ');
    const context = [group.section, group.kind, ...group.scopes, messageCounts].filter(Boolean).join(' / ');
    return {
      value: group.chatId,
      label: group.displayName,
      reference: context ? `${group.chatId} / ${context}` : group.chatId,
      searchText: `${group.displayName} ${group.chatId} ${context}`.trim()
    };
  });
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

function ArchiveChatGroups(props: {
  sections: ArchiveChatSection[];
  hierarchyLoading: boolean;
  hierarchyError: string;
  filters: ArchiveFilters;
  runtimeBindingId: string;
  onDeleted: () => void;
  onSelectChat: (chatId: string) => void;
}): ReactElement {
  if (props.hierarchyError) {
    return <Alert type="error" showIcon message="Group hierarchy is unavailable." description={props.hierarchyError} />;
  }
  if (props.hierarchyLoading && !props.sections.length) {
    return <Typography.Text type="secondary">Loading group hierarchy...</Typography.Text>;
  }
  if (!props.sections.length) {
    return <Typography.Text type="secondary">No archived chats yet.</Typography.Text>;
  }
  return (
    <Space direction="vertical" size="large" className="full-width archive-community-list">
      {props.sections.map((section) => (
        <ArchiveChatSectionView
          key={section.key}
          section={section}
          depth={0}
          filters={props.filters}
          runtimeBindingId={props.runtimeBindingId}
          onDeleted={props.onDeleted}
          onSelectChat={props.onSelectChat}
        />
      ))}
    </Space>
  );
}

function ArchiveChatSectionView(props: {
  section: ArchiveChatSection;
  depth: number;
  filters: ArchiveFilters;
  runtimeBindingId: string;
  onDeleted: () => void;
  onSelectChat: (chatId: string) => void;
}): ReactElement {
  const titleLevel = props.depth === 0 ? 5 : undefined;
  return (
    <section className={`archive-chat-section archive-chat-section-depth-${Math.min(props.depth, 2)}`}>
      {titleLevel ? (
        <Typography.Title className="archive-chat-section-title" level={titleLevel}>{props.section.title}</Typography.Title>
      ) : (
        <Typography.Text className="archive-chat-section-title" strong>{props.section.title}</Typography.Text>
      )}
      {props.section.children?.length ? (
        <div className="archive-chat-section-children">
          {props.section.children.map((section) => (
            <ArchiveChatSectionView
              key={section.key}
              section={section}
              depth={props.depth + 1}
              filters={props.filters}
              runtimeBindingId={props.runtimeBindingId}
              onDeleted={props.onDeleted}
              onSelectChat={props.onSelectChat}
            />
          ))}
        </div>
      ) : null}
      {props.section.entries?.length ? (
        <div className="archive-chat-list">
          {props.section.entries.map((entry) => (
            <ArchiveChatCard
              key={entry.key}
              entry={entry}
              filters={props.filters}
              runtimeBindingId={props.runtimeBindingId}
              onDeleted={props.onDeleted}
              onSelectChat={props.onSelectChat}
            />
          ))}
        </div>
      ) : null}
      {!props.section.children?.length && !props.section.entries?.length ? (
        <Typography.Text type="secondary">No archived chats in this section yet.</Typography.Text>
      ) : null}
    </section>
  );
}

function ArchiveChatCard(props: { entry: ArchiveChatEntry; filters: ArchiveFilters; runtimeBindingId: string; onDeleted: () => void; onSelectChat: (chatId: string) => void }): ReactElement {
  const { message, modal } = App.useApp();
  const [deleting, setDeleting] = useState(false);
  const chatId = props.entry.chatId;
  const displayName = props.entry.displayName;
  const fields = archiveChatFields(props.entry);
  const deleteArchive = (): void => {
    modal.confirm({
      title: 'Delete archived chat',
      content: deleteArchiveConfirmationText(props.entry, displayName),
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
          <Space size={6} wrap>
            <Typography.Text type="secondary">{archiveChatCategoryLabel(props.entry)}</Typography.Text>
            <Tag>{props.entry.kind}</Tag>
            {props.entry.group?.enrollmentStatus ? <Tag>{props.entry.group.enrollmentStatus}</Tag> : null}
          </Space>
          <Typography.Title level={4}>{displayName}</Typography.Title>
          <Typography.Text type="secondary">{chatId}</Typography.Text>
        </div>
        <Space size={4} wrap>
          <Button size="small" type="text" icon={<Search size={15} />} onClick={() => props.onSelectChat(chatId)}>Search</Button>
          <ArchiveExportButtons
            chatId={chatId}
            filters={props.filters}
            runtimeBindingId={props.runtimeBindingId}
          />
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

function archiveChatCategoryLabel(entry: ArchiveChatEntry): string {
  return entry.kind === 'Private chat' ? 'Private Messages' : 'Groups & Communities';
}

function deleteArchiveConfirmationText(entry: ArchiveChatEntry, displayName: string): string {
  const suffix = entry.kind === 'Private chat'
    ? 'This does not delete messages from WhatsApp.'
    : 'This does not delete the WhatsApp group.';
  return `Delete archived messages and media for ${displayName}? ${suffix}`;
}

function archiveChatFields(entry: ArchiveChatEntry): Array<{ label: string; value: ReactNode }> {
  const chat = entry.chat;
  const entries: Array<[string, unknown]> = [
    ['Chat ID', entry.chatId],
    ['Archived Messages', chat.archivedMessageCount ?? chat.messageCount],
    ['Ledger Messages', chat.ledgerMessageCount],
    ['First Message', chat.firstMessageAt],
    ['Last Message', chat.lastMessageAt],
    ['Retired', chat.retired === true ? 'Yes' : 'No'],
    ['Context', chat.context],
    ['Group ID', chat.groupId],
    ['Inventory Section', entry.kind],
    ['Scopes', entry.scopes.join(', ')]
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
  const downloadItems: MenuProps['items'] = [
    { key: 'html', icon: <FileText size={15} />, label: 'HTML' },
    { key: 'pdf', icon: <FileText size={15} />, label: 'PDF' },
    { key: 'txt', icon: <FileText size={15} />, label: 'TXT' },
    { key: 'json', icon: <FileJson size={15} />, label: 'JSON' }
  ];
  return (
    <Space size={4}>
      <Button aria-label="View HTML export" size="small" type="text" icon={<Eye size={15} />} onClick={() => window.open(exportUrl('html', 'inline'), '_blank', 'noopener,noreferrer')} />
      <Dropdown
        menu={{
          items: downloadItems,
          onClick: ({ key }) => window.location.assign(exportUrl(key))
        }}
        placement="bottomRight"
        trigger={['click']}
      >
        <Button aria-label="Download chat archive" size="small" type="text" icon={<Download size={15} />} />
      </Dropdown>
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
          archivePrivateChats: record.archivePrivateChats !== false,
          communityMemberAccess: record.communityMemberAccess !== false,
          historyFetchAllArchivedGroups: record.historyFetchAllArchivedGroups === true,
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
                archivePrivateChats: values.archivePrivateChats,
                communityMemberAccess: values.communityMemberAccess,
                historyFetchAllArchivedGroups: values.historyFetchAllArchivedGroups,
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
          name="archivePrivateChats"
          label="Turn on chat archiving for private chats"
          valuePropName="checked"
          extra="When enabled, both sides of private conversations are archived. Command capture still follows its separate include flag."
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
          name="historyFetchAllArchivedGroups"
          label="Turn on command history fetch for all archived groups"
          valuePropName="checked"
          extra="When enabled, /history fetch can replay WhatsApp history for any readable archived group. When disabled, use per-scope toggles."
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
        <Form.Item name="scopeIds" label="Manual scope IDs"><StringListInput tokenSeparators={[',', '\n']} /></Form.Item>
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
