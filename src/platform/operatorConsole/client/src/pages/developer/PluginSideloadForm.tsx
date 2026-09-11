import type { ReactElement } from 'react';
import { useState } from 'react';
import { Alert, App, Button, Card, Form, Input, Select, Space } from 'antd';
import { api, errorMessage } from '../../api/client';

export function PluginSideloadForm(props: { apiPath: string; onInstalled: () => void }): ReactElement {
  const { message } = App.useApp();
  const [submitting, setSubmitting] = useState(false);
  return (
    <Card title="Plugin Sideload">
      <Space direction="vertical" size="large" className="full-width">
        <Alert type="warning" showIcon message="Sideloading installs a plugin from an explicit source and is reserved for developer workflows." />
        <Form
          layout="vertical"
          initialValues={{ sourceKind: 'directory', trustLevel: 'UNSAFE' }}
          onFinish={async (values) => {
            setSubmitting(true);
            try {
              await api(props.apiPath, { method: 'POST', bodyJson: values });
              message.success('Plugin sideload completed.');
              props.onInstalled();
            } catch (error) {
              message.error(errorMessage(error));
            } finally {
              setSubmitting(false);
            }
          }}
        >
          <Form.Item name="sourceKind" label="Source kind" rules={[{ required: true }]}>
            <Select options={[
              { value: 'directory', label: 'Directory' },
              { value: 'archive', label: 'Archive' },
              { value: 'signed_bundle', label: 'Signed bundle' },
              { value: 'npm', label: 'npm' },
              { value: 'git', label: 'Git' }
            ]} />
          </Form.Item>
          <Form.Item name="sourceUri" label="Source URI" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item name="trustLevel" label="Trust level" rules={[{ required: true }]}>
            <Select options={[
              { value: 'VERIFIED', label: 'Verified' },
              { value: 'LOCAL_DEV', label: 'Local development' },
              { value: 'UNSAFE', label: 'Unsafe' }
            ]} />
          </Form.Item>
          <Button type="primary" danger htmlType="submit" loading={submitting}>Install source</Button>
        </Form>
      </Space>
    </Card>
  );
}
