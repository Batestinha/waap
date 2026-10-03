import { useEffect, useState, type ReactElement } from 'react';
import { Button, Result, Spin } from 'antd';
import { authCopy, autoSignIn, loginUrl, resetLoginAttempt } from '../api/browser-auth';

export function LoginPage({ signedOut = false }: { signedOut?: boolean }): ReactElement {
  const [blocked, setBlocked] = useState(false);
  const stopped = signedOut || new URLSearchParams(window.location.search).get('signedOut') === '1';
  const text = authCopy();
  useEffect(() => {
    if (!stopped && !autoSignIn('/api')) setBlocked(true);
  }, [stopped]);
  if (!stopped && !blocked) return <main className="login-screen"><Spin size="large" tip={text.checking} /></main>;
  return <main className="login-screen"><Result status="info" title={stopped ? text.signedOut : text.loop} extra={
    <Button type="primary" href={loginUrl('/api')} onClick={resetLoginAttempt}>{text.login}</Button>
  } /></main>;
}
