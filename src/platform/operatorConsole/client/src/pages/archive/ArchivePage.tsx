import { usePendingTranscript } from './usePendingTranscript';
import type { PendingTranscript } from '../whatsapp/usePendingSends';
import { enableComposerFileBridge } from '../whatsapp/composerFiles';
import { decorateOpeningUnread, type OpeningUnread } from '../whatsapp/openingUnread';
import { Field } from "#ui";
import { MessageComposer } from '../whatsapp/MessageComposer';
import { ProviderOperationsPanel } from '../whatsapp/ProviderOperationsPanel';
import { createArrivalSignal, type ArrivalSignal } from '../whatsapp/arrivalSignal';
import { useChatEvents } from '../whatsapp/useChatEvents';
import { useArchiveDelivery } from './useArchiveDelivery';
import { createPortal } from 'react-dom';
import { ArchiveBrowser, type ArchivePresentation, type ArchiveAdapter, type ArchiveLanguage, type ArchiveTranscriptActions, type MessageMenuLoader } from '@topomare/archive-ui';
import '@topomare/archive-ui/styles.css';
import './archive-adwaita.css';
import { z } from 'zod';
import type { ReactElement } from 'react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Alert, Card, Form, InputNumber, ConfirmationDialog, ComboBox, Space, useAppearance } from '#ui';
import { Download } from "#ui/icons";
import { useLocation, useNavigate } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { asRecord, stringValue } from '../../components/value';
import { api, ApiError, withQueryParams } from '../../api/client';
import { archiveExportUrl, MAX_ARCHIVE_EXPORT_MESSAGES, normalizeArchiveExportApiPath } from './archiveExportUrl';
import type { ArchiveFilters } from './archiveTranscriptState';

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

// The gallery has its own cursor stack. Moving through it must never navigate the transcript.
function MediaReader({ adapter, language, colorMode, initial, presentation }: {
  adapter: ArchiveAdapter; language: ArchiveLanguage; colorMode: 'light' | 'dark';
  initial: string; presentation: ArchivePresentation;
}) {
  const [route, setRoute] = useState(() => ({ search: initial, state: {} as Record<string, unknown> }));
  return <ArchiveBrowser adapter={adapter} language={language} colorMode={colorMode} embedded hideContext
    presentation={presentation} locationSearch={route.search} pageState={route.state}
    onNavigate={(params, state) => {
      params.set('section', 'media');
      setRoute({ search: conversationReaderSearch(params.toString()), state: state ?? {} });
    }} />;
}

export function ArchivePage(props: RoutedPageProps & {
  transcriptActions?: ArchiveTranscriptActions | undefined;
  loadMessageMenu?: MessageMenuLoader | undefined;
  arrivalSignal?: ArrivalSignal;
  historyHeaderTarget?: HTMLElement | null | undefined;
  presentation?: ArchivePresentation;
  gallery?: { target: HTMLElement | null; presentation: ArchivePresentation };
  viewerBindingId?: string | undefined;
  openingUnread?: OpeningUnread | null | undefined;
  pendingTranscript?: PendingTranscript | undefined;
  conversation?: { id: string; title: string; messageCount: number; lastMessageAt: string | null };
}): ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const { resolvedTheme } = useAppearance();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const conversationId = props.conversation?.id ?? new URLSearchParams(location.search).get('chatId') ?? '';
  const frameHost = useRef<HTMLDivElement>(null);
  const navigatedArchive = useRef(false);
  const customHeader = Boolean(props.presentation);
  const readerParams = new URLSearchParams(conversationReaderSearch(location.search));
  const galleryParams = new URLSearchParams(readerParams);
  galleryParams.set('section', 'media');
  for (const key of ['focusMessage', 'cursor', 'page', 'messageSnapshot']) galleryParams.delete(key);
  if (customHeader) {
    for (const key of ['section', 'mediaCursor', 'mediaPage', 'mediaSnapshot']) readerParams.delete(key);
  }
  const readerSearch = props.conversation ? readerParams.toString() : location.search;
  const openingSearch = useRef(readerSearch);
  const openingUnread = useRef(props.openingUnread).current;
  const unreadPage = openingUnread?.archiveBindingId === runtimeBindingId ? openingUnread?.page : undefined;
  const openingDecorated = useRef(false);
  const conversation = useRef(props.conversation);
  conversation.current = props.conversation;
  // The WhatsApp page shares its composer's signal; this page's own composer uses its own.
  const ownArrivals = useMemo(createArrivalSignal, []);
  const arrivals = props.arrivalSignal ?? ownArrivals;
  useChatEvents(!props.arrivalSignal && conversationId ? runtimeBindingId ?? '' : '', hint => {
    if (hint.kind === 'receipt' || hint.kind === 'message-state' || hint.kind === 'resync') ownArrivals.notifyDelivery();
  });
  useArchiveDelivery(frameHost, arrivals, runtimeBindingId, props.viewerBindingId, conversationId,
    Boolean(props.conversation && !conversationId.endsWith('@g.us')), props.onAuthLost);
  usePendingTranscript(frameHost, props.pendingTranscript);
  const [chatLabels,setChatLabels]=useState<Record<string,string>>({});
  const [language] = useState<ArchiveLanguage>(() => navigator.language.startsWith('pt') ? 'pt' : 'en');
  const options = asRecord(props.page.rendererOptions);
  const chatsPath = stringValue(options.chatsApiPath, '/api/v1/chat/archive/chats');
  const viewPath = stringValue(options.viewApiPath, '/api/v1/chat/archive/view');
  const locationPath = stringValue(options.messageLocationApiPath, '/api/v1/chat/archive/message-location');
  const pageLocationPath = stringValue(options.pageLocationApiPath, '/api/v1/chat/archive/page-location');
  const mediaPath = stringValue(options.mediaDownloadApiPath, '/api/v1/chat/archive/media');
  const exportPath = normalizeArchiveExportApiPath(options.exportApiPath) ?? '/api/v1/chat/archive-export';
  const liveMessageMenu = Boolean(props.loadMessageMenu);
  const adapter = useMemo<ArchiveAdapter>(() => ({
    features: { chatWideMediaPagination: true, deferredMedia: true, updateIntervalMs: props.page.refreshIntervalMs ?? 0, arrivalSignal: arrivals },
    async read(body, signal) {
      if (body.op === 'catalog') return Response.json({ units: [{ id: runtimeBindingId, name: 'Selected bot' }], personal: { available: false } });
      if (body.op === 'chats' && conversation.current) return Response.json({ schemaVersion: 1, items: [{ ...conversation.current, kind: conversation.current.id.endsWith('@g.us') ? 'group' : 'personal', retired: false, firstMessageAt: null }], pageInfo: { nextCursor: null, hasNextPage: false } });
      const { op, selection: _selection, presentation: _presentation, ...criteria } = body;
      const accountView = conversation.current && !conversation.current.id.endsWith('@g.us') ? { perspective: 'account' as const } : {};
      const viewer = props.viewerBindingId && (op === 'view' || op === 'media-view' || op === 'locate-message' && conversation.current?.id.endsWith('@g.us'))
        ? { viewerBindingId: props.viewerBindingId } : {};
      const params = Object.fromEntries(Object.entries({ ...criteria, runtimeBindingId, ...accountView, ...viewer, ...(op === 'media-view' ? { mediaOnly: true } : {}) })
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
        if (op === 'view' && 'html' in parsed) {
          const liveRead = criteria.includeTimelineEvents || criteria.since || criteria.until || criteria.query;
          const onOpeningPage = !openingDecorated.current && !navigatedArchive.current && !liveRead &&
            (unreadPage?.cursor ?? undefined) === (criteria.cursor || undefined);
          if (onOpeningPage) openingDecorated.current = true;
          let html = decorateOpeningUnread(parsed.html, openingUnread, onOpeningPage, unreadPage?.messageId);
          if (liveMessageMenu) html = html.replace('<html ', '<html data-archive-live-message-menu="true" ');
          return Response.json({ ...parsed, html: conversation.current
            ? enableComposerFileBridge(html.replace('<html ', '<html data-archive-follow-latest="true" ')) : html });
        }
        if (op === 'media-view' && conversation.current && 'html' in parsed) {
          return Response.json({ ...parsed, html: enableComposerFileBridge(parsed.html) });
        }
        return Response.json(parsed);
      } catch (cause) {
        if (cause instanceof ApiError) { if (cause.status === 401) props.onAuthLost(); return Response.json({ error: cause.message }, { status: cause.status }); }
        throw cause;
      }
    }
  // Arrival metadata updates the directory, not the reader's request identity.
  // Recreating the adapter here would reload its iframe and reset reading position.
  }), [runtimeBindingId, chatsPath, viewPath, locationPath, pageLocationPath, mediaPath, exportPath, props.onAuthLost, props.conversation?.id, props.viewerBindingId, openingUnread, unreadPage, props.page.refreshIntervalMs, arrivals, liveMessageMenu]);
  const onNavigate = useCallback((params: URLSearchParams, state?: Record<string, unknown>, replace = false) => {
    navigatedArchive.current = true;
    if (props.conversation) {
      params.set('chatId', props.conversation.id);
      const current = new URLSearchParams(location.search);
      if (customHeader && current.get('section') === 'media') params.set('section', 'media');
      for (const [key, value] of current) {
        if (!READER_PARAMETERS.has(key)) params.set(key, value);
      }
    }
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
  }, [navigate, location.pathname, location.hash, location.search, location.state, props.conversation?.id, customHeader]);
  const initialSearch = new URLSearchParams(readerSearch);
  if (unreadPage?.cursor && !navigatedArchive.current && openingSearch.current === readerSearch
    && !['cursor', 'section', 'focusMessage', 'query', 'since', 'until', 'order'].some(key => initialSearch.has(key))) {
    initialSearch.set('cursor', unreadPage.cursor);
    initialSearch.set('page', String(unreadPage.page));
    initialSearch.set('messageSnapshot', unreadPage.snapshot);
  }
  if (!runtimeBindingId) return <Alert tone="info" withIcon title="Select a bot in the header to browse the archive." />;
  return <>
    <div ref={frameHost} style={{ display: 'contents' }}><ArchiveBrowser {...props.transcriptActions} key={runtimeBindingId} colorMode={resolvedTheme} adapter={adapter} language={language} loadMessageMenu={props.loadMessageMenu} presentation={props.presentation} historyHeaderTarget={props.historyHeaderTarget} hideContext embedded={Boolean(props.conversation)} locationSearch={initialSearch.toString()} pageState={locationStateRecord(location.state)} onNavigate={onNavigate}
    /></div>
    {props.gallery?.target && createPortal(<MediaReader adapter={adapter} language={language} colorMode={resolvedTheme}
      initial={galleryParams.toString()} presentation={props.gallery.presentation} />, props.gallery.target)}
    {!props.conversation && conversationId ? <Space direction="vertical" size="large" className="full-width" style={{marginTop:20}}>
      <MessageComposer key={`${runtimeBindingId}:${conversationId}`} runtimeBindingId={runtimeBindingId} chatId={conversationId} label={chatLabels[`${runtimeBindingId}:${conversationId}`] ?? conversationId} onQueued={arrivals.notify} />
      <Card title="WhatsApp conversation actions"><ProviderOperationsPanel runtimeBindingId={runtimeBindingId} chatId={conversationId} target="chat" /></Card>
    </Space> : null}
  </>;
}

export function ArchiveExportDialog(props: {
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
      <ConfirmationDialog confirm={{ label: "Download", onPress: () => {
          props.close();
          window.location.assign(exportUrl());
        }, icon: <Download size={15} /> }}
        title="Download chat archive"
        open
        onDismiss={props.close}
      >
        <Form layout="vertical">
          <Field label="Format">
            <ComboBox<ChatArchiveDownloadFormat>
              value={format}
              options={[
                { value: 'html', label: 'HTML' },
                { value: 'pdf', label: 'PDF' },
                { value: 'txt', label: 'TXT' },
                { value: 'json', label: 'JSON' }
              ]}
              onChange={setFormat}
            />
          </Field>
          <Field label="Archive coverage">
            <ComboBox<ChatArchiveDownloadMode>
              value={mode}
              options={[
                { value: 'complete', label: 'Complete archive' },
                { value: 'newest', label: 'Partial archive — keep newest' },
                { value: 'oldest', label: 'Partial archive — keep oldest' }
              ]}
              onChange={setMode}
            />
          </Field>
          {mode === 'complete' ? (
            <Alert
              tone="info"
              withIcon
              title={`Complete exports are limited to ${MAX_ARCHIVE_EXPORT_MESSAGES.toLocaleString()} messages.`}
              detail="If this archive exceeds the synchronous safety limit, the export is refused instead of silently dropping messages."
            />
          ) : (
            <Field
              label="Maximum messages"
              description={`The document and filename will identify the export as partial and disclose omitted coverage. Maximum ${MAX_ARCHIVE_EXPORT_MESSAGES.toLocaleString()}.`}
            >
              <InputNumber
                min={1}
                max={MAX_ARCHIVE_EXPORT_MESSAGES}
                precision={0}
                value={maxMessages}
                onChange={(value) => setMaxMessages(typeof value === 'number' ? value : 5_000)}
              />
            </Field>
          )}
        </Form>
      </ConfirmationDialog>
  );
}

type ChatArchiveDownloadFormat = 'html' | 'pdf' | 'txt' | 'json';
type ChatArchiveDownloadMode = 'complete' | 'newest' | 'oldest';

function archiveExportOverflowStrategy(mode: ChatArchiveDownloadMode): 'reject' | 'truncate_oldest' | 'truncate_newest' {
  if (mode === 'newest') return 'truncate_oldest';
  if (mode === 'oldest') return 'truncate_newest';
  return 'reject';
}

function locationStateRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}


const READER_PARAMETERS = new Set([
  'chatId', 'section', 'cursor', 'page', 'messageSnapshot', 'focusMessage',
  'mediaCursor', 'mediaPage', 'mediaSnapshot', 'since', 'until', 'order'
]);

export function conversationReaderSearch(search: string): string {
  const params = new URLSearchParams(search);
  return new URLSearchParams([...params].filter(([key, value]) => READER_PARAMETERS.has(key)
    && (key !== 'section' || value === 'media'))).toString();
}
