import { StrictMode, useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Alert, Button, Application, MainMenu, useAppearance, AppearanceProvider, Result, ComboBox, LoadingIndicator } from '#ui';
import { LogIn, LogOut, Link2 } from '../components/ActionSymbols';
import { ArchiveBrowser, type ArchiveAdapter } from '@topomare/archive-ui';
import './ui.css';
import '@topomare/archive-ui/styles.css';
import './member.css';

/**
 * waap's own member archive site. Members sign in with a one-time link the bot sends them (or with an OpenID
 * Connect account they connected); the server forwards each read to their bot, which decides what they see.
 */

interface SessionInfo { signedIn: boolean; oidc: { label: string; connected: boolean } | null }
type Language = 'en' | 'pt';

const CSRF_COOKIE = 'wabp-archive-csrf';
const CSRF_HEADER = 'x-wabp-archive-csrf';

function csrfToken(): string {
  for (const part of document.cookie.split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === CSRF_COOKIE) return value.join('=');
  }
  return '';
}

function initialLanguage(): Language {
  const saved = window.localStorage.getItem('wabp-archive-language');
  if (saved === 'en' || saved === 'pt') return saved;
  return navigator.language.toLowerCase().startsWith('pt') ? 'pt' : 'en';
}

const copy = {
  en: {
    title: 'Chat archive', loading: 'Loading…', signOut: 'Sign out', connect: (label: string) => `Connect ${label}`,
    signInTitle: 'Sign in to the chat archive',
    signInHelp: 'Send /chatarchive to the community bot in WhatsApp. It replies with a personal sign-in link that works once, for 15 minutes.',
    signInWith: (label: string) => `Sign in with ${label}`,
    reasons: {
      used: 'That sign-in link was already used. Ask the bot for a new one.',
      expired: 'That sign-in link has expired. Ask the bot for a new one.',
      unknown: 'That sign-in link is not valid. Ask the bot for a new one.',
      revoked: 'Your archive access was withdrawn by the community administrators.',
      required: 'Sign in first.',
      oidc_failed: 'Signing in did not succeed. Try again.',
      oidc_unlinked: 'That account is not connected to a WhatsApp member yet. Sign in once with a link from the bot, then connect it.',
      oidc_conflict: 'Your WhatsApp member is already connected to another account.'
    } as Record<string, string>,
    connected: 'Your account is connected. Next time you can sign in with it.',
    failed: 'The archive could not be loaded.'
  },
  pt: {
    title: 'Arquivo de conversas', loading: 'A carregar…', signOut: 'Sair', connect: (label: string) => `Ligar ${label}`,
    signInTitle: 'Entrar no arquivo de conversas',
    signInHelp: 'Envie /chatarchive ao bot da comunidade no WhatsApp. Ele responde com uma ligação pessoal de entrada, válida uma vez durante 15 minutos.',
    signInWith: (label: string) => `Entrar com ${label}`,
    reasons: {
      used: 'Essa ligação de entrada já foi usada. Peça uma nova ao bot.',
      expired: 'Essa ligação de entrada expirou. Peça uma nova ao bot.',
      unknown: 'Essa ligação de entrada não é válida. Peça uma nova ao bot.',
      revoked: 'O seu acesso ao arquivo foi retirado pelos administradores da comunidade.',
      required: 'Entre primeiro.',
      oidc_failed: 'A entrada não foi concluída. Tente novamente.',
      oidc_unlinked: 'Essa conta ainda não está ligada a um membro do WhatsApp. Entre uma vez com uma ligação do bot e depois ligue-a.',
      oidc_conflict: 'O seu membro do WhatsApp já está ligado a outra conta.'
    } as Record<string, string>,
    connected: 'A sua conta está ligada. Da próxima vez pode entrar com ela.',
    failed: 'Não foi possível carregar o arquivo.'
  }
};

function App(): ReactElement {
  const [language, setLanguage] = useState<Language>(initialLanguage);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState(window.location.search);
  const text = copy[language];
  const { resolvedTheme } = useAppearance();
  const params = new URLSearchParams(search);
  const reason = params.get('signin');

  useEffect(() => {
    void fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        setSession(await response.json() as SessionInfo);
      })
      .catch(() => setError(text.failed));
  }, [text.failed]);
  useEffect(() => {
    const restore = () => setSearch(window.location.search);
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  useEffect(() => { window.localStorage.setItem('wabp-archive-language', language); document.documentElement.lang = language; }, [language]);

  const adapter = useMemo<ArchiveAdapter>(() => ({
    async read(body, signal) {
      const response = await fetch('/api/read', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}),
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: csrfToken() },
        body: JSON.stringify(body)
      });
      if (response.status === 401) setSession((current) => current ? { ...current, signedIn: false } : current);
      return response;
    },
    features: { deferredMedia: true, chatWideMediaPagination: true }
  }), []);

  const onNavigate = useCallback((next: URLSearchParams, state?: Record<string, unknown>, replace?: boolean) => {
    const url = `${window.location.pathname}${next.size ? `?${next}` : ''}`;
    if (replace) window.history.replaceState(state ?? null, '', url); else window.history.pushState(state ?? null, '', url);
    setSearch(window.location.search);
  }, []);

  const signOut = async () => {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
    window.location.replace('/');
  };

  const languagePicker = <ComboBox aria-label="Language / Idioma" size="small" value={language} onChange={setLanguage} style={{ minWidth: 110 }}
    options={[{ value: 'pt', label: 'Português' }, { value: 'en', label: 'English' }]} />;

  if (error) return <Result status="error" title={error} />;
  if (!session) return <div className="member-splash"><LoadingIndicator size="large" label={text.loading} /></div>;
  if (!session.signedIn) {
    return <main className="member-signin">
      <section className="member-signin-panel">
        <h1>{text.signInTitle}</h1>
        {reason && text.reasons[reason] ? <Alert tone={reason === 'required' ? 'info' : 'warning'} withIcon title={text.reasons[reason]} /> : null}
        <p>{text.signInHelp}</p>
        {session.oidc ? <Button variant="primary" size="large" fullWidth icon={<LogIn size={17} />} href="/auth/oidc/start?mode=signin">
          {text.signInWith(session.oidc.label)}</Button> : null}
        <div className="member-signin-language">{languagePicker}</div>
      </section>
    </main>;
  }
  return <div className="member-app">
    {params.get('connected') === '1' ? <Alert tone="success" withIcon dismissible title={text.connected} className="member-notice" /> : null}
    <ArchiveBrowser adapter={adapter} language={language} colorMode={resolvedTheme}
      mainMenu={<MainMenu app={text.title} description={text.signInHelp} language={language} languagePicker={languagePicker}
        account={<div className="member-header-actions">
          {session.oidc && !session.oidc.connected ? <Button icon={<Link2 size={16} />} href="/auth/oidc/start?mode=connect">
            {text.connect(session.oidc.label)}</Button> : null}
          <Button icon={<LogOut size={16} />} onClick={() => void signOut()}>{text.signOut}</Button>
        </div>} />} locationSearch={search} onNavigate={onNavigate} />
  </div>;
}

createRoot(document.getElementById('root')!).render(<StrictMode>
  <AppearanceProvider app="member-archive-v2" fallback={{ theme: "system" }}><Application><App /></Application></AppearanceProvider>
</StrictMode>);
