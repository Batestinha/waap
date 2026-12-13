import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, Button } from '@m3/ui';
import { Link2 } from 'lucide-react';
import { api, ApiError, errorMessage } from '../../api/client';

interface WorkspaceLink {
  whatsAppSessionId: string;
  state: 'linking' | 'linked' | 'failed';
  detail?: string;
}

const POLL_MS = 3000;

/**
 * Links the account's WhatsApp Web workspace through its primary device, which enters WhatsApp's
 * link code itself: operators have no device to scan the workspace's QR code with.
 */
export function PrimaryDeviceWorkspaceLink(props: { whatsAppSessionId: string; onAuthLost: () => void; banner?: boolean }): ReactElement {
  const [link, setLink] = useState<WorkspaceLink | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const path = '/api/v1/primary-device/workspace-link';
  const failed = (failure: unknown) => {
    if (failure instanceof ApiError && failure.status === 401) props.onAuthLost();
    else setError(errorMessage(failure));
  };

  useEffect(() => {
    setLink(null);
    setError('');
    let stop = false;
    void api<{ link: WorkspaceLink | null }>(`${path}/${encodeURIComponent(props.whatsAppSessionId)}`)
      .then(result => { if (!stop && result.link?.state === 'linking') setLink(result.link); })
      .catch(() => undefined);
    return () => { stop = true; };
  }, [props.whatsAppSessionId]);

  useEffect(() => {
    if (link?.state !== 'linking') return;
    const timer = setTimeout(() => {
      void api<{ link: WorkspaceLink | null }>(`${path}/${encodeURIComponent(props.whatsAppSessionId)}`)
        .then(result => setLink(result.link))
        .catch(failed);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [link, props.whatsAppSessionId]);

  const start = async () => {
    setStarting(true);
    setError('');
    try {
      setLink(await api<WorkspaceLink>(path, { method: 'POST', bodyJson: { whatsAppSessionId: props.whatsAppSessionId } }));
    } catch (failure) {
      failed(failure);
    } finally {
      setStarting(false);
    }
  };

  const linking = link?.state === 'linking';
  const button = <Button size="small" icon={<Link2 size={15} />} loading={starting || linking} disabled={starting || linking} onClick={() => void start()}>
    {linking ? 'Linking with the primary device' : 'Link with the primary device'}
  </Button>;
  const outcome = error
    ? <Alert type="error" showIcon message={error} />
    : link?.state === 'linked'
      ? <Alert type="success" showIcon message="The primary device linked WhatsApp Web to this account." />
      : link?.state === 'failed'
        ? <Alert type="error" showIcon message="The primary device could not link WhatsApp Web" description={link.detail} />
        : linking
          ? <Alert type="info" showIcon message="The primary device is entering WhatsApp's link code. This takes a minute or two; WhatsApp Web closes and opens again." />
          : null;
  if (props.banner) {
    // A strip above the viewer on wide screens only: on a phone it would push the viewer down (the session
    // information popover keeps the same button there).
    return <Alert type="info" showIcon className="whatsapp-web-primary-device-banner"
      message="Showing a QR code? The account's primary device can link WhatsApp Web, no scan needed."
      description={outcome}
      action={button} />;
  }
  return <div className="whatsapp-web-primary-device-link">{button}{outcome}</div>;
}
