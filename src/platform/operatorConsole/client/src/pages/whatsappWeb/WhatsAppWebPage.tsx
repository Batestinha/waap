import { useOperatorChoices } from '../../app/AccountContext';
import { ActionIcon } from '../../components/ActionIcon';
import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { Alert, Button, Input, Popover, ComboBox, Switch, BodyText } from '#ui';
import { ArrowLeft, Info, Square } from '../../components/ActionSymbols';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { api, ApiError, errorMessage, withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { StatusLabel } from '../../components/modern';
import type { NativeUiPlace, RuntimeContextBot, RuntimeContextSelection, WhatsAppWebStatus } from '../../types';
import { WhatsAppRemoteViewer, type NativeChatPanel } from './WhatsAppRemoteViewer';
import { WhatsAppQrIcon } from '../../components/AccountConnectionIcons';
import { PrimaryDeviceWorkspaceLink } from './PrimaryDeviceWorkspaceLink';
import { NATIVE_UI_PLACE_ORDER, NATIVE_UI_PLACES, interactLocked, nativeUiChoice } from './NativeUiPlacePicker';
import { remoteReturn, readBubbleReturn, useNativeUiOverlay } from './WhatsAppWebOverlay';

/**
 * The WhatsApp Remote workspace (USER 12-11): both viewers of the selected account, Primary and Web, in the big
 * page. Entered from the floating window's "Open WhatsApp Remote", it opens the same viewer and offers the way back:
 * the page the operator was on, with the floating window reopened where and as it was.
 */
export function WhatsAppWebPage(props: RoutedPageProps): ReactElement {
  const selectedBot = selectedRuntimeBot(props.runtimeContext);
  const choices = useOperatorChoices();
  const remember = choices?.remember;
  useEffect(()=>{
    if (selectedBot?.whatsAppSessionId) remember?.('crew', selectedBot.crew?.employerBindingId ?? selectedBot.runtimeBindingId);
    if(selectedBot?.whatsAppSessionId) remember?.('bot/'+(selectedBot.crew?.crewId??selectedBot.runtimeBindingId),selectedBot.runtimeBindingId);
  },[selectedBot?.runtimeBindingId,selectedBot?.whatsAppSessionId,remember]);
  const [params, setParams] = useSearchParams();
  const overlay = useNativeUiOverlay();
  const chatId = params.get('chatId');
  const panel = params.get('nativePanel');
  const fromBubble = params.get('from') === 'bubble';
  const back = useMemo(() => fromBubble ? readBubbleReturn() : null, [fromBubble]);
  const place = params.get('place');
  const openAt: NativeUiPlace | undefined = place === 'web' || place === 'primary-device' ? place : undefined;
  const [viewerPlace, setViewerPlace] = useState<NativeUiPlace | undefined>();
  const currentPlace = viewerPlace ?? openAt ?? back?.place;
  const remotePlace = choices?.remotePlace;
  useEffect(() => {
    if (!remotePlace) return;
    remotePlace.current = currentPlace;
    return () => { remotePlace.current = undefined; };
  }, [currentPlace, remotePlace]);
  if (!selectedBot) {
    return <Alert tone="warning" withIcon title="Choose a WhatsApp account at the top of the page to open it in WhatsApp Remote." />;
  }
  const backBar = back && overlay
    ? <div className="native-ui-back"><Button icon={<ArrowLeft size={15} />} onClick={() => overlay.returnToBubble(remoteReturn(back, selectedBot.runtimeBindingId, currentPlace))}>Back to {back.label}</Button>
        <BodyText type="secondary">Reopens the floating window where it was.</BodyText>
        <Button variant="text" size="small" onClick={() => { const next = new URLSearchParams(params); next.delete('from'); setParams(next, { replace: true }); }}>Stay here</Button></div>
    : null;
  const handoff = chatId && panel && params.get('runtimeBindingId') === selectedBot.runtimeBindingId &&
    /^[A-Za-z0-9_-]+@(g\.us|s\.whatsapp\.net|c\.us|lid)$/.test(chatId) &&
    ['chat', 'info', 'search', 'media', 'starred', 'privacy', 'security', 'report', 'lock'].includes(panel)
    ? { chatId, panel: panel as NativeChatPanel } : undefined;
  return <div className="m-page whatsapp-web-workspace">{backBar}<WhatsAppWebPanel key={selectedBot.runtimeBindingId + ':' + selectedBot.whatsAppSessionId} onPlace={setViewerPlace} handoff={handoff} openAt={openAt} whatsAppSessionId={selectedBot.whatsAppSessionId}
    runtimeBindingId={selectedBot.runtimeBindingId} label={selectedBot.label} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} /></div>;
}

/**
 * The WhatsApp Remote of one account: Primary, the primary device's own screen, or Web, its
 * WhatsApp Web workspace. Web starts a real browser on the server, so nothing opens until
 * the operator asks, not when the tab is shown. An automatic panel shortcut opens Web. The
 * operator can choose Primary to use the available Android chat controls.
 */
export function WhatsAppWebPanel(props: { onPlace?: (place: NativeUiPlace) => void; whatsAppSessionId: string; runtimeBindingId?: string | undefined; label: string; refreshKey: number; onAuthLost: () => void; autoOpen?: boolean | undefined; openAt?: NativeUiPlace | undefined; linkedOnly?: boolean; handoff?: { chatId: string; panel: NativeChatPanel } | undefined; toolbarHost?: HTMLElement | null | undefined }): ReactElement {
  /** Where the operator opened the window: a place, `auto` for the recommended one, or null while closed. */
  const initial = props.openAt ?? (props.autoOpen ? 'auto' : null);
  const [openAt, setOpenAt] = useState<'auto' | NativeUiPlace | null>(initial);
  const open = openAt !== null;
  const [streamStatus, setStreamStatus] = useState<WhatsAppWebStatus | null>(null);
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  useEffect(() => { setOpenAt(initial); setStreamStatus(null); }, [props.whatsAppSessionId, initial]);
  useEffect(() => {
    // Mobile keyboards resize the visual viewport before the layout viewport.
    const root = document.documentElement;
    const viewport = window.visualViewport;
    const resize = () => root.style.setProperty('--whatsapp-web-viewport-height', `${viewport && viewport.scale === 1 ? viewport.height : window.innerHeight}px`);
    resize();
    viewport?.addEventListener('resize', resize);
    window.addEventListener('resize', resize);
    return () => {
      viewport?.removeEventListener('resize', resize);
      window.removeEventListener('resize', resize);
      root.style.removeProperty('--whatsapp-web-viewport-height');
    };
  }, []);
  useEffect(() => {
    if (streamStatus?.display) props.onPlace?.(streamStatus.display);
  }, [streamStatus?.display, props.onPlace]);
  const statusPath = props.whatsAppSessionId ? withQueryParams('/api/v1/whatsapp-web/status', { whatsAppSessionId: props.whatsAppSessionId, display: props.linkedOnly ? 'web' : undefined }) : null;
  const state = useOptionalPageData<WhatsAppWebStatus>(statusPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(loadedStatus) => {
        const status = streamStatus ?? loadedStatus;
        const identity = status.identityStatus === 'mismatched'
          ? <StatusLabel tone="critical">Signed in as another number{status.observedWid ? ` (${status.observedWid.split('@')[0]})` : ''}</StatusLabel>
          : status.identityStatus === 'matched' ? <StatusLabel tone="ok">Signed in as this account</StatusLabel> : <StatusLabel tone="neutral">Not checked yet</StatusLabel>;
        const running = status.running === true;
        const toolbar = <div className="whatsapp-web-workspace-toolbar">
          {(props.linkedOnly || props.toolbarHost !== undefined) && <span className="whatsapp-web-workspace-label" title={props.label}>{props.label}</span>}
          <div className="whatsapp-web-workspace-controls" ref={setToolbarTarget} />
          <Popover trigger="click" placement="bottomRight" title="WhatsApp Remote" content={<div className="whatsapp-web-session-info">
            {identity}
            <CompatibilityTargetSwitch key={props.whatsAppSessionId} sessionId={props.whatsAppSessionId} onAuthLost={props.onAuthLost} />
            <span>{status.running ? `Open in ${status.display ? NATIVE_UI_PLACES[status.display].label : 'a window'}` : 'Closed'}</span>
            <p>Messages sent here skip the bot's plugins, rules and speed limits.</p>
            <Button size="small" icon={<ActionIcon name="refresh" />} onClick={state.reload}>Refresh status</Button>
            {!props.linkedOnly && <PrimaryDeviceWorkspaceLink whatsAppSessionId={props.whatsAppSessionId} onAuthLost={props.onAuthLost} />}
          </div>}>
            <Button variant="text" size="small" icon={<Info size={16} />} aria-label="WhatsApp Remote information" />
          </Popover>
          {open ? <Button size="small" icon={<Square size={15} />} aria-label="Close WhatsApp Remote" title="Close WhatsApp Remote" onClick={() => { setOpenAt(null); setStreamStatus(null); }} /> : null}
        </div>;
        return <section className="whatsapp-web-section" aria-label="WhatsApp Remote">
          {props.toolbarHost === undefined ? toolbar : props.toolbarHost ? createPortal(toolbar, props.toolbarHost) : null}
          {status.identityStatus === 'mismatched' ? <Alert tone="error" withIcon title="Web is signed in to a different number"
            detail={`Expected ${status.expectedAccountPhoneNumber ?? props.label}. Sign out of WhatsApp Web and link it to this account again.`} /> : null}
          {props.linkedOnly && !open && <PrimaryDeviceWorkspaceLink whatsAppSessionId={props.whatsAppSessionId} onAuthLost={props.onAuthLost} />}
          {open && status.display === 'web' && !status.observedWid && status.identityStatus !== 'mismatched'
            ? <PrimaryDeviceWorkspaceLink banner whatsAppSessionId={props.whatsAppSessionId} onAuthLost={props.onAuthLost} /> : null}
          {open
            ? <WhatsAppRemoteViewer handoff={props.handoff} runtimeBindingId={props.runtimeBindingId} surface="page" compact whatsAppSessionId={props.whatsAppSessionId} defaultMode={status.settings.defaultMode} toolbarTarget={toolbarTarget} onStatus={setStreamStatus}
                display={props.linkedOnly || openAt === 'auto' && props.handoff ? 'web' : openAt ?? 'auto'} />
            : props.linkedOnly ? <OpenNativeUi linkedOnly status={status} handoff={Boolean(props.handoff)} onOpen={setOpenAt} />
            : <div className="native-ui-chooser">
                <div>
                  <h2>Choose a screen</h2>
                  <p className="native-ui-account">{props.label}</p>
                  <OpenNativeUi status={status} handoff={Boolean(props.handoff)} onOpen={setOpenAt} />
                  <p>{openElsewhere(status, props.whatsAppSessionId, running)}</p>
                </div>
              </div>}
        </section>;
      }}
    </AsyncBoundary>
  );
}

/** Which of the account's screens already run in another view (the floating window, another tab or operator). */
function openElsewhere(status: WhatsAppWebStatus, whatsAppSessionId: string, running: boolean): string | null {
  const windows = (status.windows ?? []).filter(window => window.whatsAppSessionId === whatsAppSessionId);
  const open = windows.length ? windows : running && status.display ? [{ display: status.display, viewerCount: status.viewerCount }] : [];
  if (!open.length) return null;
  return open.map(window => `${NATIVE_UI_PLACES[window.display].label} is already open in another view`
    + (window.viewerCount ? ` (${window.viewerCount} watching)` : '')).join('; ') + '. Opening it here shows the same screen.';
}

/**
 * The ways to open WhatsApp Remote: Primary and Web, the recommended one first. Primary that
 * another operator acts on opens to watch only; a place the operator may not use is disabled and
 * says why.
 */
function OpenNativeUi(props: { linkedOnly?: boolean; status: WhatsAppWebStatus; handoff: boolean; onOpen: (place: 'auto' | NativeUiPlace) => void }): ReactElement {
  if (!props.status.choices) {
    return <Button variant="primary" icon={<WhatsAppQrIcon size={20} />} onClick={() => props.onOpen(props.linkedOnly || props.handoff ? 'web' : 'auto')}>Open WhatsApp Remote</Button>;
  }
  if (props.linkedOnly) {
    return <Button variant="primary" disabled={!nativeUiChoice(props.status, 'web')?.view} onClick={() => props.onOpen('web')}>
      {props.status.running ? 'View Chromium session' : 'Open Chromium viewer'}
    </Button>;
  }
  const places = [...NATIVE_UI_PLACE_ORDER].sort((a, b) =>
    Number(Boolean(nativeUiChoice(props.status, b)?.recommended)) - Number(Boolean(nativeUiChoice(props.status, a)?.recommended)));
  return <div className="native-ui-open-choices">
    {places.map(place => {
      const choice = nativeUiChoice(props.status, place);
      const text = NATIVE_UI_PLACES[place];
      const watchOnly = interactLocked(choice);
      return <section className="native-ui-choice" key={place}>
        <h3><text.Icon size={20} />{text.label}</h3>
        <p>{place === 'web' ? 'Use WhatsApp Web in a desktop layout that resizes with this window.' : 'Use WhatsApp for Android in a phone or tablet layout that follows the window size.'}</p>
        <StatusLabel tone={choice?.open ? 'ok' : 'neutral'}>
          {!choice?.view ? 'Unavailable' : choice.open ? 'Open' : watchOnly ? 'View only' : 'Available'}
        </StatusLabel>
        {choice?.notice && <p>{choice.notice}</p>}
        <Button variant={choice?.recommended ? 'primary' : 'default'} disabled={!choice?.view}
          onClick={() => props.onOpen(place)}>
          {watchOnly ? `Watch ${text.label}` : `Open ${text.label}`}{choice?.recommended ? ' (recommended)' : ''}
        </Button>
      </section>;
    })}
    {places.some(place => nativeUiChoice(props.status, place)?.recommended) &&
      <BodyText type="secondary">Recommendations favor a screen you can control without interrupting other viewers.</BodyText>}
    {props.handoff ? <BodyText type="secondary">Web supports all available WhatsApp panel shortcuts.</BodyText> : null}
  </div>;
}

export function CompatibilityTargetSwitch(props: { sessionId: string; onAuthLost: () => void }): ReactElement {
  const path = '/api/v1/whatsapp-web/compatibility-target';
  type Targets = { targets: { sessionId: string; designated?: boolean; groupName?: string; groupChatId?: string; matches?: { displayName: string | null; chatId: string }[] }[] };
  const target = useOptionalPageData<Targets>(path, 0, props.onAuthLost);
  // The release the live checks run on and, if one runs, the console release on top of it (docs/operator-console-release.md).
  type Installed = { installed?: { revision: string | null; consoleRevision?: string | null } };
  const installed = useOptionalPageData<Installed>('/api/v1/whatsapp-web/compatibility', 0, props.onAuthLost).data?.installed;
  const [saved, setSaved] = useState<Targets>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const save = async (enabled: boolean, groupName?: string | null, designated?: boolean, groupChatId?: string) => {
    setSaving(true);
    setError('');
    try {
      setSaved(await api<Targets>(path, { method: 'PUT', bodyJson: { sessionId: props.sessionId, enabled, groupName, designated, groupChatId } }));
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) props.onAuthLost();
      else setError(errorMessage(failure));
    } finally { setSaving(false); }
  };
  const selected = (saved ?? target.data)?.targets.find(item => item.sessionId === props.sessionId);
  return <div>
    <label><Switch size="small" aria-label="Use this account for live compatibility checks"
      checked={Boolean(selected)} busy={saving} disabled={!target.data || target.loading || saving}
      onChange={enabled => void save(enabled)} /> Use this account for live compatibility checks</label>
    {installed?.revision && <p><BodyText type="secondary">
      Checks run on release {installed.revision.slice(0, 12)}{installed.consoleRevision ? `, console release ${installed.consoleRevision.slice(0, 12)}` : ''}.
    </BodyText></p>}
    {selected && <p><label><Switch size="small" checked={Boolean(selected.designated)} busy={saving}
      aria-label="Dedicated fixture account" onChange={value => void save(true, undefined, value)} /> Dedicated fixture account</label></p>}
    {selected?.groupName && !selected.groupChatId && <Alert tone="warning" title="Fixture group identity is unresolved."
      detail={selected.matches?.length ? <ComboBox aria-label="Choose fixture group" placeholder="Choose the matching group"
        disabled={saving} options={selected.matches.map(group => ({ value: group.chatId, label: (group.displayName ?? '') + ' · ' + group.chatId }))}
        onChange={id => void save(true, selected.groupName, undefined, id)} /> : 'Enter the exact name of a group known to this account.'} />}
    {selected && <label>Group for the Group info check
      <Input key={props.sessionId} size="small" defaultValue={selected.groupName} maxLength={128}
        placeholder="Exact test group name" readOnly={saving}
        onBlur={event => {
          const name = event.currentTarget.value.trim();
          if (name !== (selected.groupName ?? '')) void save(true, name || null);
        }} />
    </label>}
    {(error || target.error) && <Alert tone="error" title={error || target.error} />}
  </div>;
}

function selectedRuntimeBot(runtimeContext: RuntimeContextSelection): RuntimeContextBot | null {
  const bots = runtimeContext.state?.bots ?? [];
  const selected = runtimeContext.selectedRuntimeBindingId
    ? bots.find((bot) => bot.runtimeBindingId === runtimeContext.selectedRuntimeBindingId)
    : undefined;
  return selected ?? (bots.length === 1 ? bots[0] ?? null : null);
}
