import { ConversationUpdates } from '../whatsapp/ConversationUpdates';
import { MessageComposer } from '../whatsapp/MessageComposer';
import { ProviderOperationsPanel } from '../whatsapp/ProviderOperationsPanel';
import { ArchiveBrowser, archiveCopy, type ArchiveAdapter, type ArchiveLanguage, type MessageMenuLoader } from '@topomare/archive-ui';
import '@topomare/archive-ui/styles.css';
import { z } from 'zod';
import type { ReactElement, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Card, DatePicker, Descriptions, Drawer, Form, Input, InputNumber, Modal, Select, Space, Statistic, Switch, Tag, Tabs, Tooltip, Typography } from 'antd';
import { CheckSquare, ChevronLeft, Download, Eye, History, RefreshCw, Search, Settings, Trash2, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { StringListInput, type StringListInputOption } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, formatCell, stringValue } from '../../components/value';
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

export function ArchivePage(props: RoutedPageProps & { loadMessageMenu?: MessageMenuLoader; conversation?: { id: string; title: string; messageCount: number; lastMessageAt: string | null } }): ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const [conversationRefresh,setConversationRefresh]=useState(0);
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
    features: { chatWideMediaPagination: true, deferredMedia: true },
    async read(body, signal) {
      if (body.op === 'catalog') return Response.json({ scopes: [{ id: runtimeBindingId, name: 'Selected bot' }], personal: { available: false } });
      if (body.op === 'chats' && props.conversation) return Response.json({ schemaVersion: 1, items: [{ ...props.conversation, kind: props.conversation.id.endsWith('@g.us') ? 'group' : 'personal', retired: false, firstMessageAt: null }], pageInfo: { nextCursor: null, hasNextPage: false } });
      const { op, selection: _selection, presentation: _presentation, ...criteria } = body;
      const params = Object.fromEntries(Object.entries({ ...criteria, runtimeBindingId, ...(op === 'media-view' ? { mediaOnly: true } : {}) })
        .map(([key, value]) => [key, typeof value === 'boolean' ? String(value) : value])) as Record<string, string | number | undefined>;
      if (op === 'export' || op === 'media') {
        const path = op === 'media' ? withQueryParams(`${mediaPath}/${encodeURIComponent(String(body.mediaId))}/download`, { runtimeBindingId })
          : withQueryParams(exportPath, { ...params, maxMessages: MAX_ARCHIVE_EXPORT_MESSAGES, overflowStrategy: 'reject' });
        const response = await fetch(path,
          { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) });
        if (response.status === 401) props.onAuthLost();
        return response;
      }
      if(op === 'message') {
        const value=await api<{bodyText:string}>(withQueryParams(`/api/v1/chat/archive/messages/${encodeURIComponent(String(body.messageId))}`,{runtimeBindingId,chatId:String(body.chatId)}),signal?{signal}:{});
        return Response.json({text:value.bodyText});
      }
      try {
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
  }), [runtimeBindingId, chatsPath, viewPath, locationPath, pageLocationPath, mediaPath, exportPath, props.onAuthLost, props.conversation?.id, props.conversation?.title, props.conversation?.messageCount, props.conversation?.lastMessageAt]);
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
  const refreshConversation=() => {
    const params=new URLSearchParams(location.search);
    ['cursor','page','messageSnapshot','mediaCursor','mediaPage','mediaSnapshot','focusMessage'].forEach(key=>params.delete(key));
    navigate({pathname:location.pathname,search:params.toString()},{replace:true,state:{}});
    setConversationRefresh(value=>value+1);
  };
  return <>
    {!management && conversationId ? <ConversationUpdates runtimeBindingId={runtimeBindingId} chatId={conversationId} refreshIntervalMs={props.page.refreshIntervalMs ?? 0} onRefresh={refreshConversation}/> : null}
    {management && <Space className="full-width" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
      <Button icon={<ChevronLeft size={16} />} onClick={() => {
        const params = new URLSearchParams(location.search); ['manage', 'tab', 'cursor', 'authorWid', 'pageSize'].forEach(key => params.delete(key)); onNavigate(params);
      }}>{text.back}</Button>
      <Select aria-label="Language / Idioma" value={language} onChange={setLanguage} options={[{ value: 'pt', label: 'Português' }, { value: 'en', label: 'English' }]} />
    </Space>}
    {management ? <ArchiveManagementPage {...props} /> : <ArchiveBrowser key={`${runtimeBindingId}:${conversationRefresh}`} adapter={adapter} language={language} loadMessageMenu={props.loadMessageMenu} hideContext locationSearch={location.search} pageState={locationStateRecord(location.state)} onNavigate={onNavigate}
      actions={!props.conversation ? <><Select aria-label="Language / Idioma" style={{ minWidth: 100 }} value={language} onChange={setLanguage} options={[{ value: 'pt', label: 'Português' }, { value: 'en', label: 'English' }]} /><Tooltip title={text.manage}><Button aria-label={text.manage} icon={<Settings size={16} />} onClick={() => { const params = new URLSearchParams(location.search); params.set('manage', 'archive'); params.delete('tab'); onNavigate(params); }} /></Tooltip></> : undefined}
      {...(!props.conversation ? { onInspect: (chat: {id:string}, filters: Record<string,string>) => { const params = new URLSearchParams(location.search); params.set('manage', 'inspect'); params.set('tab', 'transcript'); params.set('chatId', chat.id); for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value); params.delete('cursor'); onNavigate(params); } } : {})}
    />}
    {!props.conversation && !management && conversationId ? <Space direction="vertical" size="large" className="full-width" style={{marginTop:20}}>
      <MessageComposer key={`${runtimeBindingId}:${conversationId}`} runtimeBindingId={runtimeBindingId} chatId={conversationId} label={chatLabels[`${runtimeBindingId}:${conversationId}`] ?? conversationId} />
      <Card title="WhatsApp conversation actions"><ProviderOperationsPanel runtimeBindingId={runtimeBindingId} chatId={conversationId} target="chat" /></Card>
    </Space> : null}
  </>;
}

function ArchiveManagementPage(props: RoutedPageProps): ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const currentUrlState = useMemo(() => archiveUrlState(location.search), [location.search]);
  const [draftFilters, setDraftFilters] = useState<ArchiveFilters>(currentUrlState.filters);
  const [appliedFilters, setAppliedFilters] = useState<ArchiveFilters>(currentUrlState.filters);
  const [selectedHistoryChatIds, setSelectedHistoryChatIds] = useState<string[]>([]);
  const [historyReplayOptions, setHistoryReplayOptions] = useState<HistoryReplayOptions>({ limit: 500, since: '', until: '' });
  const [historyReplayRunning, setHistoryReplayRunning] = useState(false);
  const [chatSort, setChatSort] = useState<ArchiveChatSort>(DEFAULT_ARCHIVE_CHAT_SORT);
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const previousRuntimeBindingIdRef = useRef(runtimeBindingId);
  const runtimeBindingChanged = archiveRuntimeBindingChanged(previousRuntimeBindingIdRef.current, runtimeBindingId);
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
  const rendererOptions = asRecord(props.page.rendererOptions);
  const transcriptApiPath = stringValue(rendererOptions.transcriptApiPath, '/api/v1/chat/archive/messages');
  const exportApiPath = normalizeArchiveExportApiPath(rendererOptions.exportApiPath);
  const transcriptPath = runtimeBindingId && !runtimeBindingChanged && currentUrlState.tab === 'transcript'
    && (currentUrlState.filters.chatId || currentUrlState.filters.query)
    ? withQueryParams(transcriptApiPath, {
        runtimeBindingId,
        chatId: currentUrlState.filters.chatId,
        query: currentUrlState.filters.query,
        authorWid: currentUrlState.filters.authorWid,
        since: currentUrlState.filters.since,
        until: currentUrlState.filters.until,
        pageSize: currentUrlState.filters.pageSize,
        cursor: currentUrlState.cursor
      })
    : null;
  // Transcript pages are snapshot-backed. Routine page refreshes must not move the operator
  // to a different set of messages; the explicit refresh control starts a fresh newest snapshot.
  const transcript = useOptionalPageData<ChatArchiveMessagePage>(transcriptPath, 0, props.onAuthLost);
  const historyConversations = useMemo(
    () => archiveHistoryCandidates(archive.data?.historyCandidates, groupTree.data),
    [archive.data, groupTree.data]
  );
  const archiveActions = useOperatorActionRunner(() => {
    archive.reload();
  }, runtimeBindingId);
  const [selectedMessage, setSelectedMessage] = useState<unknown | null>(null);
  const selectedMessageRecord = asRecord(selectedMessage);
  const selectedSearchDocumentId = stringValue(selectedMessageRecord.searchDocumentId);
  const selectedMessageChatId = stringValue(selectedMessageRecord.chatId, appliedFilters.chatId);
  const transcriptDetailApiPath = stringValue(
    rendererOptions.transcriptDetailApiPath,
    '/api/v1/chat/archive/messages/:searchDocumentId'
  );
  const messageDetailPath = runtimeBindingId && !runtimeBindingChanged && selectedSearchDocumentId && selectedMessageChatId
    ? withQueryParams(
        transcriptDetailApiPath.replace(':searchDocumentId', encodeURIComponent(selectedSearchDocumentId)),
        { runtimeBindingId, chatId: selectedMessageChatId }
      )
    : null;
  const messageDetail = useOptionalPageData<unknown>(messageDetailPath, 0, props.onAuthLost);

  const navigateArchive = (
    next: ArchiveUrlState,
    options: { cursorStack?: string[]; replace?: boolean } = {}
  ): void => {
    const params = archiveSearchParams(location.search, next);
    const search = params.toString();
    const currentState = locationStateRecord(location.state);
    navigate({
      pathname: location.pathname,
      search: search ? `?${search}` : '',
      hash: location.hash
    }, {
      ...(options.replace !== undefined ? { replace: options.replace } : {}),
      state: {
        ...currentState,
        archiveCursorStack: options.cursorStack ?? archiveCursorStack(location.state)
      }
    });
  };
  const applyFilters = (nextFilters: ArchiveFilters = draftFilters): void => {
    const nextState: ArchiveUrlState = { tab: 'transcript', filters: nextFilters, cursor: '' };
    const nextSearch = archiveSearchParams(location.search, nextState).toString();
    if (
      sameArchiveFilters(appliedFilters, nextFilters) &&
      currentUrlState.tab === 'transcript' &&
      !currentUrlState.cursor &&
      nextSearch === new URLSearchParams(location.search).toString()
    ) {
      transcript.reload();
      return;
    }
    setDraftFilters(nextFilters);
    setAppliedFilters(nextFilters);
    navigateArchive(nextState, { cursorStack: [] });
  };
  const clearFilters = (): void => {
    setDraftFilters(DEFAULT_ARCHIVE_FILTERS);
    setAppliedFilters(DEFAULT_ARCHIVE_FILTERS);
    navigateArchive({ tab: 'transcript', filters: DEFAULT_ARCHIVE_FILTERS, cursor: '' }, { cursorStack: [] });
  };

  useEffect(() => {
    setDraftFilters(currentUrlState.filters);
    setAppliedFilters(currentUrlState.filters);
    setSelectedMessage(null);
  }, [currentUrlState]);

  useEffect(() => {
    const previousRuntimeBindingId = previousRuntimeBindingIdRef.current;
    if (!archiveRuntimeBindingChanged(previousRuntimeBindingId, runtimeBindingId)) {
      previousRuntimeBindingIdRef.current = runtimeBindingId;
      return;
    }

    const nextUrlState = archiveUrlStateAfterRuntimeChange(currentUrlState);
    setDraftFilters(nextUrlState.filters);
    setAppliedFilters(nextUrlState.filters);
    setSelectedMessage(null);
    if (
      sameArchiveFilters(currentUrlState.filters, nextUrlState.filters) &&
      !currentUrlState.cursor &&
      archiveCursorStack(location.state).length === 0
    ) {
      previousRuntimeBindingIdRef.current = runtimeBindingId;
      return;
    }
    navigateArchive(nextUrlState, { cursorStack: [], replace: true });
  }, [currentUrlState, runtimeBindingId]);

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
        const sections = groupTree.data
          ? sortArchiveChatSections(archiveChatSections(groupTree.data, chats), chatSort)
          : [];
        const chatOptions = archiveChatSelectOptions(sections);
        return (
          <>
            <Tabs
              activeKey={currentUrlState.tab}
              onChange={(key) => navigateArchive({
                tab: archiveTabKey(key),
                filters: appliedFilters,
                cursor: currentUrlState.cursor
              })}
              items={[
                {
                  key: 'conversations',
                  label: 'Overview & history',
                  children: (
                    <Space direction="vertical" size="large" className="full-width">
                      <ArchiveSummary data={data} />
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
                      <Card
                        title="Archived Chats"
                        extra={(
                          <Select
                            aria-label="Sort archived chats"
                            value={chatSort}
                            options={ARCHIVE_CHAT_SORT_OPTIONS}
                            style={{ minWidth: 230 }}
                            onChange={setChatSort}
                          />
                        )}
                      >
                        <ArchiveChatGroups
                          sections={sections}
                          hierarchyLoading={groupTree.loading}
                          hierarchyError={groupTree.error}
                          filters={appliedFilters}
                          runtimeBindingId={runtimeBindingId}
                          exportApiPath={exportApiPath}
                          onDeleted={archive.reload}
                          onSelectChat={(chatId) => {
                            const nextFilters = { ...DEFAULT_ARCHIVE_FILTERS, chatId };
                            applyFilters(nextFilters);
                          }}
                        />
                      </Card>
                    </Space>
                  )
                },
                {
                  key: 'transcript',
                  label: 'Transcript',
                  children: (
                    <ArchiveTranscriptWorkbench
                      chatOptions={chatOptions}
                      filters={draftFilters}
                      appliedFilters={appliedFilters}
                      cursor={currentUrlState.cursor}
                      cursorDepth={archiveCursorStack(location.state).length}
                      page={transcript}
                      runtimeBindingId={runtimeBindingId}
                      setFilters={setDraftFilters}
                      onApply={() => applyFilters()}
                      onClear={clearFilters}
                      onInspect={setSelectedMessage}
                      onLoadEarlier={(cursor) => navigateArchive({
                        tab: 'transcript',
                        filters: appliedFilters,
                        cursor
                      }, {
                        cursorStack: [...archiveCursorStack(location.state), currentUrlState.cursor]
                      })}
                      onLoadNewer={(cursor) => {
                        const cursorStack = archiveCursorStack(location.state);
                        const stackedCursor = cursorStack.at(-1);
                        navigateArchive({
                          tab: 'transcript',
                          filters: appliedFilters,
                          cursor: stackedCursor !== undefined ? stackedCursor : cursor
                        }, {
                          cursorStack: cursorStack.slice(0, -1)
                        });
                      }}
                      onRefresh={() => {
                        if (currentUrlState.cursor) {
                          navigateArchive({ tab: 'transcript', filters: appliedFilters, cursor: '' }, { cursorStack: [] });
                          return;
                        }
                        transcript.reload();
                      }}
                    />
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
              <AsyncBoundary state={messageDetail}>
                {(detail) => (
                  <Space direction="vertical" size="large" className="full-width">
                    <MessageBodyDetail message={detail} />
                    <ArchiveObjectView message={detail} />
                    <MessageMediaLinks message={detail} runtimeBindingId={runtimeBindingId} />
                    <ResourceView value={detail} />
                  </Space>
                )}
              </AsyncBoundary>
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
  const crossChatSearch = !props.filters.chatId;
  return (
    <Card title="Transcript filters">
      <Space wrap className="archive-transcript-filters">
        <Input.Search
          placeholder={crossChatSearch ? 'Search all conversations' : 'Search this conversation'}
          value={props.filters.query}
          onChange={(event) => props.setFilters((current) => ({ ...current, query: event.target.value }))}
          onSearch={props.onSearch}
        />
        <Select
          allowClear
          showSearch
          placeholder="Choose a conversation"
          style={{ minWidth: 260 }}
          value={props.filters.chatId || undefined}
          options={props.chatOptions}
          optionFilterProp="label"
          onChange={(value) => props.setFilters((current) => ({ ...current, chatId: value ?? '' }))}
        />
        <Input placeholder="Author WID" value={props.filters.authorWid} onChange={(event) => props.setFilters((current) => ({ ...current, authorWid: event.target.value }))} />
        <InputNumber min={1} max={100} value={Number(props.filters.pageSize || 50)} onChange={(value) => props.setFilters((current) => ({ ...current, pageSize: value ? String(value) : '' }))} addonAfter="per page" />
        <Input
          aria-label="Archive since date"
          type="date"
          value={archiveDateInputValue(props.filters.since)}
          onChange={(event) => props.setFilters((current) => ({ ...current, since: event.target.value }))}
        />
        <Input
          aria-label="Archive until date"
          type="date"
          value={archiveDateInputValue(props.filters.until)}
          onChange={(event) => props.setFilters((current) => ({ ...current, until: event.target.value }))}
        />
        <Button
          type="primary"
          icon={<Search size={15} />}
          disabled={crossChatSearch && !props.filters.query.trim()}
          onClick={props.onSearch}
        >
          {crossChatSearch ? 'Search all conversations' : 'Open transcript'}
        </Button>
        <Button onClick={props.onClear}>Clear</Button>
      </Space>
    </Card>
  );
}

function ArchiveTranscriptWorkbench(props: {
  chatOptions: Array<{ value: string; label: string }>;
  filters: ArchiveFilters;
  appliedFilters: ArchiveFilters;
  cursor: string;
  cursorDepth: number;
  page: AsyncState<ChatArchiveMessagePage>;
  runtimeBindingId: string;
  setFilters: (updater: (current: ArchiveFilters) => ArchiveFilters) => void;
  onApply: () => void;
  onClear: () => void;
  onInspect: (message: unknown) => void;
  onLoadEarlier: (cursor: string) => void;
  onLoadNewer: (cursor: string) => void;
  onRefresh: () => void;
}): ReactElement {
  const selectedChat = props.chatOptions.find((option) => option.value === props.appliedFilters.chatId);
  const crossChatSearch = !props.appliedFilters.chatId && Boolean(props.appliedFilters.query.trim());
  return (
    <Space direction="vertical" size="large" className="full-width">
      <ArchiveSearchCard
        chatOptions={props.chatOptions}
        filters={props.filters}
        setFilters={props.setFilters}
        onSearch={props.onApply}
        onClear={props.onClear}
      />
      {!props.appliedFilters.chatId ? (
        crossChatSearch ? (
          <ArchiveMessagePage
            title={`Search results for “${props.appliedFilters.query}”`}
            crossChat
            {...props}
          />
        ) : (
          <Alert
            type="info"
            showIcon
            message="Choose a conversation or search across all conversations."
            description="Messages are loaded in bounded pages; browsing or searching does not truncate the stored archive."
          />
        )
      ) : (
        <ArchiveMessagePage
          title={selectedChat?.label ?? props.appliedFilters.chatId}
          crossChat={false}
          {...props}
        />
      )}
    </Space>
  );
}

function ArchiveMessagePage(props: {
  title: string;
  crossChat: boolean;
  appliedFilters: ArchiveFilters;
  cursor: string;
  cursorDepth: number;
  page: AsyncState<ChatArchiveMessagePage>;
  runtimeBindingId: string;
  onInspect: (message: unknown) => void;
  onLoadEarlier: (cursor: string) => void;
  onLoadNewer: (cursor: string) => void;
  onRefresh: () => void;
}): ReactElement {
  return (
    <AsyncBoundary state={props.page}>
          {(page) => {
            const pageInfo = asRecord(page.pageInfo);
            const nextCursor = stringValue(pageInfo.nextCursor);
            const previousCursor = stringValue(pageInfo.previousCursor);
            const rows = chronologicalArchiveMessages(page.items);
            const total = numberOrNull(pageInfo.total);
            return (
              <Card
                title={props.title}
                extra={(
                  <Button size="small" icon={<RefreshCw size={15} />} onClick={props.onRefresh}>
                    Refresh page
                  </Button>
                )}
              >
                <Space direction="vertical" size="middle" className="full-width">
                  <div className="archive-transcript-heading">
                    <Space wrap>
                      <Tag>{Number(pageInfo.returnedCount ?? rows.length)} messages</Tag>
                      {total !== null ? <Tag>{total} matching total</Tag> : null}
                      {props.cursor ? <Tag>{props.cursorDepth > 0 ? `Older page ${props.cursorDepth + 1}` : 'Older page'}</Tag> : <Tag>Newest page</Tag>}
                    </Space>
                    <div className="archive-transcript-snapshot">
                      <Typography.Text type="secondary">
                        Browsing snapshot started {formatCell(pageInfo.asOf)} · displayed oldest to newest
                      </Typography.Text>
                      <Typography.Text type="secondary">
                        New rows and ordering are held stable; later redaction or content enrichment can still change which messages match.
                      </Typography.Text>
                    </div>
                  </div>
                  <ArchiveTranscriptPager
                    cursor={props.cursor}
                    cursorDepth={props.cursorDepth}
                    hasNextPage={pageInfo.hasNextPage === true}
                    nextCursor={nextCursor}
                    hasPreviousPage={pageInfo.hasPreviousPage === true}
                    previousCursor={previousCursor}
                    onLoadEarlier={props.onLoadEarlier}
                    onLoadNewer={props.onLoadNewer}
                  />
                  {pageInfo.byteLimitReached === true ? (
                    <Alert
                      type="info"
                      showIcon
                      message="This page stopped at the safe response-size limit."
                      description="Load earlier to continue; no stored archive messages were truncated or removed."
                    />
                  ) : null}
                  {rows.length > 0 ? (
                    <div className="archive-transcript-list">
                      {rows.map((message, index) => (
                        <ArchiveTranscriptMessage
                          key={archiveMessageKey(message, index)}
                          message={message}
                          showConversation={props.crossChat}
                          runtimeBindingId={props.runtimeBindingId}
                          onInspect={() => props.onInspect(message)}
                        />
                      ))}
                    </div>
                  ) : (
                    <Typography.Text type="secondary">No archived messages match these filters.</Typography.Text>
                  )}
                  {rows.length > 0 ? (
                    <ArchiveTranscriptPager
                      cursor={props.cursor}
                      cursorDepth={props.cursorDepth}
                      hasNextPage={pageInfo.hasNextPage === true}
                      nextCursor={nextCursor}
                      hasPreviousPage={pageInfo.hasPreviousPage === true}
                      previousCursor={previousCursor}
                      onLoadEarlier={props.onLoadEarlier}
                      onLoadNewer={props.onLoadNewer}
                    />
                  ) : null}
                </Space>
              </Card>
            );
          }}
    </AsyncBoundary>
  );
}

function ArchiveTranscriptPager(props: {
  cursor: string;
  cursorDepth: number;
  hasNextPage: boolean;
  nextCursor: string;
  hasPreviousPage: boolean;
  previousCursor: string;
  onLoadEarlier: (cursor: string) => void;
  onLoadNewer: (cursor: string) => void;
}): ReactElement {
  return (
    <Space wrap className="archive-transcript-pager">
      {props.cursor && props.hasPreviousPage && props.previousCursor ? (
        <Button icon={<ChevronLeft size={15} />} onClick={() => props.onLoadNewer(props.previousCursor)}>Newer page</Button>
      ) : null}
      <Button
        disabled={!props.hasNextPage || !props.nextCursor}
        icon={<History size={15} />}
        onClick={() => props.onLoadEarlier(props.nextCursor)}
      >
        Load earlier
      </Button>
      {props.cursorDepth > 0 ? (
        <Typography.Text type="secondary">Browser Back also returns to the newer page.</Typography.Text>
      ) : null}
    </Space>
  );
}

function ArchiveTranscriptMessage(props: {
  message: unknown;
  showConversation: boolean;
  runtimeBindingId: string;
  onInspect: () => void;
}): ReactElement {
  const message = asRecord(props.message);
  const identity = asRecord(message.authorIdentity);
  const authorWid = stringValue(message.authorWid);
  const author = stringValue(
    identity.displayName,
    message.fromMe === true ? 'Bot' : authorWid || 'Unknown participant'
  );
  const preview = archiveBodyPreview(message.bodyPreview ?? message.bodyText);
  const bodyTruncated = message.bodyTruncated === true || preview.truncated;
  const media = archiveMessageMedia(message);
  const chatId = stringValue(message.chatId);
  const chatDisplayName = stringValue(message.chatDisplayName, chatId || 'Unknown conversation');
  return (
    <article className={`archive-transcript-message${message.fromMe === true ? ' archive-transcript-message-outbound' : ''}`}>
      {props.showConversation ? (
        <div className="archive-transcript-conversation">
          <Typography.Text strong>{chatDisplayName}</Typography.Text>
          {chatId && chatDisplayName !== chatId ? <Typography.Text type="secondary" copyable>{chatId}</Typography.Text> : null}
        </div>
      ) : null}
      <div className="archive-transcript-message-heading">
        <div className="archive-transcript-author">
          <Space wrap size={6}>
            <Typography.Text strong>{author}</Typography.Text>
            <Tag>{stringValue(message.messageType, 'message')}</Tag>
            {message.fromMe === true ? <Tag color="blue">Sent by bot</Tag> : null}
          </Space>
          {authorWid && author !== authorWid ? <Typography.Text type="secondary" copyable>{authorWid}</Typography.Text> : null}
        </div>
        <Typography.Text type="secondary">{formatCell(message.timestamp)}</Typography.Text>
      </div>
      {preview.text ? (
        <Typography.Paragraph className="archive-transcript-body">{preview.text}</Typography.Paragraph>
      ) : (
        <Typography.Text type="secondary">No text body</Typography.Text>
      )}
      {media.length > 0 ? (
        <ArchiveMessageMediaMetadata media={media} runtimeBindingId={props.runtimeBindingId} compact />
      ) : null}
      <Button size="small" type="text" icon={<Eye size={15} />} onClick={props.onInspect}>
        {bodyTruncated ? 'Show complete message' : 'Message details'}
      </Button>
    </article>
  );
}

function MessageBodyDetail(props: { message: unknown | null }): ReactElement | null {
  const bodyText = stringValue(asRecord(props.message).bodyText);
  if (!bodyText) {
    return null;
  }
  return (
    <Card title="Complete message">
      <Typography.Paragraph className="archive-message-full-body" copyable>{bodyText}</Typography.Paragraph>
    </Card>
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
  filters: ArchiveFilters;
  runtimeBindingId: string;
  exportApiPath: string | null;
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
          exportApiPath={props.exportApiPath}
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
  exportApiPath: string | null;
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
              exportApiPath={props.exportApiPath}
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
              exportApiPath={props.exportApiPath}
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

function ArchiveChatCard(props: {
  entry: ArchiveChatEntry;
  filters: ArchiveFilters;
  runtimeBindingId: string;
  exportApiPath: string | null;
  onDeleted: () => void;
  onSelectChat: (chatId: string) => void;
}): ReactElement {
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
          <Button size="small" type="text" icon={<Eye size={15} />} onClick={() => props.onSelectChat(chatId)}>View transcript</Button>
          {props.exportApiPath ? (
            <ArchiveExportButtons
              chatId={chatId}
              filters={props.filters}
              runtimeBindingId={props.runtimeBindingId}
              exportApiPath={props.exportApiPath}
            />
          ) : null}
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
      <Button
        aria-label="Open rich HTML archive"
        size="small"
        type="text"
        href={richHtmlUrl}
        target="_blank"
        rel="noopener noreferrer"
        icon={<Eye size={15} />}
      >
        Open rich HTML
      </Button>
      <Button
        aria-label="Download chat archive"
        size="small"
        type="text"
        icon={<Download size={15} />}
        onClick={() => setOpen(true)}
      />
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
  const mediaRows = archiveMessageMedia(record);
  if (!mediaRows.length) return null;
  return (
    <Card title="Media">
      <ArchiveMessageMediaMetadata media={mediaRows} runtimeBindingId={props.runtimeBindingId} />
    </Card>
  );
}

function ArchiveMessageMediaMetadata(props: {
  media: Record<string, unknown>[];
  runtimeBindingId: string;
  compact?: boolean;
}): ReactElement {
  return (
    <Space direction="vertical" size="small" className="full-width archive-message-media-list">
      {props.media.map((media, index) => {
        const mediaId = stringValue(media.mediaId ?? media.id);
        const filename = stringValue(media.filename ?? media.name ?? mediaId, `Attachment ${index + 1}`);
        const mimeType = stringValue(media.mimeType, 'unknown type');
        const sizeBytes = numberOrNull(media.sizeBytes);
        const hasBinary = media.hasBinary !== false;
        return (
          <div className="archive-message-media" key={mediaId || `${filename}-${index}`}>
            <div className="archive-message-media-label">
              <Typography.Text>{filename}</Typography.Text>
              <Typography.Text type="secondary">
                {[mimeType, sizeBytes === null ? '' : formatArchiveBytes(sizeBytes)].filter(Boolean).join(' · ')}
                {media.expiresAt ? ` · retained until ${formatCell(media.expiresAt)}` : ''}
              </Typography.Text>
            </div>
            {hasBinary && mediaId ? (
              <Button
                size={props.compact ? 'small' : 'middle'}
                href={withQueryParams(`/api/v1/chat/archive/media/${encodeURIComponent(mediaId)}/download`, {
                  runtimeBindingId: props.runtimeBindingId
                })}
                icon={<Download size={15} />}
              >
                Download
              </Button>
            ) : (
              <Tag>Metadata only</Tag>
            )}
          </div>
        );
      })}
    </Space>
  );
}

function archiveMessageMedia(message: Record<string, unknown>): Record<string, unknown>[] {
  return [
    ...asArray(message.media),
    ...asArray(message.mediaItems),
    ...(message.mediaId ? [{ mediaId: message.mediaId, filename: message.mediaFilename }] : [])
  ].map(asRecord);
}

function chronologicalArchiveMessages(items: unknown[]): Record<string, unknown>[] {
  return items.map(asRecord).sort((left, right) => {
    const timestampOrder = archiveTimestamp(left.timestamp) - archiveTimestamp(right.timestamp);
    if (timestampOrder !== 0) {
      return timestampOrder;
    }
    return archiveMessageKey(left, 0).localeCompare(archiveMessageKey(right, 0));
  });
}

function archiveTimestamp(value: unknown): number {
  const timestamp = Date.parse(stringValue(value));
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function archiveMessageKey(message: unknown, index: number): string {
  const record = asRecord(message);
  return stringValue(
    record.searchDocumentId ?? record.waMessageId ?? record.waMsgId,
    `${stringValue(record.timestamp)}-${index}`
  );
}

function formatArchiveBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function numberOrNull(value: unknown): number | null {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function archiveCursorStack(value: unknown): string[] {
  const stack = locationStateRecord(value).archiveCursorStack;
  return Array.isArray(stack) ? stack.filter((entry): entry is string => typeof entry === 'string') : [];
}

function locationStateRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function archiveTabKey(value: string): ArchiveTab {
  return value === 'transcript' || value === 'policy' ? value : 'conversations';
}
