import { useEffect, type ReactElement } from 'react';
import { Button, Card, Space, Spin, Typography } from 'antd';
import { Shield } from 'lucide-react';
import { centralLoginUrl } from '../api/client';

export function LoginPage(): ReactElement {
  const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const signedOut = new URLSearchParams(window.location.search).get('signedOut') === '1';

  useEffect(() => {
    if (!signedOut) {
      window.location.replace(centralLoginUrl(returnTo));
    }
  }, [returnTo, signedOut]);

  if (!signedOut) {
    return (
      <main className="login-screen" aria-live="polite">
        <Space direction="vertical" align="center">
          <Spin size="large" />
          <Typography.Text type="secondary">Opening the secure Topomare session…</Typography.Text>
        </Space>
      </main>
    );
  }

  return (
    <main className="login-screen">
      <Card className="login-card">
        <Space direction="vertical" size="large" className="full-width">
          <Space>
            <Shield size={28} />
            <div>
              <Typography.Title level={3}>WA Bot Operator Console</Typography.Title>
              <Typography.Text type="secondary">Signed out</Typography.Text>
            </div>
          </Space>
          <Typography.Text>
            Your operator-console session has ended.
          </Typography.Text>
          <Button
            type="primary"
            href={centralLoginUrl('/')}
            icon={<Shield size={16} />}
          >
            Sign in again
          </Button>
        </Space>
      </Card>
    </main>
  );
}
