import type { ReactElement } from 'react';
import { useEffect } from 'react';
import { App, Button, Card, Checkbox, Descriptions, Form, Input, InputNumber, Space, Switch, Typography } from 'antd';
import { Copy, Link2, Link2Off } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { StatusTag } from '../../components/StatusTag';
import type { RemoteAccessState, TailscaleAccessState } from '../../types';

export function RemoteAccessPage(props: RoutedPageProps): ReactElement {
  const remote = usePageData<RemoteAccessState>('/api/v1/platform-settings/remote-access', props.refreshKey, props.onAuthLost);
  const tailscale = usePageData<TailscaleAccessState>('/api/v1/platform-settings/tailscale-access', props.refreshKey, props.onAuthLost);
  return (
    <Space direction="vertical" size="large" className="full-width">
      <AsyncBoundary state={remote}>{(data) => <RemoteAccessForm data={data} onSaved={remote.reload} />}</AsyncBoundary>
      <AsyncBoundary state={tailscale}>{(data) => <TailscalePanel data={data} onChanged={tailscale.reload} />}</AsyncBoundary>
    </Space>
  );
}
function RemoteAccessForm(props: { data: RemoteAccessState; onSaved: () => void }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  useEffect(() => form.setFieldsValue(props.data.saved), [form, props.data.saved]);
  return (
    <Card title="Remote Access" extra={props.data.restartRequired ? <StatusTag value="restart required" /> : null}>
      <Form
        layout="vertical"
        form={form}
        onFinish={async (values) => {
          try {
            await api('/api/v1/platform-settings/remote-access', { method: 'POST', bodyJson: values });
            message.success('Remote access settings saved.');
            props.onSaved();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <div className="page-grid two-column">
          <Form.Item name="host" label="Host"><Input /></Form.Item>
          <Form.Item name="port" label="Port"><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
          <Form.Item name="publicOrigin" label="Public origin"><Input /></Form.Item>
          <Form.Item name="allowedOrigins" label="Allowed origins"><Input /></Form.Item>
        </div>
        <Space wrap>
          <Form.Item name="remoteEnabled" valuePropName="checked"><Switch checkedChildren="Remote" unCheckedChildren="Local" /> </Form.Item>
          <Form.Item name="requireAuth" valuePropName="checked"><Checkbox>Require auth</Checkbox></Form.Item>
          <Form.Item name="allowBroadBind" valuePropName="checked"><Checkbox>Allow broad bind</Checkbox></Form.Item>
          <Form.Item name="startOnBoot" valuePropName="checked"><Checkbox>Start on boot</Checkbox></Form.Item>
        </Space>
        <Button type="primary" htmlType="submit">Save remote access</Button>
      </Form>
      <EffectiveRemoteAccessSettings settings={props.data.effective} />
    </Card>
  );
}

function EffectiveRemoteAccessSettings(props: { settings: RemoteAccessState['effective'] }): ReactElement {
  return (
    <Descriptions bordered size="small" column={1}>
      <Descriptions.Item label="Host">{props.settings.host}</Descriptions.Item>
      <Descriptions.Item label="Port">{props.settings.port}</Descriptions.Item>
      <Descriptions.Item label="Public origin">{props.settings.publicOrigin || 'Unset'}</Descriptions.Item>
      <Descriptions.Item label="Remote"><StatusTag value={props.settings.remoteEnabled ? 'enabled' : 'disabled'} /></Descriptions.Item>
      <Descriptions.Item label="Auth"><StatusTag value={props.settings.requireAuth ? 'required' : 'optional'} /></Descriptions.Item>
      <Descriptions.Item label="Allowed origins">{props.settings.effectiveAllowedOrigins.length ? props.settings.effectiveAllowedOrigins.join(', ') : 'Default origin only'}</Descriptions.Item>
    </Descriptions>
  );
}
function TailscalePanel(props: { data: TailscaleAccessState; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const run = async (path: string, method = 'POST', bodyJson: Record<string, unknown> = {}) => {
    try {
      await api(path, { method, bodyJson });
      message.success('Tailscale setting saved.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const copyUrl = async () => {
    const url = props.data.url || props.data.publicOrigin || props.data.dnsName || props.data.tailscaleIp || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      message.success('Tailscale URL copied.');
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Card title="Tailscale" extra={<StatusTag value={props.data.running ? 'running' : 'stopped'} />}>
      <Space direction="vertical" size="middle" className="full-width">
        <Space wrap>
          <StatusTag value={props.data.available ? 'available' : 'unavailable'} />
          <StatusTag value={props.data.loggedIn ? 'logged in' : 'logged out'} />
          <StatusTag value={props.data.serving ? 'serving' : 'not serving'} />
          <Typography.Text>{props.data.url || props.data.publicOrigin || props.data.dnsName || props.data.tailscaleIp || 'No URL'}</Typography.Text>
        </Space>
        <Space wrap>
          <Button icon={<Link2 size={15} />} disabled={!props.data.available} onClick={() => void run('/api/v1/platform-settings/tailscale-access/connect')}>Connect</Button>
          <Button icon={<Link2Off size={15} />} danger disabled={!props.data.running} onClick={() => void run('/api/v1/platform-settings/tailscale-access/disconnect')}>Disconnect</Button>
          <Button icon={<Copy size={15} />} disabled={!props.data.url && !props.data.publicOrigin && !props.data.dnsName && !props.data.tailscaleIp} onClick={() => void copyUrl()}>Copy URL</Button>
          <Switch checked={props.data.startOnBoot} checkedChildren="Boot" unCheckedChildren="Manual" onChange={(enabled) => void run('/api/v1/platform-settings/tailscale-access/start-on-boot', 'PATCH', { enabled })} />
        </Space>
        {props.data.loginUrl ? <Typography.Link href={props.data.loginUrl} target="_blank">Open login URL</Typography.Link> : null}
        {props.data.message ? <Typography.Text>{props.data.message}</Typography.Text> : null}
        {props.data.lastError ? <Typography.Text type="danger">{props.data.lastError}</Typography.Text> : null}
        <pre className="log-block">{props.data.logs || 'No Tailscale logs.'}</pre>
      </Space>
    </Card>
  );
}
