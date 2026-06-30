import type { ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Form, Input, Space, Typography } from 'antd';
import { Shield } from 'lucide-react';
import type { AuthStatus } from '../types';
import { api, errorMessage } from '../api/client';

export function LoginPage(props: {
  authStatus: AuthStatus;
  onAuthenticated: () => void;
}): ReactElement {
  const params = useMemo(() => new URLSearchParams(location.search), []);
  const [token, setToken] = useState(params.get('token') ?? '');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittedInitialToken = useRef(false);

  const submitToken = async (value: string) => {
    setError('');
    setSubmitting(true);
    try {
      await api('/api/v1/auth/session', { method: 'POST', bodyJson: { token: value } });
      const url = new URL(location.href);
      url.searchParams.delete('token');
      history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
      props.onAuthenticated();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  useEffect(() => {
    const launchToken = params.get('token');
    if (launchToken && !submittedInitialToken.current) {
      submittedInitialToken.current = true;
      void submitToken(launchToken);
    }
  }, [params]);

  return (
    <main className="login-screen">
      <Card className="login-card">
        <Space direction="vertical" size="large" className="full-width">
          <Space>
            <Shield size={28} />
            <div>
              <Typography.Title level={3}>WA Bot Operator Console</Typography.Title>
              <Typography.Text type="secondary">Host/runtime administrator access</Typography.Text>
            </div>
          </Space>
          <Form layout="vertical" className="login-form" onFinish={() => void submitToken(token)}>
            <Form.Item label="Operator token" required>
              <Input.Password
                autoFocus
                value={token}
                autoComplete="current-password"
                onChange={(event) => setToken(event.target.value)}
              />
            </Form.Item>
            {error ? <Alert type="error" showIcon message={error} /> : null}
            <Button type="primary" htmlType="submit" loading={submitting} disabled={!token.trim()} icon={<Shield size={16} />}>
              Sign in
            </Button>
          </Form>
          <Typography.Text type="secondary">
            {props.authStatus.hasConfiguredToken
              ? 'Use the configured operator-console token or the launcher URL token.'
              : 'Use the one-time token printed by the operator-console launcher.'}
          </Typography.Text>
        </Space>
      </Card>
    </main>
  );
}
