import type { ReactElement } from 'react';
import { Button, Card, Space, Typography } from 'antd';
import { Shield } from 'lucide-react';
import { centralLoginUrl } from '../api/client';

export function LoginPage(): ReactElement {
  const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;

  return (
    <main className="login-screen">
      <Card className="login-card">
        <Space direction="vertical" size="large" className="full-width">
          <Space>
            <Shield size={28} />
            <div>
              <Typography.Title level={3}>WA Bot Operator Console</Typography.Title>
              <Typography.Text type="secondary">Topomare owner access</Typography.Text>
            </div>
          </Space>
          <Typography.Text>
            Sign in with the Topomare account authorized as the sole operator-console owner.
          </Typography.Text>
          <Button
            type="primary"
            href={centralLoginUrl(returnTo)}
            icon={<Shield size={16} />}
          >
            Continue to Topomare sign in
          </Button>
        </Space>
      </Card>
    </main>
  );
}
