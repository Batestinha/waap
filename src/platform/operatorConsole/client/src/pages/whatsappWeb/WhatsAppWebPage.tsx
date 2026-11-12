import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, Button, Typography } from 'antd';
import { Globe, RefreshCw, Square } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { EmptyState, Section, StatusLabel, Toolbar } from '../../components/modern';
import type { RuntimeContextBot, RuntimeContextSelection, WhatsAppWebStatus } from '../../types';
import { RemoteWhatsAppWeb } from './RemoteWhatsAppWeb';

export function WhatsAppWebPage(props: RoutedPageProps): ReactElement {
  const selectedBot = selectedRuntimeBot(props.runtimeContext);
  if (!selectedBot) {
    return <Alert type="warning" showIcon message="Choose a WhatsApp account at the top of the page to open WhatsApp Web." />;
  }
  return <div className="m-page"><WhatsAppWebPanel whatsAppSessionId={selectedBot.whatsAppSessionId} label={selectedBot.label} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} /></div>;
}

/**
 * WhatsApp Web for one account. Opening it starts a real browser session on the server,
 * so it starts only when the operator asks for it, not when the tab is shown.
 */
export function WhatsAppWebPanel(props: { whatsAppSessionId: string; label: string; refreshKey: number; onAuthLost: () => void; autoOpen?: boolean | undefined }): ReactElement {
  const [open, setOpen] = useState(Boolean(props.autoOpen));
  useEffect(() => { setOpen(Boolean(props.autoOpen)); }, [props.whatsAppSessionId, props.autoOpen]);
  const statusPath = props.whatsAppSessionId ? withQueryParams('/api/v1/whatsapp-web/status', { whatsAppSessionId: props.whatsAppSessionId }) : null;
  const state = useOptionalPageData<WhatsAppWebStatus>(statusPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(status) => {
        const identity = status.identityStatus === 'mismatched'
          ? <StatusLabel tone="critical">Signed in as another number{status.observedWid ? ` (${status.observedWid.split('@')[0]})` : ''}</StatusLabel>
          : status.identityStatus === 'matched' ? <StatusLabel tone="ok">Signed in as this account</StatusLabel> : <StatusLabel tone="neutral">Not checked yet</StatusLabel>;
        const running = status.running === true;
        return <Section
          className="whatsapp-web-section"
          title="WhatsApp Web"
          description="A real WhatsApp Web session for this account. Messages sent here skip the bot's plugins, rules and speed limits."
        >
          <Toolbar
            start={<>{identity}{running ? <StatusLabel tone="info">Session open</StatusLabel> : null}</>}
            end={<>
              <Button icon={<RefreshCw size={15} />} aria-label="Refresh status" onClick={state.reload} />
              {open ? <Button icon={<Square size={15} />} onClick={() => setOpen(false)}>Close</Button> : null}
            </>}
          />
          {status.identityStatus === 'mismatched' ? <Alert type="error" showIcon message="WhatsApp Web is signed in to a different number"
            description={`Expected ${status.expectedAccountPhoneNumber ?? props.label}. Sign out of WhatsApp Web and link it to this account again.`} /> : null}
          {open
            ? <RemoteWhatsAppWeb surface="page" whatsAppSessionId={props.whatsAppSessionId} defaultMode={status.settings.defaultMode} />
            : <EmptyState icon={<Globe size={22} />} title={running ? 'A WhatsApp Web session is already open' : 'WhatsApp Web is closed'}
                description="Open it to look at this account the way WhatsApp Web shows it. You can watch first and take control when needed."
                action={<Button type="primary" icon={<Globe size={15} />} onClick={() => setOpen(true)}>Open WhatsApp Web</Button>} />}
          <Typography.Text type="secondary" className="whatsapp-web-hint">The floating WhatsApp Web button keeps it open while you use other pages.</Typography.Text>
        </Section>;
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
