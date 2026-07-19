import type { ReactElement } from 'react';
import { useEffect } from 'react';
import { Alert, App, Button, Card, Form, InputNumber, Popconfirm, Select, Space, Switch, Typography } from 'antd';
import { RefreshCw, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import type { WhatsAppWebSettings, WhatsAppWebStatus } from '../../types';
import { RemoteWhatsAppWeb } from './RemoteWhatsAppWeb';

const OVERLAY_STORAGE_KEY = 'operator-console.whatsapp-web.overlay';

export function WhatsAppWebPage(props: RoutedPageProps): ReactElement {
  const state = usePageData<WhatsAppWebStatus>('/api/v1/whatsapp-web/status', props.refreshKey, props.onAuthLost);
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
            title="WhatsApp Web"
            extra={<Button icon={<RefreshCw size={15} />} onClick={state.reload}>Refresh status</Button>}
          >
            <RemoteWhatsAppWeb
              surface="page"
              autostart={status.settings.startMode === 'on_page_open'}
              defaultMode={status.settings.defaultMode}
            />
          </Card>
          <WhatsAppWebSettingsPanel settings={status.settings} onChanged={state.reload} />
        </Space>
      )}
    </AsyncBoundary>
  );
}

function WhatsAppWebSettingsPanel(props: {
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
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const clearProfile = async () => {
    try {
      await api('/api/v1/whatsapp-web/profile', {
        method: 'DELETE',
        bodyJson: { confirm: true }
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
        <Form.Item name="startMode" label="Lazy start mode">
          <Select
            options={[
              { value: 'manual', label: 'Manual' },
              { value: 'on_page_open', label: 'On page open' },
              { value: 'on_overlay_open', label: 'On overlay open' }
            ]}
          />
        </Form.Item>
        <Form.Item name="idleTimeoutMs" label="Idle timeout ms">
          <InputNumber min={0} max={86400000} step={30000} className="full-width" />
        </Form.Item>
        <Form.Item name="keepRunningWhileHidden" label="Keep running while hidden" valuePropName="checked">
          <Switch />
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
          description="This removes the linked browser profile and requires logging in again."
          okText="Clear profile"
          okButtonProps={{ danger: true }}
          onConfirm={() => void clearProfile()}
        >
          <Button danger icon={<Trash2 size={15} />}>Clear browser profile</Button>
        </Popconfirm>
      </Space>
      <Typography.Paragraph type="secondary" className="whatsapp-web-settings-note">
        Set idle timeout to 0 to keep Chromium running until it is stopped manually or the operator console exits.
      </Typography.Paragraph>
    </Card>
  );
}
