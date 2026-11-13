import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, Button, Popover, Tooltip } from 'antd';
import { Globe, Info, RefreshCw, Square } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { EmptyState, StatusLabel } from '../../components/modern';
import type { RuntimeContextBot, RuntimeContextSelection, WhatsAppWebStatus } from '../../types';
import { RemoteWhatsAppWeb } from './RemoteWhatsAppWeb';

export function WhatsAppWebPage(props: RoutedPageProps): ReactElement {
  const selectedBot = selectedRuntimeBot(props.runtimeContext);
  if (!selectedBot) {
    return <Alert type="warning" showIcon message="Choose a WhatsApp account at the top of the page to open WhatsApp Web." />;
  }
  return <div className="m-page whatsapp-web-workspace"><WhatsAppWebPanel whatsAppSessionId={selectedBot.whatsAppSessionId} label={selectedBot.label} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} /></div>;
}

/**
 * WhatsApp Web for one account. Opening it starts a real browser session on the server,
 * so it starts only when the operator asks for it, not when the tab is shown.
 */
export function WhatsAppWebPanel(props: { whatsAppSessionId: string; label: string; refreshKey: number; onAuthLost: () => void; autoOpen?: boolean | undefined }): ReactElement {
  const [open, setOpen] = useState(Boolean(props.autoOpen));
  const [streamStatus, setStreamStatus] = useState<WhatsAppWebStatus | null>(null);
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  useEffect(() => { setOpen(Boolean(props.autoOpen)); setStreamStatus(null); }, [props.whatsAppSessionId, props.autoOpen]);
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
  const statusPath = props.whatsAppSessionId ? withQueryParams('/api/v1/whatsapp-web/status', { whatsAppSessionId: props.whatsAppSessionId }) : null;
  const state = useOptionalPageData<WhatsAppWebStatus>(statusPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(loadedStatus) => {
        const status = streamStatus ?? loadedStatus;
        const identity = status.identityStatus === 'mismatched'
          ? <StatusLabel tone="critical">Signed in as another number{status.observedWid ? ` (${status.observedWid.split('@')[0]})` : ''}</StatusLabel>
          : status.identityStatus === 'matched' ? <StatusLabel tone="ok">Signed in as this account</StatusLabel> : <StatusLabel tone="neutral">Not checked yet</StatusLabel>;
        const running = status.running === true;
        return <section className="whatsapp-web-section" aria-label="WhatsApp Web">
          <div className="whatsapp-web-workspace-toolbar">
            <span className="whatsapp-web-workspace-label">WhatsApp Web</span>
            <div className="whatsapp-web-workspace-controls" ref={setToolbarTarget} />
            <div className="whatsapp-web-workspace-actions">
              <Popover trigger="click" title="WhatsApp Web" content={<div className="whatsapp-web-session-info">
                {identity}
                <span>{status.running ? 'Session open' : 'Session closed'}</span>
                <p>Messages sent here skip the bot's plugins, rules and speed limits.</p>
                <Button size="small" icon={<RefreshCw size={15} />} onClick={state.reload}>Refresh status</Button>
              </div>}>
                <Button type="text" size="small" icon={<Info size={16} />} aria-label="WhatsApp Web session information" />
              </Popover>
              {open ? <Tooltip title="Close WhatsApp Web"><Button type="text" size="small" icon={<Square size={15} />} aria-label="Close WhatsApp Web" onClick={() => { setOpen(false); setStreamStatus(null); }} /></Tooltip> : null}
            </div>
          </div>
          {status.identityStatus === 'mismatched' ? <Alert type="error" showIcon message="WhatsApp Web is signed in to a different number"
            description={`Expected ${status.expectedAccountPhoneNumber ?? props.label}. Sign out of WhatsApp Web and link it to this account again.`} /> : null}
          {open
            ? <RemoteWhatsAppWeb surface="page" compact whatsAppSessionId={props.whatsAppSessionId} defaultMode={status.settings.defaultMode} toolbarTarget={toolbarTarget} onStatus={setStreamStatus} />
            : <EmptyState icon={<Globe size={22} />} title={running ? 'A WhatsApp Web session is already open' : 'WhatsApp Web is closed'}
                description="Open it to look at this account the way WhatsApp Web shows it. You can watch first and take control when needed."
                action={<Button type="primary" icon={<Globe size={15} />} onClick={() => setOpen(true)}>Open WhatsApp Web</Button>} />}
        </section>;
      }}
    </AsyncBoundary>
  );
}

function selectedRuntimeBot(runtimeContext: RuntimeContextSelection): RuntimeContextBot | null {
  const bots = runtimeContext.state?.bots ?? [];
  const selected = runtimeContext.selectedRuntimeBindingId
    ? bots.find((bot) => bot.runtimeBindingId === runtimeContext.selectedRuntimeBindingId)
    : undefined;
  return selected ?? (bots.length === 1 ? bots[0] ?? null : null);
}
