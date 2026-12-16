import { platformName, platformExpansion } from '../../../brand';
import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Button, Form, Input, Spin } from '@m3/ui';
import { KeyRound, LogIn } from 'lucide-react';
import { authCopy, autoSignIn, authenticationLocale, loginUrl, resetLoginAttempt, setAuthProductLabel } from '../api/browser-auth';
import { WaapMark } from '../components/WaapMark';
import type { OperatorConsoleAuthDescriptor } from '../types';

/**
 * Sign-in entry. The server names its provider: Topomare signs in through
 * Central (automatic redirect), the built-in provider shows a local form,
 * or a one-time owner setup form on a fresh installation.
 */
export function LoginPage({ signedOut = false }: { signedOut?: boolean }): ReactElement {
  const [descriptor, setDescriptor] = useState<OperatorConsoleAuthDescriptor | null>(null);
  const [descriptorFailed, setDescriptorFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void fetch('/api/v1/auth/provider', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const next = await response.json() as OperatorConsoleAuthDescriptor;
        if (!active) return;
        setAuthProductLabel(next.productLabel);
        setDescriptor(next);
      })
      .catch(() => { if (active) setDescriptorFailed(true); });
    return () => { active = false; };
  }, []);
  if (descriptor?.provider === 'local') return <LocalSignIn descriptor={descriptor} signedOut={signedOut} />;
  if (descriptor || descriptorFailed) return <CentralSignIn signedOut={signedOut} />;
  return <LoginShell><Spin /></LoginShell>;
}

function LoginShell({ children }: { children: ReactElement | ReactElement[] }): ReactElement {
  return <main className="login-screen">
    <section className="login-panel" aria-live="polite">
      <span className="login-mark"><WaapMark size={44} /></span>
      <h1>{platformName}</h1>
      <p>{platformExpansion[authenticationLocale()]}</p>
      {children}
    </section>
  </main>;
}

function CentralSignIn({ signedOut }: { signedOut: boolean }): ReactElement {
  const [blocked, setBlocked] = useState(false);
  const params = new URLSearchParams(window.location.search);
  const refused = params.get('error') === 'signin_failed';
  const stopped = signedOut || refused || params.get('signedOut') === '1';
  const text = authCopy();
  useEffect(() => {
    if (!stopped && !autoSignIn('/api')) setBlocked(true);
  }, [stopped]);
  return <LoginShell>
    {refused ? <Alert type="error" showIcon className="login-local-alert"
      message={authenticationLocale() === 'en' ? 'Sign-in did not succeed. This account may not be allowed to operate this console.' : 'A entrada não foi concluída. Esta conta pode não ter permissão para operar esta consola.'} /> : <></>}
    {!stopped && !blocked ? <>
      <Spin />
      <p>{text.checking}</p>
    </> : <>
      <p>{refused ? '' : stopped ? text.signedOut : text.loop}</p>
      <Button type="primary" size="large" block icon={<LogIn size={17} />} href={loginUrl('/api')} onClick={resetLoginAttempt}>{text.login}</Button>
    </>}
  </LoginShell>;
}

interface LocalSignInValues { username: string; password: string; confirm?: string; setupCode?: string }

function LocalSignIn({ descriptor, signedOut }: { descriptor: OperatorConsoleAuthDescriptor; signedOut: boolean }): ReactElement {
  const setup = descriptor.setupRequired === true;
  const text = localCopy();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const stopped = signedOut || new URLSearchParams(window.location.search).get('signedOut') === '1';
  async function submit(values: LocalSignInValues): Promise<void> {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(setup ? '/api/v1/auth/local/setup' : '/api/v1/auth/local/login', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(setup
          ? { setupCode: values.setupCode ?? '', username: values.username, password: values.password }
          : { username: values.username, password: values.password })
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? text.failed);
      }
      resetLoginAttempt();
      const returnTo = new URLSearchParams(window.location.search).get('returnTo');
      window.location.replace(returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : text.failed);
      setBusy(false);
    }
  }
  return <LoginShell>
    <p>{setup ? text.setupIntro : stopped ? text.signedOut : text.intro}</p>
    {error ? <Alert type="error" showIcon message={error} className="login-local-alert" /> : <></>}
    <Form<LocalSignInValues> layout="vertical" className="login-local-form" requiredMark={false} onFinish={(values) => void submit(values)} disabled={busy}>
      {setup ? <Form.Item name="setupCode" label={text.setupCode} extra={text.setupCodeHelp} rules={[{ required: true, message: text.required }]}>
        <Input autoComplete="one-time-code" autoFocus />
      </Form.Item> : <></>}
      <Form.Item name="username" label={text.username} rules={[{ required: true, message: text.required }]}>
        <Input autoComplete="username" autoFocus={!setup} />
      </Form.Item>
      <Form.Item name="password" label={text.password} extra={setup ? text.passwordHelp : undefined}
        rules={[{ required: true, message: text.required }, ...(setup ? [{ min: 12, message: text.passwordHelp }] : [])]}>
        <Input.Password autoComplete={setup ? 'new-password' : 'current-password'} />
      </Form.Item>
      {setup ? <Form.Item name="confirm" label={text.confirm} dependencies={['password']} rules={[
        { required: true, message: text.required },
        ({ getFieldValue }) => ({ validator: async (_rule, value) => {
          if (value && value !== getFieldValue('password')) throw new Error(text.mismatch);
        } })
      ]}>
        <Input.Password autoComplete="new-password" />
      </Form.Item> : <></>}
      <Button type="primary" size="large" block htmlType="submit" loading={busy} icon={setup ? <KeyRound size={17} /> : <LogIn size={17} />}>
        {setup ? text.createOwner : text.signIn}
      </Button>
    </Form>
  </LoginShell>;
}

function localCopy() {
  return authenticationLocale() === 'en' ? {
    intro: 'Sign in to this WAAP console.', signedOut: 'You signed out of this WAAP console.',
    setupIntro: 'Create the owner account of this new WAAP console.',
    setupCode: 'Setup code', setupCodeHelp: 'Printed in the console log: docker compose logs operator-console',
    username: 'Username', password: 'Password', confirm: 'Repeat the password',
    passwordHelp: 'At least 12 characters.', mismatch: 'The passwords differ.', required: 'Required',
    createOwner: 'Create owner and sign in', signIn: 'Sign in', failed: 'Sign-in failed. Try again.'
  } : {
    intro: 'Entre nesta consola WAAP.', signedOut: 'Saiu desta consola WAAP.',
    setupIntro: 'Crie a conta de proprietário desta nova consola WAAP.',
    setupCode: 'Código de configuração', setupCodeHelp: 'Impresso no registo da consola: docker compose logs operator-console',
    username: 'Nome de utilizador', password: 'Palavra-passe', confirm: 'Repita a palavra-passe',
    passwordHelp: 'Pelo menos 12 caracteres.', mismatch: 'As palavras-passe são diferentes.', required: 'Obrigatório',
    createOwner: 'Criar proprietário e entrar', signIn: 'Entrar', failed: 'Não foi possível entrar. Tente novamente.'
  };
}
