import type { ReactElement } from 'react';
import { useEffect } from 'react';
import { Alert, App, Button, Card, Form, Popconfirm, Select, Space, Switch, Typography } from 'antd';
import { RefreshCw, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import type { RuntimeContextBot, RuntimeContextSelection, WhatsAppWebSettings, WhatsAppWebStatus } from '../../types';
import { RemoteWhatsAppWeb } from './RemoteWhatsAppWeb';

const OVERLAY_STORAGE_KEY = 'operator-console.whatsapp-web.overlay';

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
        <Space direction="vertical" size="large" className="full-width whatsapp-web-page">
          <Alert
            type="warning"
            showIcon
            message="This is a live WhatsApp Web browser session. Messages sent here bypass bot plugins, governance, and rate limits."
          />
          <Card
            title={<Space size="small" wrap><span>WhatsApp Web</span><Typography.Text type="secondary">{selectedBot.label}</Typography.Text></Space>}
            extra={<Button icon={<RefreshCw size={15} />} onClick={state.reload}>Refresh status</Button>}
          >
            <RemoteWhatsAppWeb
              surface="page"
              whatsAppSessionId={whatsAppSessionId}
              defaultMode={status.settings.defaultMode}
            />
          </Card>
          <WhatsAppWebSettingsPanel whatsAppSessionId={whatsAppSessionId} settings={status.settings} onChanged={state.reload} />
        </Space>
      )}
    </AsyncBoundary>
  );
}

function WhatsAppWebSettingsPanel(props: {
  whatsAppSessionId: string;
  settings: WhatsAppWebSettings;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<WhatsAppWebSettings>();

  useEffect(() => {
    form.setFieldsValue(props.settings);
  }, [form, props.settings]);

  const save = async (_changed: Partial<WhatsAppWebSettings>, values: WhatsAppWebSettings) => {
    try {
      await api('/api/v1/whatsapp-web/settings', {
        method: 'PATCH',
        bodyJson: values
      });
      message.success('WhatsApp Web settings saved.');
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const clearProfile = async () => {
    try {
      await api('/api/v1/whatsapp-web/profile', {
        method: 'DELETE',
        bodyJson: { whatsAppSessionId: props.whatsAppSessionId, confirm: true }
      });
      message.success('WhatsApp Web profile cleared.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <Card title="Overlay and Session Settings">
      <Form
        form={form}
        layout="vertical"
        initialValues={props.settings}
        onValuesChange={save}
      >
        <Form.Item name="overlayEnabled" label="Enable floating overlay" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item name="defaultMode" label="Default control mode">
          <Select
            options={[
              { value: 'view_only', label: 'View only' },
              { value: 'interactive', label: 'Interactive' },
              { value: 'locked', label: 'Locked' }
            ]}
          />
        </Form.Item>
      </Form>
      <Space wrap>
        <Button onClick={() => {
          window.localStorage.removeItem(OVERLAY_STORAGE_KEY);
          message.success('Overlay position reset.');
        }}>
          Reset overlay position
        </Button>
        <Popconfirm
          title="Clear WhatsApp Web profile?"
          description="This removes the browser profile for the selected WhatsApp account and requires logging in again."
          okText="Clear profile"
          okButtonProps={{ danger: true }}
          onConfirm={() => void clearProfile()}
        >
          <Button danger icon={<Trash2 size={15} />}>Clear browser profile</Button>
        </Popconfirm>
      </Space>
    </Card>
  );
}

function selectedRuntimeBot(runtimeContext: RuntimeContextSelection): RuntimeContextBot | null {
  const bots = runtimeContext.state?.bots ?? [];
  const selected = runtimeContext.selectedRuntimeBindingId
    ? bots.find((bot) => bot.runtimeBindingId === runtimeContext.selectedRuntimeBindingId)
    : undefined;
  return selected ?? (bots.length === 1 ? bots[0] ?? null : null);
}
