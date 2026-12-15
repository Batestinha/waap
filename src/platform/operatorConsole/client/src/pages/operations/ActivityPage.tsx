import { PageStatus, useHeaderSlot } from '../../layout/HeaderSlots';
import { useSearchParams } from 'react-router-dom';
import { NativeOperationStatus } from '../groups/NativeOperationStatus';
import { redactAuditValue } from '../../../../../audit/redaction';
import { withQueryParams } from '../../api/client';
import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Dropdown, ListDetail, ListSection, Modal, Select, Skeleton, SkinLabel, Typography, WorkspaceFilterChips, useSkin } from '@m3/ui';
import { AlertTriangle, Bot, Ellipsis, History, MessageSquare, Puzzle, RefreshCw, Settings, SlidersHorizontal, Smartphone } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { errorMessage, runOperatorAction } from '../../api/client';
import { asRecord, stringValue } from '../../components/value';
import { PageSearch } from '../../components/PageSearch';
import { EmptyState, EntityRow, RowIcon, StatusLabel, TechnicalDetails, dayLabel, formatWhen, type Tone } from '../../components/modern';

/** One audit row as `audit.recent` returns it (dates arrive as ISO strings). */
export interface ActivityEvent {
  id: string;
  createdAt: string;
  action: string;
  actorWid?: string | null;
  actorDisplayName?: string | null;
  scopeId?: string | null;
  scopeName?: string | null;
  groupId?: string | null;
  groupChatId?: string | null;
  groupDisplayName?: string | null;
  targetJson?: unknown;
  metadataJson?: unknown;
}

type View = 'console' | 'bot' | 'problems';

/** `audit.recent` filters by action prefix; console changes are spread over these prefixes. */
const CONSOLE_PREFIXES = ['operator_console.', 'scope.', 'plugin.installed', 'plugin.updated', 'plugin.uninstalled', 'plugin.sideloaded', 'plugin.config', 'chat.archive', 'identity.', 'whatsapp.native_control.'];
const PER_PREFIX = 80;
const ALL_LIMIT = 200;

const PHRASES: Array<[RegExp, string]> = [
  [/^operator_console\.plugin_config\.update$/, 'changed plugin settings'],
  [/^operator_console\.control/, 'changed a setting'],
  [/^operator_console\.traffic\.preset$/, 'changed delivery speed'],
  [/^operator_console\.machine\.requested$/, 'requested a test sign-in'],
  [/^operator_console\.whatsapp_web\.started$/, 'opened the native UI'],
  [/^operator_console\.whatsapp_web\.stopped$/, 'closed the native UI'],
  [/^operator_console\.whatsapp_web\.control\.acquired$/, 'took control of the native UI'],
  [/^operator_console\.whatsapp_web\.control\.released$/, 'gave back native UI control'],
  [/^operator_console\.whatsapp_web\.display\.switched$/, 'moved the native UI between Primary and Linked device'],
  [/^operator_console\.whatsapp_web\.waiting$/, 'waited for a free native UI window'],
  [/^operator_console\.assistant_account\.created$/, 'added an assistant account'],
  [/^operator_console\.assistant_account\.updated$/, 'edited an assistant account'],
  [/^operator_console\.assistant_account\.removed$/, 'removed an assistant account'],
  [/^operator_console\.assistant_account\.reordered$/, 'reordered assistant accounts'],
  [/^operator_console\.assistant_account\.deactivated$/, 'turned off an assistant account'],
  [/^operator_console\.assistant_account\.sign_in_started$/, 'started an assistant sign-in'],
  [/^operator_console\.runtime\.always_on_enabled$/, 'kept a bot always on'],
  [/^operator_console\.runtime\.always_on_disabled$/, 'stopped keeping a bot always on'],
  [/^scope\.created$/, 'created a Bot Profile'],
  [/^scope\.duplicated$/, 'duplicated a Bot Profile'],
  [/^scope\.renamed$/, 'renamed a Bot Profile'],
  [/^scope\.deleted$/, 'deleted a Bot Profile'],
  [/^plugin\.installed$/, 'installed a plugin'],
  [/^plugin\.updated$/, 'updated a plugin'],
  [/^plugin\.uninstalled$/, 'removed a plugin'],
  [/^plugin\.sideloaded$/, 'sideloaded a plugin'],
  [/^plugin\.config\.updated$/, 'changed plugin settings'],
  [/^plugin\.action\.executed$/, 'ran a plugin task'],
  [/^plugin\.action\.failed$/, 'a plugin task failed'],
  [/^plugin\.service\.called$/, 'used a plugin service'],
  [/^plugin\.service\.failed$/, 'a plugin service failed'],
  [/^plugin\.hook\.failed$/, 'a plugin could not handle a message'],
  [/^plugin\.externalAction\.called$/, 'ran a plugin action'],
  [/^plugin\.archive\.stickers\.listed$/, 'read stickers from the archive'],
  [/^plugin\.account\.stickers\.favorited$/, 'favourited a sticker'],
  [/^flow_prompt\.created$/, 'asked a question in a chat'],
  [/^flow_prompt\.locked$/, 'closed a chat question'],
  [/^topomare\.mfaWhatsapp\.delivered$/, 'delivered a sign-in code'],
  [/^assistant\.interaction$/, 'answered with the assistant'],
  [/^assistant\.quota\.recorded$/, 'recorded assistant usage'],
  [/^assistant\.tool\.executed$/, 'used an assistant tool'],
  [/^assistant\.failed$/, 'the assistant failed'],
  [/^group\.community\.auto_enrolled$/, 'recorded a community group'],
  [/^group\.authoritative_absence\.reconciled$/, 'noticed the bot left a group'],
  [/^chat\.archive/, 'changed archive settings'],
  [/^identity\./, 'linked a sign-in identity']
];

const ACTION_PHRASES: Record<string, string> = {
  'operator_console.message.queued': 'queued a message',
  'operator_console.message.retry': 'retried a message'
};

export function isConsoleChange(action: string): boolean {
  return CONSOLE_PREFIXES.some(prefix => action.startsWith(prefix));
}

export function isProblem(action: string): boolean {
  return /(^|[._])(failed|failure|error|skipped|deferred)$/.test(action) || action.includes('.failed');
}

export function activityPhrase(event: Pick<ActivityEvent, 'action' | 'targetJson'>): string {
  if (event.action === 'operator_console.action') {
    const actionId = stringValue(asRecord(event.targetJson).actionId);
    return ACTION_PHRASES[actionId] ?? (actionId ? `ran “${humanize(actionId.replace(/^operator_console\./, ''))}”` : 'ran a console action');
  }
  for (const [pattern, phrase] of PHRASES) if (pattern.test(event.action)) return phrase;
  const parts = event.action.split('.');
  const subject = parts.length > 1 ? humanize(parts[0] ?? '') : '';
  const rest = humanize(parts.slice(1).join(' ') || event.action);
  return subject ? `${subject}: ${rest}` : rest;
}

function humanize(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[._-]+/g, ' ').trim().toLowerCase();
}

export function pluginLabel(pluginId: string): string {
  const name = pluginId.replace(/^(official|topomare|community)\./, '').replace(/^plugin\./, '').replace(/[._-]+/g, ' ').trim();
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : pluginId;
}

export function activityActor(event: ActivityEvent): { label: string; kind: 'person' | 'bot' } {
  const name = stringValue(event.actorDisplayName).trim();
  if (name) return { label: name, kind: 'person' };
  const wid = stringValue(event.actorWid).trim();
  if (wid) return { label: wid.endsWith('@s.whatsapp.net') ? `+${wid.split('@')[0]?.split(':')[0]}` : 'A WhatsApp user', kind: 'person' };
  const metadata = asRecord(event.metadataJson);
  if (stringValue(metadata.source) === 'operator-console' || stringValue(metadata.source) === 'page' || event.action.startsWith('operator_console.')) return { label: 'Console operator', kind: 'person' };
  return { label: 'Bot', kind: 'bot' };
}

/** Where the change happened, in words: "Weather · Climbing PT · Bouldering group". */
export function activityContext(event: ActivityEvent): string[] {
  const target = asRecord(event.targetJson);
  const parts: string[] = [];
  const controlId = stringValue(target.controlId);
  const pluginId = stringValue(target.pluginId) || (/^plugin\.([^.]+\.[^.]+)\./.exec(controlId)?.[1] ?? '');
  if (pluginId) parts.push(pluginLabel(pluginId));
  const label = [target.displayName, target.label, target.name, target.title].map(value => stringValue(value).trim()).find(Boolean);
  if (label && !parts.includes(label) && !looksLikeId(label)) parts.push(label);
  const scope = stringValue(event.scopeName).trim();
  if (scope) parts.push(scope);
  const group = stringValue(event.groupDisplayName).trim();
  if (group) parts.push(group);
  return parts;
}

/** Addresses, UUIDs and database IDs are not shown in activity rows. */
function looksLikeId(value: string): boolean {
  return /@/.test(value) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value) || /^c[a-z0-9]{20,}$/.test(value) || (!/\s/.test(value) && /\d/.test(value) && value.length > 20);
}

function iconFor(event: ActivityEvent): ReactElement {
  if (isProblem(event.action)) return <AlertTriangle size={17} />;
  if (event.action.startsWith('operator_console.whatsapp_web') || event.action.startsWith('group.')) return <Smartphone size={17} />;
  if (event.action === 'operator_console.action' || event.action.startsWith('flow_prompt')) return <MessageSquare size={17} />;
  if (event.action.startsWith('plugin') || event.action.includes('-')) return <Puzzle size={17} />;
  if (isConsoleChange(event.action)) return <Settings size={17} />;
  return <Bot size={17} />;
}

function toneFor(event: ActivityEvent): Tone {
  return isProblem(event.action) ? (/(failed|failure|error)/.test(event.action) ? 'critical' : 'warning') : 'neutral';
}

function activityOutcome(event: ActivityEvent): { text: string; tone: Tone } | null {
  const reported = stringValue(asRecord(event.metadataJson).outcome).toLowerCase();
  const action = event.action.toLowerCase();
  if (/(^|[._])(failed|failure|error)([._]|$)/.test(action) || ['failed', 'failure', 'error'].includes(reported)) {
    return { text: 'Failed', tone: 'critical' };
  }
  if (action.endsWith('.skipped') || reported === 'skipped') return { text: 'Skipped', tone: 'warning' };
  if (action.endsWith('.deferred') || reported === 'deferred') return { text: 'Deferred', tone: 'warning' };
  if (action.endsWith('.queued') || reported === 'queued') return { text: 'Queued', tone: 'info' };
  if (['succeeded', 'success', 'completed'].includes(reported)) return { text: 'Completed', tone: 'ok' };
  return null;
}

async function loadActivity(view: View): Promise<ActivityEvent[]> {
  if (view === 'console') {
    const batches = await Promise.all(CONSOLE_PREFIXES.map(prefix => runOperatorAction<ActivityEvent[]>('audit.recent', { action: prefix, limit: PER_PREFIX })));
    const byId = new Map<string, ActivityEvent>();
    for (const row of batches.flat()) byId.set(row.id, row);
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, ALL_LIMIT);
  }
  const rows = await runOperatorAction<ActivityEvent[]>('audit.recent', { limit: ALL_LIMIT });
  return view === 'problems' ? rows.filter(row => isProblem(row.action)) : rows;
}

export function ActivityPage(props: RoutedPageProps): ReactElement {
  const { skin } = useSkin();
  const [personOpen, setPersonOpen] = useState(false);
  const [params] = useSearchParams();
  const operationId = params.get('operationId');
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const [view, setView] = useState<View>('console');
  const [rows, setRows] = useState<ActivityEvent[] | null>(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState('');
  const [actor, setActor] = useState<string | undefined>();
  useEffect(() => {
    let cancelled = false;
    setError('');
    loadActivity(view).then(result => { if (!cancelled) setRows(result); }).catch(reason => { if (!cancelled) { setRows([]); setError(errorMessage(reason)); } });
    return () => { cancelled = true; };
  }, [view, refresh]);
  const actors = useMemo(() => [...new Set((rows ?? []).map(row => activityActor(row).label))].sort(), [rows]);
  const visible = useMemo(() => (rows ?? []).filter(row => {
    if (actor && activityActor(row).label !== actor) return false;
    if (!query.trim()) return true;
    const haystack = [activityActor(row).label, activityPhrase(row), ...activityContext(row), row.action].join(' ').toLocaleLowerCase();
    return haystack.includes(query.trim().toLocaleLowerCase());
  }), [rows, actor, query]);
  const desktopBreeze = Boolean(useHeaderSlot('status'));
  const [selectedId, setSelectedId] = useState('');
  const desktop = Boolean(useHeaderSlot('search'));
  const [detailOpen, setDetailOpen] = useState(false);
  const [limit, setLimit] = useState(20);
  useEffect(() => { setLimit(20); setDetailOpen(false); }, [view, query, actor, desktop]);
  const chosen = visible.find(row => row.id === selectedId);
  const selected = desktop ? chosen ?? visible[0] : undefined;
  const groups = useMemo(() => {
    const byDay = new Map<string, ActivityEvent[]>();
    for (const row of desktop ? visible : visible.slice(0, limit)) {
      const label = dayLabel(row.createdAt);
      const items = byDay.get(label) ?? [];
      items.push(row);
      byDay.set(label, items);
    }
    return [...byDay.entries()].map(([label, items]) => ({ label, items }));
  }, [visible, desktop, limit]);
  const views: Array<{ value: View; label: string }> = [
    { value: 'console', label: 'Console changes' },
    { value: 'bot', label: 'Everything' },
    { value: 'problems', label: 'Problems' },
  ];
  const changeView = (value: View) => {
    if (value === view) return;
    setRows(null); setActor(undefined); setView(value);
  };
  const clearFilters = () => { setQuery(''); setActor(undefined); };
  const refreshActivity = () => setRefresh(value => value + 1);
  const filters = [
    ...views.map(option => ({ key: option.value, label: option.label, onClick: () => changeView(option.value) })),
    { key: 'person', label: actor ? `Person · ${actor}` : 'Filter by person', onClick: () => setPersonOpen(true) },
    ...(query.trim() || actor ? [{ key: 'clear', label: 'Clear filters', onClick: clearFilters }] : []),
  ];
  const directory = groups.map(group => <ListSection key={group.label} title={group.label}>
    {group.items.map(row => <EntityRow key={row.id} title={eventTitle(row)}
      leading={<RowIcon tone={toneFor(row)}>{iconFor(row)}</RowIcon>}
      subtitle={`${activityActor(row).label} · ${formatWhen(row.createdAt)}`}
      selected={row.id === selected?.id} onClick={() => {
        setSelectedId(row.id);
        if (!desktop) setDetailOpen(true);
      }} />)}
  </ListSection>);
  if (operationId && runtimeBindingId) return <div className="m-page m-page-narrow activity-page">
    <NativeOperationStatus key={`${runtimeBindingId}:${operationId}`} runtimeBindingId={runtimeBindingId} operationId={operationId} />
  </div>;
  return <div className={`m-page activity-page${selected ? ' activity-browser-page' : ' m-page-narrow'}`}>
    <PageSearch query={query} onQuery={setQuery} label="Search activity"
      actions={<>
        <Button type="text" icon={<RefreshCw size={17} />} aria-label="Refresh" onClick={refreshActivity}>
          {desktopBreeze && 'Refresh'}
        </Button>
        {skin === 'breeze' ? <Dropdown trigger={['click']} menu={{ items: filters }}><Button type="text" icon={<Ellipsis size={18} />} aria-label="Activity options">
          {desktopBreeze && 'Filters'}
        </Button></Dropdown>
          : <Button type="text" icon={<SlidersHorizontal size={17} />} aria-label={actor ? `Filter by person: ${actor}` : 'Filter by person'} onClick={() => setPersonOpen(true)} />}
      </>}
      controls={skin !== 'breeze' && <WorkspaceFilterChips label="Activity filters" value={view} options={views} onChange={changeView}>
        {actor && <Button size="small" onClick={() => setActor(undefined)} aria-label={`Clear person filter: ${actor}`}>{actor} ×</Button>}
      </WorkspaceFilterChips>} />
    {personOpen && <Modal title="Filter activity by person" open footer={null} onCancel={() => setPersonOpen(false)}>
      <Select allowClear showSearch value={actor} onChange={value => { setActor(value); setPersonOpen(false); }} placeholder="Anyone"
        aria-label="Person" options={actors.map(value => ({ value, label: value }))} />
    </Modal>}
    {error ? <Alert type="error" showIcon message="Activity could not be loaded" description={error} /> : null}
    {rows === null ? <Skeleton active paragraph={{ rows: 8 }} />
      : error ? null
      : selected ? <ListDetail className="activity-browser" selected
          list={directory}
          detail={<ActivityEventCard key={selected.id} event={selected} />}
        />
      : groups.length ? <>
          {directory}
          {visible.length > limit && <Button onClick={() => setLimit(count => count + 20)}>
            Show more events ({limit} of {visible.length})
          </Button>}
          {detailOpen && chosen && <Modal title="Activity" open footer={null} onCancel={() => setDetailOpen(false)}>
            <ActivityEventCard key={chosen.id} event={chosen} />
          </Modal>}
        </>
      : query.trim() || actor ? <EmptyState title="No matching activity" action={<Button onClick={clearFilters}>Clear filters</Button>} />
      : <EmptyState icon={<History size={22} />} title={view === 'problems' ? 'No problems recorded recently' : 'No activity yet'} description={view === 'console' ? 'Changes made in this console appear here: Bot Profiles, plugins, messages and WhatsApp Web sessions.' : 'Recent bot and plugin activity appears here.'} />}
    {rows?.length ? <PageStatus className="activity-footnote">
      {view === 'console' ? `Showing the latest ${Math.min(rows.length, ALL_LIMIT)} console changes.` : `Showing the latest ${rows.length} events${view === 'problems' ? ' that went wrong' : ''}.`}
    </PageStatus> : null}
  </div>;
}

function eventTitle(row: ActivityEvent) {
  const title = activityPhrase(row);
  return title.charAt(0).toUpperCase() + title.slice(1);
}

function ActivityEventCard({ event: row }: { event: ActivityEvent }) {
  const who = activityActor(row);
  const context = activityContext(row);
  const target = asRecord(row.targetJson);
  const operation = row.action.startsWith('whatsapp.native_control.') ? stringValue(target.operationId) : '';
  const binding = stringValue(target.runtimeBindingId);
  const outcome = activityOutcome(row);
  return <article className="activity-event">
    <RowIcon tone={toneFor(row)}>{iconFor(row)}</RowIcon>
    <div className="activity-event-body">
      <div className="activity-event-header">
        <h3>{eventTitle(row)}</h3>
        <time dateTime={row.createdAt} title={new Date(row.createdAt).toLocaleString()}>{formatWhen(row.createdAt)}</time>
      </div>
      <p>{[who.label, ...context].join(' · ')}</p>
      {outcome ? <StatusLabel tone={outcome.tone}>{outcome.text}</StatusLabel> : null}
      {operation && binding ? <Button size="small" href={withQueryParams('/operations/activity', {
        runtimeBindingId: binding, operationId: operation
      })}><SkinLabel>View operation</SkinLabel></Button> : null}
      <TechnicalDetails title="Event details" items={[
        { label: 'Action', value: row.action },
        { label: 'Time', value: new Date(row.createdAt).toLocaleString() },
        { label: 'Event ID', value: row.id, copy: row.id },
        ...(row.actorWid ? [{ label: 'Actor ID', value: row.actorWid, copy: row.actorWid }] : []),
        ...(row.scopeId ? [{ label: 'Bot Profile ID', value: row.scopeId, copy: row.scopeId }] : []),
        ...(row.groupChatId || row.groupId ? [{ label: 'Group ID', value: row.groupChatId ?? row.groupId }] : []),
        ...(row.targetJson != null ? [{ label: 'Target', value: <pre>{JSON.stringify(redactAuditValue(row.targetJson), null, 2)}</pre> }] : []),
        ...(row.metadataJson != null ? [{ label: 'Metadata', value: <pre>{JSON.stringify(redactAuditValue(row.metadataJson), null, 2)}</pre> }] : [])
      ]} />
    </div>
  </article>;
}
