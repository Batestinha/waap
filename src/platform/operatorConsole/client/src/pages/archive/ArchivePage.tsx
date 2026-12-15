import { ProfilePicker } from '../../components/ProfilePicker';
import { useAccountContext } from '../../app/AccountContext';
import { MessageComposer } from '../whatsapp/MessageComposer';
import { ProviderOperationsPanel } from '../whatsapp/ProviderOperationsPanel';
import { createArrivalSignal, type ArrivalSignal } from '../whatsapp/arrivalSignal';
import { ArchiveBrowser, ConversationAvatar, archiveCopy, type ArchiveAdapter, type ArchiveLanguage, type MessageMenuLoader } from '@topomare/archive-ui';
import '@topomare/archive-ui/styles.css';
import './archive-adwaita.css';
import { z } from 'zod';
import type { ReactElement, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdwaitaBanner, AdwaitaStatusPage, Alert, App, Button, Card, Checkbox, DatePicker, Descriptions, DirectoryItem, DirectorySection, Drawer, Dropdown, Form, Input, InputNumber, ListDetail, Modal, Select, Skeleton, SkinLabel, Space, Statistic, Switch, Tag, Tabs, Tooltip, Typography, WorkspaceCollection, WorkspaceFilterChips, useSkin, type MenuItem } from '@m3/ui';
import { ArrowLeft, Check, CheckSquare, ChevronRight, ChevronsUpDown, Download, Ellipsis, ExternalLink, Eye, History, Info, MessageCircle, RefreshCw, Search, Settings, Trash2, UserRound, Users, X } from 'lucide-react';
import { EmptyState, EntityRow, Section, SettingRow } from '../../components/modern';
import { HeaderSlot, PageStatus, useHeaderSlot } from '../../layout/HeaderSlots';
import { PageSearch } from '../../components/PageSearch';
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
  archiveDirectoryGroups,
  archiveChatSelectOptions,
  type ArchiveChatSort,
  type ArchiveChatEntry,
  compareArchiveEntriesBy,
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
  { value: 'last-message-desc', label: 'Recently updated' },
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

export function ArchivePage(props: RoutedPageProps & { loadMessageMenu?: MessageMenuLoader; arrivalSignal?: ArrivalSignal; historyHeaderTarget?: HTMLElement | null | undefined; conversation?: { id: string; title: string; messageCount: number; lastMessageAt: string | null } }): ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const { resolvedTheme, skin } = useSkin();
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
  if (!runtimeBindingId) return <Alert type="info" showIcon message="Select a bot in the header to browse the archive." />;
  const conversationId = new URLSearchParams(location.search).get('chatId') ?? '';
  const management = !props.conversation && (options.management === true || new URLSearchParams(location.search).has('manage') || new URLSearchParams(location.search).get('tab') === 'policy');
  return <>
    {management ? <ArchiveManagementPage {...props} language={language} onLanguageChange={setLanguage}
      onBack={options.management === true ? undefined : () => {
        const params = new URLSearchParams(location.search);
        for (const key of ['manage', 'tab', 'cursor', 'authorWid', 'pageSize']) params.delete(key);
        onNavigate(params);
      }} /> : <ArchiveBrowser key={runtimeBindingId} colorMode={resolvedTheme} skin={skin} adapter={adapter} language={language} loadMessageMenu={props.loadMessageMenu} historyHeaderTarget={props.historyHeaderTarget} hideContext embedded={Boolean(props.conversation)} locationSearch={location.search} pageState={locationStateRecord(location.state)} onNavigate={onNavigate}
      actions={!props.conversation ? <><Select aria-label="Language / Idioma" style={{ minWidth: 100 }} value={language} onChange={setLanguage} options={[{ value: 'pt', label: 'Português' }, { value: 'en', label: 'English' }]} /><Tooltip title={text.manage}><Button aria-label={text.manage} icon={<Settings size={16} />} onClick={() => { const params = new URLSearchParams(location.search); params.set('manage', 'archive'); params.delete('tab'); onNavigate(params); }} /></Tooltip></> : undefined}
      {...(!props.conversation ? { onInspect: (chat: {id:string}, filters: Record<string,string>) => { const params = new URLSearchParams(location.search); params.set('manage', 'inspect'); params.set('tab', 'transcript'); params.set('chatId', chat.id); for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value); params.delete('cursor'); onNavigate(params); } } : {})}
    />}
    {!props.conversation && !management && conversationId ? <Space direction="vertical" size="large" className="full-width" style={{marginTop:20}}>
      <MessageComposer key={`${runtimeBindingId}:${conversationId}`} runtimeBindingId={runtimeBindingId} chatId={conversationId} label={chatLabels[`${runtimeBindingId}:${conversationId}`] ?? conversationId} onQueued={arrivals.notify} />
      <Card title="WhatsApp conversation actions"><ProviderOperationsPanel runtimeBindingId={runtimeBindingId} chatId={conversationId} target="chat" /></Card>
    </Space> : null}
  </>;
}

function ArchiveManagementPage(props: RoutedPageProps & { language: ArchiveLanguage; onLanguageChange: (language: ArchiveLanguage) => void; onBack?: (() => void) | undefined }): ReactElement {
  const { skin } = useSkin();
  const desktopStatus = useHeaderSlot('status');
  const split = Boolean(useHeaderSlot('search'));
  const bannerSlot = useHeaderSlot('banner');
  const [selectedArchiveId, setSelectedArchiveId] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [downloadChatId, setDownloadChatId] = useState('');
  const pt = props.language === 'pt';
  const breeze = skin === 'breeze';
  const adwaita = skin === 'adwaita';
  const [historyOpen, setHistoryOpen] = useState(false);
  const [replayChat, setReplayChat] = useState<ArchiveChatEntry | null>(null);
  const [stateFilter, setStateFilter] = useState<'active' | 'former' | null>(null);
  const [selectedHistoryChatIds, setSelectedHistoryChatIds] = useState<string[]>([]);
  const [historyReplayOptions, setHistoryReplayOptions] = useState<HistoryReplayOptions>({ limit: 500, since: '', until: '' });
  const [historyReplayRunning, setHistoryReplayRunning] = useState(false);
  const [chatSort, setChatSort] = useState<ArchiveChatSort>(DEFAULT_ARCHIVE_CHAT_SORT);
  const [chatQuery, setChatQuery] = useState('');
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
  const rendererOptions = asRecord(props.page.rendererOptions);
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
    setSelectedArchiveId('');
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
    mode: HistoryReplayMode = 'allKnownNonEmptyChats',
    alreadyConfirmed = false
  ): Promise<void> => {
    setHistoryReplayRunning(true);
    try {
      await archiveActions.runAction<ArchiveReplayResult>({
        actionId: 'chatArchive.replayNow',
        body: { ...replayRequestBody(chatIds, historyReplayOptions, mode), ...(alreadyConfirmed ? { confirm: true } : {}) },
        confirm: !alreadyConfirmed,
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
    const title = pt ? 'Escolher um bot' : 'Choose a bot';
    const description = pt ? 'Seleciona um bot no cabeçalho para gerir o seu arquivo.' : 'Select a bot in the header to manage its archive.';
    return adwaita ? <AdwaitaStatusPage icon={<History />} title={title} description={description} />
      : <Alert type="info" showIcon message="Choose a bot at the top of the page to manage what its archive keeps." />;
  }

  const refresh = () => { archive.reload(); groupTree.reload(); };
  const sortItems: MenuItem[] = ARCHIVE_CHAT_SORT_OPTIONS.map(({ value, label }) => ({
    key: value, label, icon: value === chatSort ? <Check size={16} aria-hidden /> : undefined, onClick: () => setChatSort(value),
  }));
  const languageMenu: MenuItem = { key: 'language', label: pt ? 'Idioma' : 'Language', children: (['en', 'pt'] as const).map(language => ({
    key: language, label: language === 'pt' ? 'Português' : 'English',
    icon: language === props.language ? <Check size={16} aria-hidden /> : undefined,
    onClick: () => props.onLanguageChange(language),
  })) };
  const sortMenu: MenuItem = { key: 'sort', label: pt ? 'Ordenar' : 'Sort', children: sortItems };
  const refreshMenu: MenuItem = { key: 'refresh', label: pt ? 'Atualizar' : 'Refresh', icon: <RefreshCw size={16} />, onClick: refresh };
  const historyMenu: MenuItem = { key: 'history', label: pt ? 'Carregar histórico de várias conversas' : 'Fetch older messages in multiple chats',
    icon: <History size={16} />, onClick: () => setHistoryOpen(true) };
  const stateOptions = [
    { value: 'active', label: pt ? 'Ativas' : 'Active' },
    { value: 'former', label: pt ? 'Anteriores' : 'Former' },
  ] as const;
  const stateMenu: MenuItem = { key: 'state', label: pt ? 'Mostrar' : 'Show', children: [
    { key: 'all', label: pt ? 'Todas as conversas' : 'All conversations',
      icon: stateFilter === null ? <Check size={16} aria-hidden /> : undefined, onClick: () => setStateFilter(null) },
    ...stateOptions.map(({ value, label }) => ({ key: value, label,
      icon: stateFilter === value ? <Check size={16} aria-hidden /> : undefined, onClick: () => setStateFilter(value) })),
  ] };
  const overflow: MenuItem[] = [
    ...(adwaita ? [sortMenu, stateMenu, refreshMenu] : breeze ? desktopStatus ? [] : [sortMenu] : [refreshMenu]),
    ...(exportApiPath && asArray(archive.data?.chats).length ? [{
      key: 'download-archive', label: pt ? 'Descarregar conversa…' : 'Download a conversation…',
      icon: <Download size={16} />, onClick: () => setExportOpen(true),
    }] : []),
    languageMenu,
    historyMenu,
  ];
  const exportChoices = exportOpen ? archiveDirectoryGroups(
    archiveChatSections(groupTree.data ?? {}, asArray(archive.data?.chats).map(asRecord)), chatSort,
  ).flatMap(group => [...group.active, ...group.former].map(chat => ({
    value: chat.chatId, label: chat.displayName,
  }))) : [];
  return <>
    <PageSearch query={chatQuery} onQuery={setChatQuery} label={pt ? 'Pesquisar no arquivo' : 'Search in archive'}
      actionLabel={pt ? 'Pesquisar' : 'Search'}
      actions={<>
        {props.onBack && <Button type="text" icon={<ArrowLeft size={18} />} aria-label={archiveCopy[props.language].back} onClick={props.onBack} />}
        {breeze && <Button className="archive-header-refresh" type="text" icon={<RefreshCw size={17} />} aria-label={pt ? 'Atualizar' : 'Refresh'} onClick={refresh}>{pt ? 'Atualizar' : 'Refresh'}</Button>}
        {desktopStatus && <Dropdown trigger={['click']} menu={{ items: sortItems }}>
          <Button size="small" icon={<ChevronsUpDown size={14} />} aria-label="Sort archived chats">
            {ARCHIVE_CHAT_SORT_OPTIONS.find(option => option.value === chatSort)?.label}
          </Button>
        </Dropdown>}
        <Dropdown trigger={['click']} menu={{ items: overflow }} placement="bottomRight">
          <Button type="text" icon={<Ellipsis size={20} />} aria-label={pt ? 'Opções do arquivo' : 'Archive actions'} />
        </Dropdown>
      </>}
      controls={skin === 'm3' && <WorkspaceFilterChips label={pt ? 'Filtros do arquivo' : 'Archive filters'} value={stateFilter}
        options={stateOptions}
        onChange={state => setStateFilter(current => current === state ? null : state)}>
        <Dropdown trigger={['click']} menu={{ items: sortItems }}>
          <Button size="small" icon={<ChevronsUpDown size={14} />} aria-label="Sort archived chats">
            {ARCHIVE_CHAT_SORT_OPTIONS.find(option => option.value === chatSort)?.label}
          </Button>
        </Dropdown>
      </WorkspaceFilterChips>}
    />
    <AsyncBoundary state={archive}>
      {data => {
        const chats = asArray(data.chats).map(asRecord);
        const database = asRecord(data.database);
        const total = chats.reduce((sum, chat) => sum + Number(chat.archivedMessageCount ?? chat.messageCount ?? 0), 0);
        const former = chats.filter(chat => chat.retired === true).length;
        const sections = archiveDirectoryGroups(archiveChatSections(groupTree.data ?? {}, chats), chatSort);
        const query = chatQuery.trim().toLocaleLowerCase();
        const matches = (entry: ArchiveChatEntry, title: string) => !query || `${entry.displayName} ${title}`.toLocaleLowerCase().includes(query);
        const displayed = sections.flatMap(group => {
          const active = group.active.filter(entry => matches(entry, group.title));
          const former = group.former.filter(entry => matches(entry, group.title));
          if (breeze) return [
            { key: `${group.key}:active`, title: `${pt ? 'Ativas' : 'Active'} · ${group.title}`, entries: active },
            { key: `${group.key}:former`, title: `${pt ? 'Anteriores' : 'Former'} · ${group.title}`, entries: former },
          ].filter(section => section.entries.length);
          const entries = stateFilter === 'active' ? active : stateFilter === 'former' ? former
            : [...active, ...former].sort((a, b) => compareArchiveEntriesBy(chatSort, a, b));
          return entries.length ? [{ key: group.key, title: group.title, entries }] : [];
        });
        const entries = displayed.flatMap(section => section.entries);
        const selected = split ? entries.find(entry => entry.chatId === selectedArchiveId) ?? entries[0] : undefined;
        const directory = displayed.map(section => {
          const rows = section.entries.map(entry => <ArchiveChatRow key={entry.key} entry={entry} language={props.language}
            runtimeBindingId={runtimeBindingId} exportApiPath={exportApiPath} onDeleted={archive.reload} onFetch={() => setReplayChat(entry)}
            selected={entry.chatId === selected?.chatId}
            onSelect={split ? () => setSelectedArchiveId(entry.chatId) : undefined} />);
          return <DirectorySection key={section.key} title={section.title}>
            {adwaita ? <div className="archive-adwaita-boxed-list" data-roving-list>{rows}</div> : <WorkspaceCollection>{rows}</WorkspaceCollection>}
          </DirectorySection>;
        });
        const problem = database.ok === false
          ? stringValue(database.message ?? database.error, pt ? 'Base de dados indisponível' : 'Database unavailable')
          : groupTree.error;
        const banner = adwaita && (problem || historyReplayRunning) ? <AdwaitaBanner
          action={problem ? <Button size="small" onClick={refresh}>{pt ? 'Atualizar' : 'Refresh'}</Button>
            : <Button size="small" onClick={() => setHistoryOpen(true)}>{pt ? 'Ver histórico' : 'View history'}</Button>}>
          {problem || (pt ? 'A carregar mensagens anteriores' : 'Fetching older messages')}
        </AdwaitaBanner> : problem ? <Alert banner showIcon type={database.ok === false ? 'error' : 'warning'}
          message={database.ok === false ? (pt ? 'Problema no arquivo' : 'Archive problem')
            : (pt ? 'Não foi possível carregar as conversas' : 'Could not load the conversation list')}
          description={problem}
          action={<Button size="small" onClick={refresh}>{pt ? 'Atualizar' : 'Refresh'}</Button>} /> : null;
        const emptyTitle = query || !breeze && stateFilter ? (pt ? 'Nenhuma conversa encontrada' : 'No chat matches')
          : (pt ? 'Ainda não há conversas arquivadas' : 'Nothing archived yet');
        return <div className={`m-page archive-directory-page${split ? ' archive-split' : ' m-page-narrow'}${adwaita ? ' archive-adwaita-directory' : ''}`}>
          {banner && (bannerSlot ? <HeaderSlot name="banner">{banner}</HeaderSlot> : banner)}
          {groupTree.loading && !groupTree.data && !displayed.length ? <Skeleton active paragraph={{ rows: 4 }} /> : null}
          {!displayed.length && !groupTree.loading && (adwaita
            ? <AdwaitaStatusPage icon={<History />} title={emptyTitle} />
            : <EmptyState compact icon={<History size={22} />} title={emptyTitle} />)}
          {selected ? <ListDetail selected className="archive-desktop-panes"
            list={directory}
            detail={<Section title={selected.displayName} actions={<Button href={archiveConversationHref(runtimeBindingId, selected.chatId)}
              icon={<MessageCircle size={16} />}>{pt ? 'Abrir conversa' : 'Open conversation'}</Button>}>
              <ArchiveChatFacts entry={selected} language={props.language} />
            </Section>} /> : directory}
          {database.ok !== false && <PageStatus className="archive-directory-status">
            {!desktopStatus && <>{pt ? 'Arquivo a funcionar' : 'Archive working'} · </>}
            {chats.length.toLocaleString(props.language)} {pt ? 'conversas' : 'chats'}
            {former ? ` (${former.toLocaleString(props.language)} ${pt ? 'anteriores' : 'former'})` : ''} · {total.toLocaleString(props.language)} {pt ? 'mensagens' : 'messages'}
            {desktopStatus && <> · {pt ? 'Arquivo a funcionar' : 'Archive working'}</>}
          </PageStatus>}
        </div>;
      }}
    </AsyncBoundary>
    {exportOpen && <Modal title={pt ? 'Descarregar conversa' : 'Download a conversation'} open footer={null} onCancel={() => setExportOpen(false)}>
      <Select showSearch optionFilterProp="label" aria-label="Conversation to download" placeholder="Choose a conversation"
        options={exportChoices} onChange={chatId => { setDownloadChatId(chatId); setExportOpen(false); }} />
    </Modal>}
    {downloadChatId && exportApiPath && <ArchiveExportDialog initialFormat="html" close={() => setDownloadChatId('')}
      chatId={downloadChatId} filters={DEFAULT_ARCHIVE_FILTERS} runtimeBindingId={runtimeBindingId} exportApiPath={exportApiPath} />}
    {historyOpen && <Modal title="Fetch older messages in multiple chats" open onCancel={() => setHistoryOpen(false)} width={680} footer={null}>
      <ArchiveHistoryBackfillCard groups={historyConversations} loading={groupTree.loading} error={groupTree.error}
        selectedChatIds={selectedHistoryChatIds} options={historyReplayOptions} replayResult={archiveActions.result} running={historyReplayRunning}
        onSelectionChange={setSelectedHistoryChatIds} onOptionsChange={setHistoryReplayOptions} onReloadGroups={groupTree.reload}
        onReplay={() => void replaySelectedHistory()} onReplayKnownPrivate={chatIds => void replayKnownPrivateHistory(chatIds)} />
    </Modal>}
    {replayChat && <Modal title={`Fetch older messages · ${replayChat.displayName}`} open
      onCancel={() => setReplayChat(null)} okText="Fetch messages" confirmLoading={historyReplayRunning}
      onOk={async () => {
        const target = replayChat;
        await runHistoryReplay([target.chatId], '', '', 'Older messages fetched.',
          target.kind === 'Private chat' ? 'knownPrivateChats' : 'allKnownNonEmptyChats', true);
        setReplayChat(null);
      }}>
      <p>Ask WhatsApp for older messages in this conversation.</p>
      <HistoryReplayFields options={historyReplayOptions} onChange={setHistoryReplayOptions} />
    </Modal>}
  </>;
}

function HistoryReplayFields(props: { options: HistoryReplayOptions; onChange: (options: HistoryReplayOptions) => void }) {
  const update = (patch: Partial<HistoryReplayOptions>) => props.onChange({ ...props.options, ...patch });
  return <>
    <SettingRow label="Messages to fetch per chat" help="Up to 5,000 messages in each selected conversation.">
      <InputNumber aria-label="Messages to fetch per chat" min={1} max={5000} value={props.options.limit}
        onChange={value => update({ limit: typeof value === 'number' ? value : 500 })} />
    </SettingRow>
    <SettingRow label="Date range" help="Leave empty to fetch older messages without a date filter.">
      <DatePicker.RangePicker showTime onChange={dates => update({
        since: dates?.[0]?.toDate().toISOString() ?? '', until: dates?.[1]?.toDate().toISOString() ?? '',
      })} />
    </SettingRow>
  </>;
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
  const updateSectionSelection = (sectionChatIds: string[], nextSelectedChatIds: string[]) => {
    const sectionChatIdSet = new Set(sectionChatIds);
    props.onSelectionChange([
      ...props.selectedChatIds.filter((chatId) => !sectionChatIdSet.has(chatId)),
      ...nextSelectedChatIds
    ]);
  };

  return (
    <Section
      flush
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
        </Space>
        <HistoryReplayFields options={props.options} onChange={props.onOptionsChange} />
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
          <Typography.Text type="secondary">{selected.length} of {chatIds.length} selected</Typography.Text>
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

function ArchiveChatRow(props: {
  entry: ArchiveChatEntry;
  language: ArchiveLanguage;
  onFetch: () => void;
  selected?: boolean | undefined;
  onSelect?: (() => void) | undefined;
  runtimeBindingId: string;
  exportApiPath: string | null;
  onDeleted: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const { skin } = useSkin();
  const [deleting, setDeleting] = useState(false);
  const [download, setDownload] = useState<ChatArchiveDownloadFormat | null>(null);
  const [details, setDetails] = useState(false);
  const pt = props.language === 'pt';
  const chatId = props.entry.chatId;
  const displayName = props.entry.displayName;
  const chat = props.entry.chat;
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
  const actions: MenuItem[] = [
    ...(props.exportApiPath ? [
      { key: 'html', label: pt ? 'Descarregar HTML' : 'Download HTML', icon: <Download size={16} />, onClick: () => setDownload('html') },
      { key: 'pdf', label: pt ? 'Descarregar PDF' : 'Download PDF', icon: <Download size={16} />, onClick: () => setDownload('pdf') },
      { key: 'preview', label: pt ? 'Abrir arquivo HTML' : 'Open as a web page', icon: <ExternalLink size={16} />, onClick: () => {
        if (props.exportApiPath) window.open(archiveRichHtmlUrl({ exportApiPath: props.exportApiPath, runtimeBindingId: props.runtimeBindingId, chatId }),
          '_blank', 'noopener,noreferrer');
      } },
    ] : []),
    { key: 'fetch', label: pt ? 'Carregar mensagens anteriores' : 'Fetch older messages', icon: <History size={16} />, disabled: !chatId, onClick: props.onFetch },
    { key: 'details', label: pt ? 'Detalhes' : 'Archive details', icon: <Info size={16} />, onClick: () => setDetails(true) },
    { key: 'remove', label: pt ? 'Remover histórico guardado' : 'Remove saved history', icon: <Trash2 size={16} />,
      danger: true, disabled: deleting || !chatId, onClick: deleteArchive },
  ];
  const date = new Date(lastMessageAt);
  const last = Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(pt ? 'pt-PT' : 'en-GB', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  }).format(date) : '';
  return <>
    <DirectoryItem actions={actions} roving label={pt ? `Opções de ${displayName}` : `Actions for ${displayName}`}>
      <EntityRow leading={<ConversationAvatar size={36} src={stringValue(chat.avatarDataUrl) || undefined} kind={isPrivate ? 'personal' : 'group'} label={displayName} />}
        title={displayName} selected={props.selected} onClick={props.onSelect}
        trailing={skin === 'adwaita' && !props.onSelect ? <ChevronRight size={16} aria-hidden /> : undefined}
        to={props.onSelect ? undefined : archiveConversationHref(props.runtimeBindingId, chatId)}
        subtitle={last ? `${pt ? 'Última mensagem' : 'Last message'} ${last}` : (pt ? 'Sem data da última mensagem' : 'Last message time unavailable')} />
    </DirectoryItem>
    {download && props.exportApiPath && <ArchiveExportDialog initialFormat={download} close={() => setDownload(null)}
      chatId={chatId} filters={DEFAULT_ARCHIVE_FILTERS} runtimeBindingId={props.runtimeBindingId} exportApiPath={props.exportApiPath} />}
    {details && <Modal title={displayName} open footer={null} onCancel={() => setDetails(false)}>
      <ArchiveChatFacts entry={props.entry} language={props.language} />
    </Modal>}
  </>;
}

function archiveConversationHref(runtimeBindingId: string, chatId: string) {
  return `/chats?${new URLSearchParams({ runtimeBindingId, chatId })}`;
}

function ArchiveChatFacts({ entry, language }: { entry: ArchiveChatEntry; language: ArchiveLanguage }) {
  const pt = language === 'pt';
  const count = Number(entry.chat.archivedMessageCount ?? entry.chat.messageCount ?? 0);
  return <dl className="archive-directory-facts">
    <dt>{pt ? 'Mensagens' : 'Messages'}</dt><dd>{count.toLocaleString(language)}</dd>
    <dt>{pt ? 'Perfis do bot' : 'Bot Profiles'}</dt><dd>{entry.scopes.join(', ') || (pt ? 'Nenhum' : 'None')}</dd>
  </dl>;
}

function deleteArchiveConfirmationText(entry: ArchiveChatEntry, displayName: string): string {
  const suffix = entry.kind === 'Private chat'
    ? 'Nothing is deleted from WhatsApp.'
    : 'The WhatsApp group itself is not touched.';
  return `The archived messages and media of ${displayName} are deleted from the bot's archive. ${suffix}`;
}

function ArchiveExportDialog(props: {
  initialFormat: ChatArchiveDownloadFormat;
  close: () => void;
  chatId: string;
  filters: ArchiveFilters;
  runtimeBindingId: string;
  exportApiPath: string;
}): ReactElement {
  const [format, setFormat] = useState<ChatArchiveDownloadFormat>(props.initialFormat);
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
  return (
      <Modal
        title="Download chat archive"
        open
        okText="Download"
        okButtonProps={{ icon: <Download size={15} /> }}
        onCancel={props.close}
        onOk={() => {
          props.close();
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
  );
}

type ChatArchiveDownloadFormat = 'html' | 'pdf' | 'txt' | 'json';
type ChatArchiveDownloadMode = 'complete' | 'newest' | 'oldest';

function archiveExportOverflowStrategy(mode: ChatArchiveDownloadMode): 'reject' | 'truncate_oldest' | 'truncate_newest' {
  if (mode === 'newest') return 'truncate_oldest';
  if (mode === 'oldest') return 'truncate_newest';
  return 'reject';
}

function archiveCursorStack(value: unknown): string[] {
  const stack = locationStateRecord(value).archiveCursorStack;
  return Array.isArray(stack) ? stack.filter((entry): entry is string => typeof entry === 'string') : [];
}

function locationStateRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

