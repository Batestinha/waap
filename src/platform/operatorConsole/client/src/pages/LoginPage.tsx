import { useEffect, useState, type ReactElement } from 'react';
import { Button, Spin } from 'antd';
import { LogIn } from 'lucide-react';
import { authCopy, autoSignIn, loginUrl, resetLoginAttempt } from '../api/browser-auth';
import { WabpMark } from '../components/WabpMark';

export function LoginPage({ signedOut = false }: { signedOut?: boolean }): ReactElement {
  const [blocked, setBlocked] = useState(false);
  const stopped = signedOut || new URLSearchParams(window.location.search).get('signedOut') === '1';
  const text = authCopy();
  useEffect(() => {
    if (!stopped && !autoSignIn('/api')) setBlocked(true);
  }, [stopped]);
  return <main className="login-screen">
    <section className="login-panel" aria-live="polite">
      <span className="login-mark"><WabpMark size={44} /></span>
      <h1>WABP</h1>
      {!stopped && !blocked ? <>
        <Spin />
        <p>{text.checking}</p>
      </> : <>
        <p>{stopped ? text.signedOut : text.loop}</p>
        <Button type="primary" size="large" block icon={<LogIn size={17} />} href={loginUrl('/api')} onClick={resetLoginAttempt}>{text.login}</Button>
      </>}
    </section>
  </main>;
}
