import type { ReactElement } from 'react';
import { Alert, Button, Card, Space, Typography } from 'antd';
import { RefreshCw } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import type { RuntimeContextBot, RuntimeContextSelection, WhatsAppWebStatus } from '../../types';
import { RemoteWhatsAppWeb } from './RemoteWhatsAppWeb';

export function WhatsAppWebPage(props: RoutedPageProps): ReactElement {
  const selectedBot = selectedRuntimeBot(props.runtimeContext);
  const whatsAppSessionId = selectedBot?.whatsAppSessionId ?? '';
  const statusPath = whatsAppSessionId
    ? withQueryParams('/api/v1/whatsapp-web/status', { whatsAppSessionId })
    : null;
  const state = useOptionalPageData<WhatsAppWebStatus>(statusPath, props.refreshKey, props.onAuthLost);

  if (!selectedBot) {
    return (
      <Space direction="vertical" size="large" className="full-width whatsapp-web-page">
        <Alert type="warning" showIcon message="Select a WhatsApp account before opening WhatsApp Web." />
      </Space>
    );
  }

  return (
    <AsyncBoundary state={state}>
      {(status) => (
        <div className="whatsapp-web-page">
          <Alert
            type="warning"
            showIcon
            message="This is a live WhatsApp Web browser session. Messages sent here bypass bot plugins, governance, and rate limits."
          />
          {status.identityStatus === 'mismatched' ? (
            <Alert
              type="error"
              showIcon
              message="WhatsApp Web identity rejected"
              description={status.observedWid ? `Observed ${status.observedWid}; expected ${status.expectedAccountWid ?? status.expectedAccountPhoneNumber ?? selectedBot.label}.` : undefined}
            />
          ) : status.identityStatus === 'matched' ? (
            <Alert
              type="success"
              showIcon
              message="WhatsApp Web identity matches the selected account."
            />
          ) : null}
          <Card
            className="whatsapp-web-card"
            title={<Space size="small" wrap><span>WhatsApp Web</span><Typography.Text type="secondary">{selectedBot.label}</Typography.Text></Space>}
            extra={<Button icon={<RefreshCw size={15} />} onClick={state.reload}>Refresh status</Button>}
          >
            <RemoteWhatsAppWeb
              surface="page"
              whatsAppSessionId={whatsAppSessionId}
              defaultMode={status.settings.defaultMode}
            />
          </Card>
        </div>
      )}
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
