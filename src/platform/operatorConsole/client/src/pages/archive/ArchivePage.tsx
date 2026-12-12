import { ProfilePicker } from '../../components/ProfilePicker';
import { useAccountContext } from '../../app/AccountContext';
import { MessageComposer } from '../whatsapp/MessageComposer';
import { ProviderOperationsPanel } from '../whatsapp/ProviderOperationsPanel';
import { createArrivalSignal, type ArrivalSignal } from '../whatsapp/arrivalSignal';
import { ArchiveBrowser, archiveCopy, type ArchiveAdapter, type ArchiveLanguage, type MessageMenuLoader } from '@topomare/archive-ui';
import '@topomare/archive-ui/styles.css';
import { z } from 'zod';
import type { ReactElement, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Card, Checkbox, DatePicker, Descriptions, Drawer, Form, Input, InputNumber, Modal, Select, Skeleton, Space, Statistic, Switch, Tag, Tabs, Tooltip, Typography } from 'antd';
import { CheckSquare, ChevronLeft, Download, ExternalLink, Eye, History, MessageCircle, RefreshCw, Search, Settings, Trash2, UserRound, Users, X } from 'lucide-react';
import { EmptyState, EntityRow, FilterBar, RowIcon, Section, StatusLabel, Toolbar, formatWhen, sentenceCase } from '../../components/modern';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { StringListInput, type StringListInputOption } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, formatCell, stringValue, type JsonRecord } from '../../components/value';
import type { ChatArchiveMessagePage, ChatArchiveState } from '../../types';
import { api, ApiError, errorMessage, withQueryParams } from '../../api/client';
import {
  DEFAULT_ARCHIVE_CHAT_SORT,
  archiveHistoryCandidates,
  archiveChatSections,
  archiveChatSelectOptions,
  sortArchiveChatSections,
  type ArchiveChatSort,
  type ArchiveChatEntry,
  type ArchiveChatSection,
  type GroupTreeState,
  type ManagedArchiveGroup
} from './archiveHierarchy';
import { ArchiveObjectView } from './ArchiveObjectView';
import {
  archiveExportUrl,
  archiveRichHtmlUrl,
  MAX_ARCHIVE_EXPORT_MESSAGES,
  normalizeArchiveExportApiPath
} from './archiveExportUrl';
import {
  DEFAULT_ARCHIVE_FILTERS,
  archiveBodyPreview,
  archiveDateInputValue,
  archiveRuntimeBindingChanged,
  archiveSearchParams,
  archiveUrlStateAfterRuntimeChange,
  archiveUrlState,
  sameArchiveFilters,
  type ArchiveFilters,
  type ArchiveTab,
  type ArchiveUrlState
} from './archiveTranscriptState';

type HistoryReplayMode = 'allKnownNonEmptyChats' | 'knownPrivateChats';

const ARCHIVE_CHAT_SORT_OPTIONS: Array<{ value: ArchiveChatSort; label: string }> = [
  { value: 'last-message-desc', label: 'Most recently updated' },
  { value: 'last-message-asc', label: 'Least recently updated' },
  { value: 'name-asc', label: 'Name A–Z' },
  { value: 'name-desc', label: 'Name Z–A' }
];

const archiveChatPageSchema = z.object({ schemaVersion: z.literal(1), items: z.array(z.object({
  id: z.string(), title: z.string(), kind: z.enum(['group', 'personal']), retired: z.boolean(), messageCount: z.number(),
  firstMessageAt: z.string().nullable(), lastMessageAt: z.string().nullable()
})), pageInfo: z.object({ nextCursor: z.string().nullable(), hasNextPage: z.boolean() }) });
const archiveViewPageSchema = z.union([
  z.object({ schemaVersion: z.literal(1), notModified: z.literal(true), revision: z.string() }),
  z.object({ schemaVersion: z.literal(1), html: z.string().max(50 * 1024 * 1024), total: z.number().optional(), mediaTotal: z.number().optional(), revision: z.string().optional(),
    media: z.array(z.object({ id: z.string(), mimeType: z.string(), sizeBytes: z.number().optional(), filename: z.string().optional() })).optional(),
    pageInfo: z.object({ nextCursor: z.string().nullable(), hasNextPage: z.boolean(), previousCursor: z.string().nullable().optional(), hasPreviousPage: z.boolean().optional(), snapshot: z.string().datetime().optional() }) })
]);
const archiveLocationSchema = z.object({ schemaVersion: z.literal(1), messageId: z.string(), cursor: z.string().nullable(), page: z.number().int().positive(), snapshot: z.string().datetime() });
const archivePageLocationSchema = z.object({ schemaVersion: z.literal(1), cursor: z.string().nullable(), page: z.number().int().positive(), pageCount: z.number().int().positive(), snapshot: z.string().datetime() });
const archiveUpdatePageSchema = z.object({
  items: z.array(z.object({ searchDocumentId: z.string(), timestamp: z.string().datetime() })),
  activity: z.object({ at: z.string().datetime(), key: z.string().min(1).max(200) }).optional()
});

export function ArchivePage(props: RoutedPageProps & { loadMessageMenu?: MessageMenuLoader; arrivalSignal?: ArrivalSignal; conversation?: { id: string; title: string; messageCount: number; lastMessageAt: string | null } }): ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const conversation = useRef(props.conversation);
  conversation.current = props.conversation;
  // The WhatsApp page shares its composer's signal; this page's own composer uses its own.
  const ownArrivals = useMemo(createArrivalSignal, []);
  const arrivals = props.arrivalSignal ?? ownArrivals;
  const [chatLabels,setChatLabels]=useState<Record<string,string>>({});
  const [language, setLanguage] = useState<ArchiveLanguage>(() => navigator.language.startsWith('pt') ? 'pt' : 'en');
  const text = archiveCopy[language];
  const options = asRecord(props.page.rendererOptions);
  const chatsPath = stringValue(options.chatsApiPath, '/api/v1/chat/archive/chats');
  const viewPath = stringValue(options.viewApiPath, '/api/v1/chat/archive/view');
  const locationPath = stringValue(options.messageLocationApiPath, '/api/v1/chat/archive/message-location');
  const pageLocationPath = stringValue(options.pageLocationApiPath, '/api/v1/chat/archive/page-location');
  const mediaPath = stringValue(options.mediaDownloadApiPath, '/api/v1/chat/archive/media');
  const exportPath = normalizeArchiveExportApiPath(options.exportApiPath) ?? '/api/v1/chat/archive-export';
  const adapter = useMemo<ArchiveAdapter>(() => ({
    features: { chatWideMediaPagination: true, deferredMedia: true, updateIntervalMs: props.page.refreshIntervalMs ?? 0, arrivalSignal: arrivals },
    async read(body, signal) {
      if (body.op === 'catalog') return Response.json({ scopes: [{ id: runtimeBindingId, name: 'Selected bot' }], personal: { available: false } });
      if (body.op === 'chats' && conversation.current) return Response.json({ schemaVersion: 1, items: [{ ...conversation.current, kind: conversation.current.id.endsWith('@g.us') ? 'group' : 'personal', retired: false, firstMessageAt: null }], pageInfo: { nextCursor: null, hasNextPage: false } });
      const { op, selection: _selection, presentation: _presentation, ...criteria } = body;
      const accountView = conversation.current ? { perspective: 'account' as const } : {};
      const params = Object.fromEntries(Object.entries({ ...criteria, runtimeBindingId, ...accountView, ...(op === 'media-view' ? { mediaOnly: true } : {}) })
        .map(([key, value]) => [key, typeof value === 'boolean' ? String(value) : value])) as Record<string, string | number | undefined>;
      if (op === 'export' || op === 'media') {
        const path = op === 'media' ? withQueryParams(`${mediaPath}/${encodeURIComponent(String(body.mediaId))}/download`, { runtimeBindingId, ...accountView })
          : withQueryParams(exportPath, { ...params, maxMessages: MAX_ARCHIVE_EXPORT_MESSAGES, overflowStrategy: 'reject' });
        const response = await fetch(path,
          { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) });
        if (response.status === 401) props.onAuthLost();
        return response;
      }
      if(op === 'message') {
        const value=await api<{bodyText:string}>(withQueryParams(`/api/v1/chat/archive/messages/${encodeURIComponent(String(body.messageId))}`,{runtimeBindingId,chatId:String(body.chatId),...accountView}),signal?{signal}:{});
        return Response.json({text:value.bodyText});
      }
      try {
        if (op === 'messages') {
          const page = archiveUpdatePageSchema.parse(await api(withQueryParams('/api/v1/chat/archive/messages', params), signal ? { signal } : {}));
          return Response.json({
            items: page.items.map(item => ({ id: item.searchDocumentId, sentAt: item.timestamp })),
            ...(page.activity ? { activity: page.activity } : {})
          });
        }
        const path = op === 'chats' ? chatsPath : op === 'locate-message' ? locationPath : op === 'locate-page' ? pageLocationPath : viewPath;
        const payload = await api(withQueryParams(path, params), { ...(signal ? { signal } : {}) });
        const schema = op === 'chats' ? archiveChatPageSchema : op === 'locate-message' ? archiveLocationSchema : op === 'locate-page' ? archivePageLocationSchema : archiveViewPageSchema;
        const parsed=schema.parse(payload);
        if(op === 'chats') {
          const chats=archiveChatPageSchema.parse(parsed).items;
          setChatLabels(current=>{
            if(chats.every(chat=>current[`${runtimeBindingId}:${chat.id}`] === chat.title))return current;
            return {...current,...Object.fromEntries(chats.map(chat=>[`${runtimeBindingId}:${chat.id}`,chat.title]))};
          });
        }
        return Response.json(parsed);
      } catch (cause) {
        if (cause instanceof ApiError) { if (cause.status === 401) props.onAuthLost(); return Response.json({ error: cause.message }, { status: cause.status }); }
        throw cause;
      }
    }
  // Arrival metadata updates the directory, not the reader's request identity.
  // Recreating the adapter here would reload its iframe and reset reading position.
  }), [runtimeBindingId, chatsPath, viewPath, locationPath, pageLocationPath, mediaPath, exportPath, props.onAuthLost, props.conversation?.id, props.conversation?.title, props.page.refreshIntervalMs, arrivals]);
  const onNavigate = useCallback((params: URLSearchParams, state?: Record<string, unknown>, replace = false) => {
    if (props.conversation) params.set('chatId', props.conversation.id);
    const target = { pathname: location.pathname, search: `?${params}`, hash: location.hash };
    const navigationState = { ...locationStateRecord(location.state), ...state };
    if (replace) {
      // The shared archive deliberately replaces the current media entry and
      // immediately pushes a focused-message entry. Updating this entry in
      // place avoids a React Router render between those paired operations.
      const current = window.history.state as Record<string, unknown> | null;
      window.history.replaceState({ ...(current ?? {}), usr: navigationState }, '', `${target.pathname}${target.search}${target.hash}`);
      return;
    }
    navigate(target, { state: navigationState });
  }, [navigate, location.pathname, location.hash, location.state, props.conversation?.id]);
  if (!runtimeBindingId) return <Alert type="info" showIcon message="Select a bot in the header to browse chat archive data and retention policy." />;
  const conversationId = new URLSearchParams(location.search).get('chatId') ?? '';
  const management = !props.conversation && (options.management === true || new URLSearchParams(location.search).has('manage') || new URLSearchParams(location.search).get('tab') === 'policy');
  return <>
    {management && <Space className="full-width" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
      <Button icon={<ChevronLeft size={16} />} onClick={() => {
        if (options.management === true) {
          navigate(withQueryParams('/chats', { runtimeBindingId }));
          return;
        }
        const params = new URLSearchParams(location.search); ['manage', 'tab', 'cursor', 'authorWid', 'pageSize'].forEach(key => params.delete(key)); onNavigate(params);
      }}>{text.back}</Button>
      <Select aria-label="Language / Idioma" value={language} onChange={setLanguage} options={[{ value: 'pt', label: 'Português' }, { value: 'en', label: 'English' }]} />
    </Space>}
    {management ? <ArchiveManagementPage {...props} /> : <ArchiveBrowser key={runtimeBindingId} adapter={adapter} language={language} loadMessageMenu={props.loadMessageMenu} hideContext locationSearch={location.search} pageState={locationStateRecord(location.state)} onNavigate={onNavigate}
      actions={!props.conversation ? <><Select aria-label="Language / Idioma" style={{ minWidth: 100 }} value={language} onChange={setLanguage} options={[{ value: 'pt', label: 'Português' }, { value: 'en', label: 'English' }]} /><Tooltip title={text.manage}><Button aria-label={text.manage} icon={<Settings size={16} />} onClick={() => { const params = new URLSearchParams(location.search); params.set('manage', 'archive'); params.delete('tab'); onNavigate(params); }} /></Tooltip></> : undefined}
      {...(!props.conversation ? { onInspect: (chat: {id:string}, filters: Record<string,string>) => { const params = new URLSearchParams(location.search); params.set('manage', 'inspect'); params.set('tab', 'transcript'); params.set('chatId', chat.id); for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value); params.delete('cursor'); onNavigate(params); } } : {})}
    />}
    {!props.conversation && !management && conversationId ? <Space direction="vertical" size="large" className="full-width" style={{marginTop:20}}>
      <MessageComposer key={`${runtimeBindingId}:${conversationId}`} runtimeBindingId={runtimeBindingId} chatId={conversationId} label={chatLabels[`${runtimeBindingId}:${conversationId}`] ?? conversationId} onQueued={arrivals.notify} />
      <Card title="WhatsApp conversation actions"><ProviderOperationsPanel runtimeBindingId={runtimeBindingId} chatId={conversationId} target="chat" /></Card>
    </Space> : null}
  </>;
}

function ArchiveManagementPage(props: RoutedPageProps): ReactElement {
  const [selectedHistoryChatIds, setSelectedHistoryChatIds] = useState<string[]>([]);
  const [historyReplayOptions, setHistoryReplayOptions] = useState<HistoryReplayOptions>({ limit: 500, since: '', until: '' });
  const [historyReplayRunning, setHistoryReplayRunning] = useState(false);
  const [chatSort, setChatSort] = useState<ArchiveChatSort>(DEFAULT_ARCHIVE_CHAT_SORT);
  const [chatQuery, setChatQuery] = useState('');
  const [policyParams, setPolicyParams] = useSearchParams();
  const scopeId = policyParams.get('scopeId');
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const archive = useOptionalPageData<ChatArchiveState>(
    runtimeBindingId ? withQueryParams('/api/v1/chat/archive', { runtimeBindingId }) : null,
    props.refreshKey,
    props.onAuthLost
  );
  const groupTree = useOptionalPageData<GroupTreeState>(
    runtimeBindingId ? withQueryParams('/api/v1/groups/tree', { runtimeBindingId, includeInactive: true }) : null,
    props.refreshKey,
    props.onAuthLost
  );
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const rendererOptions = asRecord(props.page.rendererOptions);
  const archiveView = stringValue(rendererOptions.archiveView);
  const showPolicy = archiveView !== 'management';
  const showManagement = archiveView !== 'policy';
  const exportApiPath = normalizeArchiveExportApiPath(rendererOptions.exportApiPath);
  const historyConversations = useMemo(
    () => archiveHistoryCandidates(archive.data?.historyCandidates, groupTree.data),
    [archive.data, groupTree.data]
  );
  const archiveActions = useOperatorActionRunner(() => {
    archive.reload();
  }, runtimeBindingId);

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
      'Fetch older messages?',
      `Ask WhatsApp for older messages in ${selectedHistoryChatIds.length} selected conversation${selectedHistoryChatIds.length === 1 ? '' : 's'}?`,
      'Older messages fetched.'
    );
  };
  const replayKnownPrivateHistory = async (chatIds: string[]): Promise<void> => {
    if (!chatIds.length) {
      return;
    }
    await runHistoryReplay(
      chatIds,
      'Fetch private messages?',
      `Ask WhatsApp for older messages in ${chatIds.length} private conversation${chatIds.length === 1 ? '' : 's'} with this bot?`,
      'Private messages fetched.',
      'knownPrivateChats'
    );
  };

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Choose a bot at the top of the page to manage what its archive keeps." />;
  }

  return (
    <AsyncBoundary state={archive}>
      {(data) => {
        const chats = asArray(data.chats).map(asRecord);
        const query = chatQuery.trim().toLocaleLowerCase();
        const sections = groupTree.data
          ? filterArchiveSections(sortArchiveChatSections(archiveChatSections(groupTree.data, chats), chatSort), query)
          : [];
        return (
          <div className="m-page m-page-narrow archive-policy-page">
            <ArchiveSummary data={data} onRefresh={() => { archive.reload(); groupTree.reload(); }} />
            {showPolicy ? <>
            <ArchivePolicy key={runtimeBindingId + JSON.stringify(data.policy)} policy={data.policy} runtimeBindingId={runtimeBindingId} onChanged={archive.reload}
              scopes={asArray(scopes.data).map(asRecord).map(scope => ({ value: stringValue(scope.id), label: stringValue(scope.name, 'Unnamed Bot Profile') }))} />
            <Section title="Policy for a Bot Profile">
              <ProfilePicker className="full-width" aria-label="Bot Profile" placeholder="Choose a Bot Profile"
                value={scopeId} options={asArray(scopes.data).map(asRecord).map(entry => ({
                  value: stringValue(entry.id), label: stringValue(entry.name, 'Unnamed Bot Profile')
                }))} onChange={id => {
                  const next = new URLSearchParams(policyParams);
                  next.set('scopeId', id);
                  setPolicyParams(next);
                }} />
              {scopeId && asArray(scopes.data).some(entry => asRecord(entry).id === scopeId)
                ? <ArchiveEntryPolicy key={scopeId} scopeId={scopeId} name={stringValue(asRecord(asArray(scopes.data).find(row => asRecord(row).id === scopeId)).name, scopeId)} policy={asRecord(data.policy)}
                  runtimeBindingId={runtimeBindingId} onChanged={archive.reload} /> : null}
            </Section>
            </> : null}
            {showManagement ? <><ArchiveHistoryBackfillCard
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
            <Section
              title="Archived chats"
              description="Download a chat or delete what the archive keeps for it. Read chats in WhatsApp → Chats."
              actions={<Select aria-label="Sort archived chats" value={chatSort} options={ARCHIVE_CHAT_SORT_OPTIONS} style={{ minWidth: 200 }} onChange={setChatSort} />}
            >
              <FilterBar query={chatQuery} onQuery={setChatQuery} placeholder="Find a chat" />
              <ArchiveChatGroups
                sections={sections}
                hierarchyLoading={groupTree.loading}
                hierarchyError={groupTree.error}
                runtimeBindingId={runtimeBindingId}
                exportApiPath={exportApiPath}
                onDeleted={archive.reload}
                searching={Boolean(query)}
              />
            </Section>
            </> : null}
          </div>
        );
      }}
    </AsyncBoundary>
  );
}

function filterArchiveSections(sections: ArchiveChatSection[], query: string): ArchiveChatSection[] {
  if (!query) return sections;
  return sections.flatMap((section) => {
    const entries = (section.entries ?? []).filter(entry => `${entry.displayName} ${section.title}`.toLocaleLowerCase().includes(query));
    const children = filterArchiveSections(section.children ?? [], query);
    return entries.length || children.length ? [{ ...section, entries, children }] : [];
  });
}

function ArchiveSummary(props: { data: ChatArchiveState; onRefresh: () => void }): ReactElement {
  const chats = asArray(props.data.chats).map(asRecord);
  const database = asRecord(props.data.database);
  const totalMessages = chats.reduce((sum, chat) => sum + Number(chat.archivedMessageCount ?? chat.messageCount ?? 0), 0);
  const retired = chats.filter((chat) => chat.retired === true).length;
  const databaseOk = database.ok !== false;
  return (
    <Toolbar
      start={<>
        <StatusLabel tone={databaseOk ? 'ok' : 'critical'}>{databaseOk ? 'Archive working' : `Archive problem: ${stringValue(database.message ?? database.error, 'database unavailable')}`}</StatusLabel>
        <Typography.Text type="secondary">{chats.length.toLocaleString()} chats{retired ? ` (${retired} left)` : ''} · {totalMessages.toLocaleString()} messages</Typography.Text>
      </>}
      end={<Button icon={<RefreshCw size={15} />} aria-label="Refresh" onClick={props.onRefresh} />}
    />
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
    <Section
      title="Fetch older messages"
      description="Ask WhatsApp for messages sent before the bot started archiving a chat. Choose chats, how many messages and, optionally, a time window."
      actions={<Button size="small" icon={<RefreshCw size={15} />} loading={props.loading} onClick={props.onReloadGroups} aria-label="Refresh chat list" />}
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
          title="Groups covered by a Bot Profile"
          groups={scopedGroups}
          placeholder="Select groups"
          selectedChatIds={props.selectedChatIds}
          onSelectionChange={(chatIds) => updateSectionSelection(scopedGroups.map((group) => group.chatId), chatIds)}
        />
        {unscopedManagedGroups.length > 0 ? (
          <ArchiveHistorySelectionSection
            title="Managed groups without a Bot Profile"
            groups={unscopedManagedGroups}
            placeholder="Select groups"
            selectedChatIds={props.selectedChatIds}
            onSelectionChange={(chatIds) => updateSectionSelection(unscopedManagedGroups.map((group) => group.chatId), chatIds)}
          />
        ) : null}
        {unmanagedGroups.length > 0 ? (
          <ArchiveHistorySelectionSection
            title="Groups the bot only observes"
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
            Fetch for selected chats
          </Button>
          <Button
            icon={<History size={15} />}
            loading={props.running}
            disabled={!privateChats.length}
            onClick={() => props.onReplayKnownPrivate(privateChats.map((chat) => chat.chatId))}
          >
            Fetch all private chats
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
    </Section>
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
  runtimeBindingId: string;
  exportApiPath: string | null;
  onDeleted: () => void;
  searching: boolean;
}): ReactElement {
  if (props.hierarchyError) {
    return <Alert type="error" showIcon message="The group list could not be loaded." description={props.hierarchyError} />;
  }
  if (props.hierarchyLoading && !props.sections.length) {
    return <Skeleton active paragraph={{ rows: 4 }} />;
  }
  if (!props.sections.length) {
    return <EmptyState compact icon={<History size={22} />} title={props.searching ? 'No chat matches' : 'Nothing archived yet'} description={props.searching ? undefined : 'Chats appear here once the bot keeps their messages.'} />;
  }
  return (
    <div className="archive-chat-sections">
      {props.sections.map((section) => (
        <ArchiveChatSectionView key={section.key} section={section} depth={0} runtimeBindingId={props.runtimeBindingId}
          exportApiPath={props.exportApiPath} onDeleted={props.onDeleted} expanded={props.searching} />
      ))}
    </div>
  );
}

const ARCHIVE_SECTION_PREVIEW = 6;

function ArchiveChatSectionView(props: {
  section: ArchiveChatSection;
  depth: number;
  runtimeBindingId: string;
  exportApiPath: string | null;
  onDeleted: () => void;
  expanded: boolean;
}): ReactElement {
  const [showAll, setShowAll] = useState(false);
  const entries = props.section.entries ?? [];
  const visible = showAll || props.expanded ? entries : entries.slice(0, ARCHIVE_SECTION_PREVIEW);
  return (
    <section className={`archive-chat-section archive-chat-section-depth-${Math.min(props.depth, 2)}`}>
      <h4 className="archive-chat-section-title">{sentenceCase(props.section.title)}<span>{entries.length ? ` · ${entries.length}` : ''}</span></h4>
      {props.section.children?.length ? (
        <div className="archive-chat-section-children">
          {props.section.children.map((section) => (
            <ArchiveChatSectionView key={section.key} section={section} depth={props.depth + 1} runtimeBindingId={props.runtimeBindingId}
              exportApiPath={props.exportApiPath} onDeleted={props.onDeleted} expanded={props.expanded} />
          ))}
        </div>
      ) : null}
      {entries.length ? (
        <div className="m-list archive-chat-list">
          {visible.map((entry) => (
            <ArchiveChatRow key={entry.key} entry={entry} runtimeBindingId={props.runtimeBindingId} exportApiPath={props.exportApiPath} onDeleted={props.onDeleted} />
          ))}
          {entries.length > visible.length ? <button type="button" className="archive-show-more" onClick={() => setShowAll(true)}>Show {entries.length - visible.length} more</button> : null}
        </div>
      ) : null}
      {!props.section.children?.length && !entries.length ? (
        <Typography.Text type="secondary" className="archive-section-empty">Nothing archived here yet.</Typography.Text>
      ) : null}
    </section>
  );
}

function ArchiveChatRow(props: {
  entry: ArchiveChatEntry;
  runtimeBindingId: string;
  exportApiPath: string | null;
  onDeleted: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState(false);
  const chatId = props.entry.chatId;
  const displayName = props.entry.displayName;
  const chat = props.entry.chat;
  const count = Number(chat.archivedMessageCount ?? chat.messageCount ?? 0);
  const lastMessageAt = stringValue(chat.lastMessageAt);
  const isPrivate = props.entry.kind === 'Private chat';
  const deleteArchive = (): void => {
    modal.confirm({
      title: `Delete the archive of ${displayName}?`,
      content: deleteArchiveConfirmationText(props.entry, displayName),
      okText: 'Delete archive',
      okType: 'danger',
      async onOk() {
        setDeleting(true);
        try {
          await api(withQueryParams('/api/v1/chat/archive', { runtimeBindingId: props.runtimeBindingId, chatId }), { method: 'DELETE' });
          message.success('Archive deleted.');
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
    <EntityRow
      leading={<RowIcon>{isPrivate ? <UserRound size={17} /> : <Users size={17} />}</RowIcon>}
      title={displayName}
      subtitle={[`${count.toLocaleString()} ${count === 1 ? 'message' : 'messages'}`, lastMessageAt ? `last ${formatWhen(lastMessageAt)}` : '', props.entry.scopes.length ? props.entry.scopes.join(', ') : ''].filter(Boolean).join(' · ')}
      meta={chat.retired === true ? <StatusLabel tone="neutral">Left</StatusLabel> : null}
      trailing={<Space size={2} wrap={false}>
        <Tooltip title="Open in Chats"><Button size="small" type="text" icon={<MessageCircle size={15} />} aria-label={`Open ${displayName} in Chats`}
          onClick={() => navigate(`/chats?${new URLSearchParams({ runtimeBindingId: props.runtimeBindingId, chatId })}`)} /></Tooltip>
        {props.exportApiPath ? <ArchiveExportButtons chatId={chatId} filters={DEFAULT_ARCHIVE_FILTERS} runtimeBindingId={props.runtimeBindingId} exportApiPath={props.exportApiPath} /> : null}
        <Tooltip title="Delete archive"><Button aria-label={`Delete the archive of ${displayName}`} danger disabled={!chatId} icon={<Trash2 size={15} />} loading={deleting} size="small" type="text" onClick={deleteArchive} /></Tooltip>
      </Space>}
    />
  );
}

function deleteArchiveConfirmationText(entry: ArchiveChatEntry, displayName: string): string {
  const suffix = entry.kind === 'Private chat'
    ? 'Nothing is deleted from WhatsApp.'
    : 'The WhatsApp group itself is not touched.';
  return `The archived messages and media of ${displayName} are deleted from the bot's archive. ${suffix}`;
}

function ArchiveExportButtons(props: {
  chatId: string;
  filters: ArchiveFilters;
  runtimeBindingId: string;
  exportApiPath: string;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<ChatArchiveDownloadFormat>('html');
  const [mode, setMode] = useState<ChatArchiveDownloadMode>('complete');
  const [maxMessages, setMaxMessages] = useState(5_000);
  const exportUrl = () => archiveExportUrl({
    exportApiPath: props.exportApiPath,
    runtimeBindingId: props.runtimeBindingId,
    chatId: props.chatId,
    format,
    maxMessages: mode === 'complete' ? MAX_ARCHIVE_EXPORT_MESSAGES : maxMessages,
    overflowStrategy: archiveExportOverflowStrategy(mode),
    ...(props.filters.since ? { since: props.filters.since } : {}),
    ...(props.filters.until ? { until: props.filters.until } : {})
  });
  const richHtmlUrl = archiveRichHtmlUrl({
    exportApiPath: props.exportApiPath,
    runtimeBindingId: props.runtimeBindingId,
    chatId: props.chatId,
    ...(props.filters.since ? { since: props.filters.since } : {}),
    ...(props.filters.until ? { until: props.filters.until } : {})
  });
  return (
    <>
      <Tooltip title="Open as a web page"><Button
        aria-label="Open rich HTML archive"
        size="small"
        type="text"
        href={richHtmlUrl}
        target="_blank"
        rel="noopener noreferrer"
        icon={<ExternalLink size={15} />}
      /></Tooltip>
      <Tooltip title="Download"><Button
        aria-label="Download chat archive"
        size="small"
        type="text"
        icon={<Download size={15} />}
        onClick={() => setOpen(true)}
      /></Tooltip>
      <Modal
        title="Download chat archive"
        open={open}
        okText="Download"
        okButtonProps={{ icon: <Download size={15} /> }}
        onCancel={() => setOpen(false)}
        onOk={() => {
          setOpen(false);
          window.location.assign(exportUrl());
        }}
      >
        <Form layout="vertical">
          <Form.Item label="Format">
            <Select<ChatArchiveDownloadFormat>
              value={format}
              options={[
                { value: 'html', label: 'HTML' },
                { value: 'pdf', label: 'PDF' },
                { value: 'txt', label: 'TXT' },
                { value: 'json', label: 'JSON' }
              ]}
              onChange={setFormat}
            />
          </Form.Item>
          <Form.Item label="Archive coverage">
            <Select<ChatArchiveDownloadMode>
              value={mode}
              options={[
                { value: 'complete', label: 'Complete archive' },
                { value: 'newest', label: 'Partial archive — keep newest' },
                { value: 'oldest', label: 'Partial archive — keep oldest' }
              ]}
              onChange={setMode}
            />
          </Form.Item>
          {mode === 'complete' ? (
            <Alert
              type="info"
              showIcon
              message={`Complete exports are limited to ${MAX_ARCHIVE_EXPORT_MESSAGES.toLocaleString()} messages.`}
              description="If this archive exceeds the synchronous safety limit, the export is refused instead of silently dropping messages."
            />
          ) : (
            <Form.Item
              label="Maximum messages"
              extra={`The document and filename will identify the export as partial and disclose omitted coverage. Maximum ${MAX_ARCHIVE_EXPORT_MESSAGES.toLocaleString()}.`}
            >
              <InputNumber
                min={1}
                max={MAX_ARCHIVE_EXPORT_MESSAGES}
                precision={0}
                value={maxMessages}
                onChange={(value) => setMaxMessages(typeof value === 'number' ? value : 5_000)}
              />
            </Form.Item>
          )}
        </Form>
      </Modal>
    </>
  );
}

type ChatArchiveDownloadFormat = 'html' | 'pdf' | 'txt' | 'json';
type ChatArchiveDownloadMode = 'complete' | 'newest' | 'oldest';

function archiveExportOverflowStrategy(mode: ChatArchiveDownloadMode): 'reject' | 'truncate_oldest' | 'truncate_newest' {
  if (mode === 'newest') return 'truncate_oldest';
  if (mode === 'oldest') return 'truncate_newest';
  return 'reject';
}

// The API replaces the complete policy, including per-profile exceptions and the notice.
async function writeReviewedPolicy(binding: string, before: JsonRecord, after: JsonRecord, reload: () => void) {
  const { policy } = await api<{ policy: JsonRecord }>(withQueryParams('/api/v1/chat/archive-policy', { runtimeBindingId: binding }));
  if (JSON.stringify(policy) !== JSON.stringify(before)) {
    reload();
    throw new Error('Archive settings changed. Review the current policy and try again.');
  }
  await api('/api/v1/chat/archive-policy', { method: 'POST', bodyJson: { ...policy, ...after, runtimeBindingId: binding } });
  reload();
}

function ArchivePolicy(props: { policy: unknown; runtimeBindingId: string; onChanged: () => void; scopes: Array<{ value: string; label: string }> }): ReactElement {
  const { message } = App.useApp();
  const account = useAccountContext().selectedAccount?.displayLabel ?? props.runtimeBindingId;
  const [form] = Form.useForm();
  const [proposal, setProposal] = useState<JsonRecord>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const record = asRecord(props.policy);
  const scopeIds = asArray(record.scopeIds).map(String);
  const scopeOptions = [...props.scopes, ...scopeIds.filter(id => !props.scopes.some(scope => scope.value === id)).map(id => ({ value: id, label: 'A Bot Profile that no longer exists' }))];
  const fields: Record<string, string> = {
    archiveAllManagedGroups: 'Capture all managed groups, overriding profile exclusions',
    archivePrivateChats: 'Capture both sides of private chats',
    communityMemberAccess: 'Let members read their groups, overriding profile restrictions',
    retentionDays: 'Message retention', scopeIds: 'Additional profiles'
  };
  function display(key: string, value: unknown) {
    if (key === 'retentionDays') return value ? `${value} days` : 'Forever';
    if (key === 'scopeIds') return asArray(value).map(id => scopeOptions.find(scope => scope.value === id)?.label ?? String(id)).join(', ') || 'None';
    return value !== false ? 'On' : 'Off';
  }
  const initial = {
    archiveAllManagedGroups: record.archiveAllManagedGroups !== false,
    archivePrivateChats: record.archivePrivateChats !== false,
    communityMemberAccess: record.communityMemberAccess !== false,
    retentionDays: typeof record.retentionDays === 'number' ? record.retentionDays : null,
    scopeIds
  } as JsonRecord;
  const changes = proposal ? Object.keys(fields).filter(key => JSON.stringify(initial[key] ?? null) !== JSON.stringify(proposal[key] ?? null)) : [];
  return (
    <Section title="What the bot keeps" description="Review account-wide access, capture and retention changes before applying them.">
      <Modal open={Boolean(proposal)} title={`Change archive policy for ${account}?`} okText="Apply changes"
        okButtonProps={{ danger: true, disabled: !changes.length }} confirmLoading={saving}
        onCancel={() => { if (!saving) { setProposal(undefined); form.resetFields(); } }}
        onOk={async () => {
          if (!proposal || saving) return;
          setSaving(true); setFailure('');
          try {
            await writeReviewedPolicy(props.runtimeBindingId, record, proposal, props.onChanged);
            setProposal(undefined); message.success('Archive settings saved.');
          } catch (error) { setFailure(errorMessage(error)); }
          finally { setSaving(false); }
        }}>
        <p>These settings affect the whole account. Shorter retention can permanently remove older messages.</p>
        {!changes.length && <p>No changes to apply.</p>}
        <ul>{changes.map(key => <li key={key}>{fields[key]} · {display(key, initial[key])} → <strong>{display(key, proposal?.[key])}</strong></li>)}</ul>
        {failure && <Alert type="error" message={failure} />}
      </Modal>
      <Form
        layout="vertical"
        form={form} disabled={saving}
        className="settings-form archive-policy-form"
        initialValues={initial}
        onFinish={values => { setFailure(''); setProposal(values); }}
      >
        <Form.Item className="schema-form-item schema-form-item-inline" name="archiveAllManagedGroups" label="Archive every managed group" valuePropName="checked"
          extra="Keeps messages from every group the bot manages, even when a Bot Profile has archiving turned off.">
          <Checkbox />
        </Form.Item>
        <Form.Item className="schema-form-item schema-form-item-inline" name="archivePrivateChats" label="Archive private chats" valuePropName="checked"
          extra="Keeps both sides of private conversations with the bot. Commands follow their own setting.">
          <Checkbox />
        </Form.Item>
        <Form.Item className="schema-form-item schema-form-item-inline" name="communityMemberAccess" label="Let community members read their groups" valuePropName="checked"
          extra="Community members can read the archives of the community's groups, even where a Bot Profile turns this off.">
          <Checkbox />
        </Form.Item>
        <Form.Item className="schema-form-item schema-form-item-inline" name="retentionDays" label="Keep messages for" rules={[{ type: 'integer', min: 1, max: 3650, message: 'Enter 1 to 3650 whole days.' }]}
          extra="Leave empty to keep messages forever. Large media follows its own, shorter rule.">
          <InputNumber min={1} max={3650} addonAfter="days" placeholder="Forever" />
        </Form.Item>
        <Form.Item className="schema-form-item schema-form-item-inline" name="scopeIds" label="Also archive these Bot Profiles"
          extra="Groups in these Bot Profiles are archived even when account-wide capture is off.">
          <StringListInput mode="multiple" allowClear placeholder="None" options={scopeOptions} optionFilterProp="label" />
        </Form.Item>
        <Button type="primary" htmlType="submit">Review changes</Button>
      </Form>
    </Section>
  );
}

function ArchiveEntryPolicy(props: { name: string; scopeId: string; policy: JsonRecord; runtimeBindingId: string; onChanged: () => void }): ReactElement {
  const { message, modal } = App.useApp();
  const { scopeId } = props;
  const [saving, setSaving] = useState(false);
  const communityAccessAllScopes = props.policy.communityMemberAccess !== false;
  const scopePolicy = asRecord(asRecord(props.policy.scopePolicies)[scopeId]);
  const communityMemberAccess = communityAccessAllScopes || scopePolicy.communityMemberAccess === true;
  const save = async (nextPolicy: JsonRecord) => {
    setSaving(true);
    try {
      await writeReviewedPolicy(props.runtimeBindingId, props.policy, nextPolicy, props.onChanged);
      message.success('Archive policy saved.');
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  const saveScopeKey = (key: string, value: unknown) => {
    const nextPolicy = { ...props.policy, scopePolicies: { ...asRecord(props.policy.scopePolicies), [scopeId]: { ...scopePolicy, [key]: value } } };
    if (['includeCommands', 'includeBotMessages', 'communityMemberAccess'].includes(key)) {
      const isAccessChange = key === 'communityMemberAccess';
      modal.confirm({
        title: `${value ? 'Enable' : 'Disable'} ${isAccessChange ? 'member access' : key === 'includeCommands' ? 'command capture' : 'bot message capture'} for ${props.name}?`,
        okText: value ? 'Enable' : 'Disable',
        content: isAccessChange
          ? 'This changes whether community members can read child-group archives for this Bot Profile when account-wide access is off.'
          : 'This changes what content is captured into the archive.',
        okButtonProps: { danger: true },
        onOk: () => save(nextPolicy)
      });
      return;
    }
    void save(nextPolicy);
  };
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {[
        { key: 'communityMemberAccess', label: 'Community member archive access', enabled: communityMemberAccess, inherited: communityAccessAllScopes },
        { key: 'includeCommands', label: 'Command capture', enabled: Boolean(scopePolicy.includeCommands) },
        { key: 'includeBotMessages', label: 'Bot message capture', enabled: Boolean(scopePolicy.includeBotMessages) }
      ].map(row => <Space wrap key={row.key}>
        <strong>{row.label}</strong><span>{row.enabled ? 'On' : 'Off'}</span>
        {row.inherited ? <Typography.Text type="secondary">Enabled by the account policy</Typography.Text> :
          <Button disabled={saving} aria-label={`Change ${row.label}`} onClick={() => saveScopeKey(row.key, !row.enabled)}>Change</Button>}
      </Space>)}
    </Space>
  );
}

function archiveCursorStack(value: unknown): string[] {
  const stack = locationStateRecord(value).archiveCursorStack;
  return Array.isArray(stack) ? stack.filter((entry): entry is string => typeof entry === 'string') : [];
}

function locationStateRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

