import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Copy,
  Database,
  Download,
  ExternalLink,
  GripVertical,
  LogOut,
  Menu,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Shield,
  Square,
  Trash2
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, FormEvent, ReactElement, ReactNode } from 'react';
import { ApiError, api } from './api';
import type {
  AuthStatus,
  CatalogResponse,
  ChatArchiveState,
  ControlValueResponse,
  JsonObject,
  LauncherState,
  OperatorConsoleActionDescriptor,
  OperatorConsoleManifest,
  OperatorConsolePageDescriptor,
  RemoteAccessState,
  TailscaleAccessState,
  WhatsappConnectionState
} from './types';

const PAGE_REFRESH_INTERVALS_MS: Record<string, number> = {
  overview: 15000,
  database: 30000,
  'wa-accounts-bot-profiles': 5000,
  'groups-scopes': 15000,
  'access-permissions': 20000
};

const CONTROL_PAGE_FILTERS: Record<string, (control: ControlValueResponse) => boolean> = {
  'operator-console-settings': (control) =>
    control.descriptor.section === 'Operator Console Settings' ||
    control.descriptor.id === 'botSetting.operatorConsole.startOnBoot',
  'secret-resolution': (control) => control.descriptor.section === 'Secret Resolution',
  'app-bootstrap': (control) => control.descriptor.section === 'App Bootstrap',
  'database-settings': (control) => control.descriptor.section === 'Database Settings',
  'platform-language': (control) => control.descriptor.domain === 'language',
  'chat-archive': (control) => control.descriptor.domain === 'chat-archive',
  'plugin-management': (control) => control.descriptor.domain === 'plugins'
};

type ToastTone = 'ok' | 'warn' | 'error';
type Toast = { tone: ToastTone; message: string } | null;
type ChatArchiveExportFormat = 'html' | 'txt' | 'json';
type ChatArchiveSearchFilters = { query: string; chatId: string; authorWid: string; since: string; until: string; limit: string };
type EventQuestionType = 'text' | 'datetime';
type PluginConfigFieldKind = 'boolean' | 'number' | 'json' | 'text';
type EventsTemplateSegment = { type: 'token'; token: string } | { type: 'text'; text: string };

const NL_ASSISTANT_PROVIDERS = ['deterministic', 'openai', 'anthropic', 'google', 'openrouter', 'ollama'] as const;
type NlAssistantProvider = typeof NL_ASSISTANT_PROVIDERS[number];
const NL_ASSISTANT_MODEL_CONTROL_IDS = new Set([
  'plugin.official.nl-assistant.model.provider',
  'plugin.official.nl-assistant.model.reasoningEffort',
  'plugin.official.nl-assistant.model.endpoint'
]);

interface EventsQuestionDraft {
  key: string;
  prompt: string;
  type: EventQuestionType;
  required: boolean;
}

interface EventsResponseClassDraft {
  id: string;
  label: string;
  includeInEventGroup: boolean;
  includeInAttendanceCount: boolean;
}

interface EventsOptionDraft {
  id: string;
  label: string;
  responseClassId: string;
}

interface EventsProfileDraft {
  id: string;
  label: string;
  permission: string;
  startsAtQuestionKey: string;
  questions: EventsQuestionDraft[];
  poll: {
    titleTemplate: string;
    responseClasses: EventsResponseClassDraft[];
    options: EventsOptionDraft[];
    allowMultipleAnswers: boolean;
    closeOffsetHoursBeforeStart: number;
  };
  group: {
    titleTemplate: string;
    cleanupOffsetHoursAfterStart: number;
  };
  calendar: {
    durationMinutes: number;
    locationQuestionKey: string;
    descriptionTemplate: string;
  };
}

export function App(): ReactElement {
  const [manifest, setManifest] = useState<OperatorConsoleManifest | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [pageId, setPageId] = useState(currentHashPage());
  const [navOpen, setNavOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toast, setToast] = useState<Toast>(null);
  const toastTimer = useRef<number | null>(null);

  const showToast = (tone: ToastTone, message: string) => {
    setToast({ tone, message });
    if (toastTimer.current) {
      window.clearTimeout(toastTimer.current);
    }
    toastTimer.current = window.setTimeout(() => setToast(null), 5000);
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [nextManifest, nextAuthStatus] = await Promise.all([
          api<OperatorConsoleManifest>('/api/v1/operator-console/manifest', { authOptional: true }),
          api<AuthStatus>('/api/v1/auth/status', { authOptional: true })
        ]);
        if (cancelled) return;
        setManifest(nextManifest);
        setAuthStatus(nextAuthStatus);
        setAuthenticated(await checkSession(nextAuthStatus));
      } catch (error) {
        if (!cancelled) {
          showToast('error', errorMessage(error));
          setAuthenticated(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const listener = () => {
      setPageId(currentHashPage());
      setNavOpen(false);
    };
    window.addEventListener('hashchange', listener);
    return () => window.removeEventListener('hashchange', listener);
  }, []);

  useEffect(() => {
    const interval = PAGE_REFRESH_INTERVALS_MS[pageId];
    if (!interval || authenticated !== true) {
      return;
    }
    const handle = window.setInterval(() => setRefreshKey((value) => value + 1), interval);
    return () => window.clearInterval(handle);
  }, [authenticated, pageId]);

  const pages = useMemo(() => allPages(manifest), [manifest]);
  const page = pageForRoute(pages, pageId);
  const actions = page && manifest ? actionsForPage(manifest, page) : [];

  const handleLogout = async () => {
    await api('/api/v1/auth/session', { method: 'DELETE' });
    setAuthenticated(false);
    history.replaceState({}, '', '/login');
  };

  if (!manifest || !authStatus || authenticated === null) {
    return <Splash />;
  }

  if (authenticated === false || location.pathname === '/login') {
    return (
      <LoginScreen
        authStatus={authStatus}
        onAuthenticated={() => {
          setAuthenticated(true);
          history.replaceState({}, '', safeNextPath(new URLSearchParams(location.search).get('next')));
        }}
      />
    );
  }

  return (
    <div className={navOpen ? 'app nav-open' : 'app'}>
      <aside className="sidebar" aria-label="Operator console navigation">
        <div className="brand">
          <Shield size={24} aria-hidden />
          <div>
            <strong>{manifest.product.name}</strong>
            <span>{manifest.remote.mode === 'private' ? 'Private remote' : 'Local only'}</span>
          </div>
        </div>
        <Navigation pages={pages} activePageId={page?.id ?? 'overview'} />
      </aside>

      <button className="nav-backdrop" type="button" aria-label="Close navigation" onClick={() => setNavOpen(false)} />

      <main className="main">
        <header className="topbar">
          <button className="icon-button mobile-only" type="button" aria-label="Open navigation" onClick={() => setNavOpen(true)}>
            <Menu size={20} aria-hidden />
          </button>
          <div className="title-block">
            <h1>{page?.title ?? 'Operator Console'}</h1>
            <p>{page?.description ?? manifest.product.version}</p>
          </div>
          <div className="topbar-actions">
            <button className="icon-button" type="button" aria-label="Refresh" title="Refresh" onClick={() => setRefreshKey((value) => value + 1)}>
              <RefreshCw size={18} aria-hidden />
            </button>
            <button className="icon-button" type="button" aria-label="Log out" title="Log out" onClick={() => void handleLogout()}>
              <LogOut size={18} aria-hidden />
            </button>
          </div>
        </header>

        <PageView
          page={page}
          routePageId={pageId}
          actions={actions}
          refreshKey={refreshKey}
          onAuthLost={() => setAuthenticated(false)}
          onToast={showToast}
        />
      </main>

      {toast ? (
        <div className={`toast ${toast.tone}`} role="status">
          {toast.message}
        </div>
      ) : null}
    </div>
  );
}

function Splash(): ReactElement {
  return (
    <div className="splash">
      <Activity size={28} aria-hidden />
      <span>Loading operator console</span>
    </div>
  );
}

function LoginScreen(props: { authStatus: AuthStatus; onAuthenticated: () => void }): ReactElement {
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
      const cleanPath = loginPathWithoutToken();
      history.replaceState({}, '', cleanPath);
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
      <form className="login-panel" onSubmit={(event) => {
        event.preventDefault();
        void submitToken(token);
      }}>
        <div className="brand login-brand">
          <Shield size={28} aria-hidden />
          <div>
            <strong>WA Bot Operator Console</strong>
            <span>Host/runtime administrator access</span>
          </div>
        </div>
        <label>
          Operator token
          <input
            autoFocus
            type="password"
            value={token}
            autoComplete="current-password"
            onChange={(event) => setToken(event.target.value)}
          />
        </label>
        {error ? <p className="form-error">{error}</p> : null}
        <button className="primary-button" type="submit" disabled={submitting || !token.trim()}>
          <Shield size={16} aria-hidden />
          {submitting ? 'Signing in' : 'Sign in'}
        </button>
        <p className="muted">
          {props.authStatus.hasConfiguredToken
            ? 'Use the configured operator-console token or the launcher URL token.'
            : 'Use the one-time token printed by the operator-console launcher.'}
        </p>
      </form>
    </main>
  );
}

function Navigation(props: { pages: OperatorConsolePageDescriptor[]; activePageId: string }): ReactElement {
  const groups = groupNavPages(props.pages);
  return (
    <nav className="nav">
      {groups.map((group) => (
        <section className="nav-group" key={group.id}>
          {group.label ? <div className="nav-group-label">{group.label}</div> : null}
          {group.pages.map((page) => (
            <a
              key={page.id}
              className={page.id === props.activePageId ? 'nav-link active' : page.navParentId ? 'nav-link child' : 'nav-link'}
              href={`#${page.id}`}
            >
              {page.navLabel}
            </a>
          ))}
        </section>
      ))}
    </nav>
  );
}

function PageView(props: {
  page: OperatorConsolePageDescriptor | null;
  routePageId: string;
  actions: OperatorConsoleActionDescriptor[];
  refreshKey: number;
  onAuthLost: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  if (!props.page) {
    return <EmptyState title="No pages registered" description="The operator-console manifest did not include any pages." />;
  }

  switch (props.page.renderer) {
    case 'overview':
      return <OverviewPage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
    case 'database':
      return <DatabasePage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
    case 'platformSettings':
      if (props.page.id === 'platform-remote-access') {
        return <RemoteAccessPage refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
      }
      if (props.page.id === 'platform-language') {
        return <LanguagePage refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
      }
      return <ControlsPage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
    case 'chatArchive':
      return <ChatArchivePage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
    case 'waAccountsBotProfiles':
      return <ProfilesPage refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
    case 'groupsScopes':
      return <GroupsScopesPage refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
    case 'pluginCatalog':
    case 'pluginManagement':
      return (
        <PluginStorePage
          mode={props.page.renderer}
          selectedPluginId={props.page.renderer === 'pluginManagement' ? pluginManagementRoutePluginId(props.routePageId) : ''}
          refreshKey={props.refreshKey}
          onAuthLost={props.onAuthLost}
          onToast={props.onToast}
          actions={props.actions}
        />
      );
    case 'permissions':
      return <PermissionsPage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
    case 'auditOps':
      return <AuditOpsPage refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
    case 'containerRuntime':
      return <ContainerRuntimePage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
    case 'runtimePolicy':
    case 'settings':
      return <SettingsDataPage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
    case 'commandParity':
    case 'commands':
      return <CommandParityPage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
    case 'audit':
      return <TableDataPage page={props.page} title="Recent Audit Events" refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
    case 'outbox':
      return <TableDataPage page={props.page} title="Outbox" refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
    case 'advancedCatalog':
    case 'catalog':
      return <CatalogPage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
    default:
      return <GenericDataPage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} actions={props.actions} onToast={props.onToast} />;
  }
}

function OverviewPage(props: PageProps): ReactElement {
  const state = usePageData<JsonObject>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <>
          <div className="metric-grid">
            <Metric title="Database" value={databaseLabel(data.database)} tone={databaseOk(data.database) ? 'ok' : 'error'} />
            <Metric title="Profiles" value={summaryValue(data.profiles, 'running', 'total')} />
            <Metric title="WhatsApp Runtime" value={String(asRecord(data.profiles).whatsappRuntimeEnabled ?? 0)} />
            <Metric title="Installed Plugins" value={String(asRecord(data.plugins).installed ?? 0)} />
            <Metric title="Enabled Plugin Instances" value={String(asRecord(data.plugins).enabledInstances ?? 0)} />
            <Metric title="Recent Audit Events" value={String(data.recentAuditCount ?? 0)} />
          </div>
          <div className="content-grid">
            <Panel title="Groups">
              <KeyValueTable value={data.groups} />
            </Panel>
            <Panel title="Outbox">
              <KeyValueTable value={asRecord(data.outbox).byStatus ?? {}} />
            </Panel>
            <Panel title="Raw Overview">
              <JsonBlock value={data} />
            </Panel>
          </div>
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </>
      )}
    </PageFrame>
  );
}

function DatabasePage(props: PageProps): ReactElement {
  const state = usePageData<JsonObject>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <>
          <Panel title="Database Status">
            <div className="status-row">
              <StatusPill tone={databaseOk(data) ? 'ok' : 'error'}>{databaseLabel(data)}</StatusPill>
              {'reason' in data ? <span className="muted">{String(data.reason)}</span> : null}
            </div>
            {'message' in data ? <p>{String(data.message)}</p> : null}
            <KeyValueTable value={data} />
          </Panel>
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </>
      )}
    </PageFrame>
  );
}

function ControlsPage(props: PageProps): ReactElement {
  const state = usePageData<{ controls: ControlValueResponse[] }>('/api/v1/operator-console/controls', props.refreshKey, props.onAuthLost);
  const filter = CONTROL_PAGE_FILTERS[props.page.id] ?? (() => true);
  return (
    <PageFrame state={state}>
      {(data) => (
        <>
          <ControlSections
            controls={data.controls.filter(filter)}
            onToast={props.onToast}
            onChanged={state.reload}
          />
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </>
      )}
    </PageFrame>
  );
}

function RemoteAccessPage(props: ActionPageProps): ReactElement {
  const remote = usePageData<RemoteAccessState>('/api/v1/platform-settings/remote-access', props.refreshKey, props.onAuthLost);
  const tailscale = usePageData<TailscaleAccessState>('/api/v1/platform-settings/tailscale-access', props.refreshKey, props.onAuthLost);

  return (
    <div className="page-stack">
      <PageFrame state={remote}>
        {(data) => (
          <RemoteAccessForm data={data} onSaved={remote.reload} onToast={props.onToast} />
        )}
      </PageFrame>
      <PageFrame state={tailscale}>
        {(data) => (
          <TailscalePanel data={data} onChanged={tailscale.reload} onToast={props.onToast} />
        )}
      </PageFrame>
      <ActionRunner actions={props.actions} onToast={props.onToast} />
    </div>
  );
}

function LanguagePage(props: ActionPageProps): ReactElement {
  const panel = usePageData<JsonObject>('/api/v1/language-packs/control-panel', props.refreshKey, props.onAuthLost);
  const controls = usePageData<{ controls: ControlValueResponse[] }>('/api/v1/operator-console/controls', props.refreshKey, props.onAuthLost);
  return (
    <div className="page-stack">
      <PageFrame state={panel}>
        {(data) => (
          <LanguageControlPanel data={data} onChanged={panel.reload} onToast={props.onToast} />
        )}
      </PageFrame>
      <PageFrame state={controls}>
        {(data) => (
          <ControlSections
            controls={data.controls.filter(CONTROL_PAGE_FILTERS['platform-language'] ?? (() => false))}
            onToast={props.onToast}
            onChanged={controls.reload}
          />
        )}
      </PageFrame>
      <ActionRunner actions={props.actions} onToast={props.onToast} />
    </div>
  );
}

function LanguageControlPanel(props: {
  data: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const installedLocales = asArray(props.data.installedLocales).map(String);
  const preferences = asArray(props.data.preferences).map(asRecord);
  const defaultLocale = String(props.data.defaultLocale || 'en');
  const globalPreference = preferences.find((preference) => preference.subjectKind === 'GLOBAL' && preference.subjectId === 'global');
  const currentLocale = String(globalPreference?.locale || defaultLocale);
  const localeChoices = languageLocaleChoices(props.data, currentLocale);
  const setGlobal = async (locale: string) => {
    if (!locale || locale === currentLocale) return;
    if (!window.confirm(`Set platform language to ${locale}?`)) return;
    await runLanguageAction('language.set', {
      subjectKind: 'GLOBAL',
      subjectId: 'global',
      locale
    }, 'Platform language updated.', props.onChanged, props.onToast);
  };
  return (
    <div className="page-stack">
      <Panel title="Platform Language">
        <div className="status-row">
          <StatusPill>default {defaultLocale}</StatusPill>
          <StatusPill tone={currentLocale === defaultLocale ? 'neutral' : 'ok'}>platform {currentLocale}</StatusPill>
          <StatusPill>{installedLocales.length} installed locales</StatusPill>
        </div>
        <label className="language-locale-select">
          Platform language
          <select value={currentLocale} onChange={(event) => void setGlobal(event.target.value)}>
            {localeChoices.map((locale) => <option key={locale} value={locale}>{languageLocaleLabel(props.data, locale)}</option>)}
          </select>
        </label>
      </Panel>
      <LanguageGeneratePanel onChanged={props.onChanged} onToast={props.onToast} />
      <div className="content-grid">
        <LanguageSourcePacksPanel data={props.data} onChanged={props.onChanged} onToast={props.onToast} />
        <LanguageInstalledPacksPanel data={props.data} onChanged={props.onChanged} onToast={props.onToast} />
      </div>
      <Panel title="Locale Preferences">
        <DataTable rows={preferences} />
      </Panel>
    </div>
  );
}

function LanguageGeneratePanel(props: {
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [form, setForm] = useState({
    locale: 'pt-BR',
    displayName: 'Portuguese (Brazil)',
    packId: 'community.pt-br',
    version: '0.1.0',
    fallbackLocale: 'pt',
    outDir: '',
    placeholderMode: 'todo',
    obsoleteKeyStrategy: 'keep',
    install: true,
    translate: false
  });
  const [result, setResult] = useState<unknown>(null);
  const update = (key: keyof typeof form, value: string | boolean) => setForm((current) => ({ ...current, [key]: value }));
  const submit = async (check: boolean) => {
    if (!form.locale.trim()) {
      props.onToast('warn', 'Locale is required.');
      return;
    }
    try {
      const payload = await runOperatorAction('language.generate', {
        locale: form.locale,
        outDir: form.outDir || undefined,
        packId: form.packId || undefined,
        version: form.version || undefined,
        displayName: form.displayName || undefined,
        fallbackLocale: form.fallbackLocale || undefined,
        placeholderMode: form.placeholderMode,
        obsoleteKeyStrategy: form.obsoleteKeyStrategy,
        check,
        install: form.install,
        translate: form.translate,
        scope: { kind: 'GLOBAL', subjectId: 'global' },
        confirm: true
      });
      setResult(payload);
      props.onToast('ok', check ? 'Language pack checked.' : 'Language pack generated.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  return (
    <Panel title="Generate Pack">
      <form className="form-grid" onSubmit={(event) => {
        event.preventDefault();
        void submit(false);
      }}>
        <label>Locale<input required value={form.locale} onChange={(event) => update('locale', event.target.value)} /></label>
        <label>Display name<input value={form.displayName} onChange={(event) => update('displayName', event.target.value)} /></label>
        <label>Pack ID<input value={form.packId} onChange={(event) => update('packId', event.target.value)} /></label>
        <label>Version<input value={form.version} onChange={(event) => update('version', event.target.value)} /></label>
        <label>Fallback locale<input value={form.fallbackLocale} onChange={(event) => update('fallbackLocale', event.target.value)} /></label>
        <label>Output directory<input placeholder="language-packs/pt-BR" value={form.outDir} onChange={(event) => update('outDir', event.target.value)} /></label>
        <label>Missing keys<select value={form.placeholderMode} onChange={(event) => update('placeholderMode', event.target.value)}>
          <option value="empty">Empty</option>
          <option value="todo">TODO</option>
          <option value="source">Source text</option>
        </select></label>
        <label>Obsolete keys<select value={form.obsoleteKeyStrategy} onChange={(event) => update('obsoleteKeyStrategy', event.target.value)}>
          <option value="keep">Keep</option>
          <option value="file">Move to file</option>
          <option value="prune">Prune</option>
        </select></label>
        <label className="check"><input type="checkbox" checked={form.install} onChange={(event) => update('install', event.target.checked)} />Install after generate</label>
        <label className="check"><input type="checkbox" checked={form.translate} onChange={(event) => update('translate', event.target.checked)} />Machine translate</label>
        <div className="form-actions span-2">
          <button className="primary-button" type="submit">Generate</button>
          <button className="secondary-button" type="button" onClick={() => void submit(true)}>Check</button>
        </div>
      </form>
      {result ? <JsonBlock value={result} /> : null}
    </Panel>
  );
}

function LanguageSourcePacksPanel(props: {
  data: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const packs = asArray(props.data.sourcePacks).map(asRecord);
  const install = async (pack: JsonObject) => {
    await runLanguageAction('language.install', {
      sourcePath: String(pack.sourcePath || ''),
      scope: { kind: 'GLOBAL', subjectId: 'global' }
    }, 'Language pack installed.', props.onChanged, props.onToast);
  };
  return (
    <Panel title="Source Packs">
      <div className="control-list">
        {packs.map((pack, index) => (
          <section className="language-pack-card" key={rowKey(pack, index)}>
            <h3>{String(pack.displayName || pack.directoryName || pack.locale || 'Source pack')}</h3>
            <div className="status-row">
              <StatusPill tone={pack.valid ? 'ok' : 'error'}>{pack.valid ? 'valid' : 'invalid'}</StatusPill>
              {pack.locale ? <StatusPill>{String(pack.locale)}</StatusPill> : null}
              {pack.packId ? <StatusPill>{String(pack.packId)}@{String(pack.version || '')}</StatusPill> : null}
              <StatusPill>{String(pack.installedCount ?? 0)} installed</StatusPill>
            </div>
            <p className="muted">{String(pack.relativePath || pack.sourcePath || '')}</p>
            {pack.error ? <p className="warning">{String(pack.error)}</p> : null}
            <button className="secondary-button" type="button" disabled={!pack.valid} onClick={() => void install(pack)}>Install Platform</button>
          </section>
        ))}
        {!packs.length ? <p className="muted">No source packs found.</p> : null}
      </div>
    </Panel>
  );
}

function LanguageInstalledPacksPanel(props: {
  data: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const packs = asArray(props.data.installedPacks).map(asRecord);
  const run = (actionId: string, pack: JsonObject, message: string) => runLanguageAction(actionId, {
    locale: String(pack.locale || ''),
    scope: { kind: String(pack.scopeKind || 'GLOBAL'), subjectId: String(pack.scopeId || 'global') }
  }, message, props.onChanged, props.onToast);
  const setGlobal = (pack: JsonObject) => runLanguageAction('language.set', {
    subjectKind: 'GLOBAL',
    subjectId: 'global',
    locale: String(pack.locale || '')
  }, 'Platform language updated.', props.onChanged, props.onToast);
  return (
    <Panel title="Installed Packs">
      <div className="control-list">
        {packs.map((pack, index) => (
          <section className="language-pack-card" key={rowKey(pack, index)}>
            <h3>{String(pack.displayName || pack.locale || 'Installed pack')}</h3>
            <div className="status-row">
              <StatusPill tone={pack.enabled ? 'ok' : 'warn'}>{pack.enabled ? 'enabled' : 'disabled'}</StatusPill>
              <StatusPill>{String(pack.locale || '')}</StatusPill>
              <StatusPill>{String(pack.scopeKind || '')}:{String(pack.scopeId || '')}</StatusPill>
              <StatusPill>{String(pack.packId || '')}@{String(pack.version || '')}</StatusPill>
            </div>
            <p className="muted">{String(pack.source || 'built-in')}</p>
            <div className="button-row">
              <button className="secondary-button" type="button" onClick={() => void run(pack.enabled ? 'language.disable' : 'language.enable', pack, pack.enabled ? 'Language pack disabled.' : 'Language pack enabled.')}>{pack.enabled ? 'Disable' : 'Enable'}</button>
              <button className="secondary-button" type="button" onClick={() => void setGlobal(pack)}>Set Global</button>
              <button className="danger-button" type="button" onClick={() => {
                if (window.confirm(`Delete ${String(pack.locale || '')} from ${String(pack.scopeKind || '')}:${String(pack.scopeId || '')}?`)) {
                  void run('language.uninstall', pack, 'Language pack deleted.');
                }
              }}>Delete</button>
            </div>
          </section>
        ))}
        {!packs.length ? <p className="muted">No installed packs.</p> : null}
      </div>
    </Panel>
  );
}

function ChatArchivePage(props: PageProps): ReactElement {
  const [filters, setFilters] = useState({ query: '', chatId: '', authorWid: '', since: '', until: '', limit: '50' });
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value.trim()));
  const archive = usePageData<ChatArchiveState>(`/api/v1/chat/archive?${query.toString()}`, props.refreshKey, props.onAuthLost);
  const controls = usePageData<{ controls: ControlValueResponse[] }>('/api/v1/operator-console/controls', props.refreshKey, props.onAuthLost);

  const update = (key: keyof typeof filters, value: string) => setFilters((current) => ({ ...current, [key]: value }));
  const clearFilters = () => setFilters({ query: '', chatId: '', authorWid: '', since: '', until: '', limit: '50' });

  return (
    <div className="page-stack">
      <PageFrame state={archive}>
        {(data) => {
          const chats = asArray(data.chats);
          const totalMessages = chats.reduce<number>((sum, chat) => sum + numberFrom(asRecord(chat).archivedMessageCount), 0);
          const retiredChats = chats.filter((chat) => asRecord(chat).retired === true).length;
          return (
            <>
              {data.database && !databaseOk(data.database) ? (
                <Panel title="Database Attention">
                  <KeyValueTable value={data.database} />
                </Panel>
              ) : null}
              <div className="metric-grid chat-archive-metrics">
                <Metric title="Archived Chats" value={chats.length.toLocaleString()} />
                <Metric title="Archived Messages" value={totalMessages.toLocaleString()} />
                <Metric title="Retired Chats" value={retiredChats.toLocaleString()} />
                <Metric title="Search Results" value={asArray(data.results).length.toLocaleString()} />
              </div>
              <div className="content-grid">
                <ChatArchivePolicyPanel policy={data.policy} onSaved={archive.reload} onToast={props.onToast} />
                <ChatArchiveExportPanel chats={chats} onAuthLost={props.onAuthLost} onToast={props.onToast} />
              </div>
              <Panel title="Archived Chats">
                <ChatArchiveChatList
                  chats={chats}
                  onSelectChat={(chatId) => setFilters((current) => ({ ...current, chatId }))}
                  onAuthLost={props.onAuthLost}
                  onToast={props.onToast}
                />
              </Panel>
              <Panel title="Search">
                <ChatArchiveSearchForm
                  chats={chats}
                  filters={filters}
                  results={asArray(data.results)}
                  searched={Boolean(filters.query.trim())}
                  onUpdate={update}
                  onClear={clearFilters}
                  onSearch={archive.reload}
                />
              </Panel>
            </>
          );
        }}
      </PageFrame>
      <PageFrame state={controls}>
        {(data) => (
          <ControlSections
            controls={data.controls.filter(CONTROL_PAGE_FILTERS['chat-archive'] ?? (() => false))}
            onToast={props.onToast}
            onChanged={controls.reload}
          />
        )}
      </PageFrame>
      <ActionRunner actions={props.actions} onToast={props.onToast} />
    </div>
  );
}

function ChatArchivePolicyPanel(props: {
  policy: unknown;
  onSaved: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [draft, setDraft] = useState(chatArchivePolicyDraft(props.policy));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');

  useEffect(() => {
    setDraft(chatArchivePolicyDraft(props.policy));
  }, [props.policy]);

  const save = async (nextDraft = draft) => {
    if (saving) return;
    setSaving(true);
    setStatus('Saving');
    try {
      await api('/api/v1/chat/archive-policy', {
        method: 'POST',
        bodyJson: chatArchivePolicyRequest(nextDraft, props.policy)
      });
      setStatus('Saved');
      props.onToast('ok', 'Saved Chat Archive settings.');
      props.onSaved();
    } catch (error) {
      setStatus(errorMessage(error));
      props.onToast('error', errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const update = (patch: Partial<typeof draft>, autoSave = false) => {
    const nextDraft = { ...draft, ...patch };
    setDraft(nextDraft);
    if (autoSave) {
      void save(nextDraft);
    }
  };

  return (
    <Panel title="Settings" actions={status ? <span className="saving">{status}</span> : null}>
      <form className="form-grid chat-archive-policy-form" onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}>
        <label className="check">
          <input
            type="checkbox"
            checked={draft.archiveAllManagedGroups}
            disabled={saving}
            data-chat-archive-automatic
            onChange={(event) => update({ archiveAllManagedGroups: event.target.checked }, true)}
          />
          Archive all managed groups
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={draft.communityMemberAccess}
            disabled={saving}
            onChange={(event) => update({ communityMemberAccess: event.target.checked }, true)}
          />
          Community member access
        </label>
        <label>
          Retention days
          <input
            type="number"
            min="1"
            max="3650"
            value={draft.retentionDays}
            disabled={saving}
            onChange={(event) => update({ retentionDays: event.target.value })}
            onBlur={() => void save()}
          />
        </label>
        <label className="span-2" data-chat-archive-manual-scopes>
          Manual scope IDs
          <textarea
            rows={5}
            value={draft.scopeIds}
            disabled={saving || draft.archiveAllManagedGroups}
            onChange={(event) => update({ scopeIds: event.target.value })}
            onBlur={() => void save()}
          />
        </label>
        <div className="scope-inline-meta span-2">
          <StatusPill tone={draft.archiveAllManagedGroups ? 'ok' : 'neutral'}>{draft.archiveAllManagedGroups ? 'Automatic capture' : 'Manual scopes'}</StatusPill>
          <StatusPill tone={draft.communityMemberAccess ? 'ok' : 'warn'}>{draft.communityMemberAccess ? 'Community access on' : 'Community access off'}</StatusPill>
        </div>
        <div className="form-actions span-2">
          <button className="secondary-button" type="submit" disabled={saving}>
            <Save size={16} aria-hidden />
            Save now
          </button>
        </div>
      </form>
    </Panel>
  );
}

function ChatArchiveExportPanel(props: {
  chats: unknown[];
  onAuthLost: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [form, setForm] = useState({
    chatId: '',
    format: 'html',
    since: '',
    until: ''
  });
  const [busy, setBusy] = useState(false);
  const chats = props.chats.map(asRecord).filter((chat) => typeof chat.chatId === 'string' && chat.chatId.trim());

  useEffect(() => {
    if (!chats.length) {
      setForm((current) => ({ ...current, chatId: '' }));
      return;
    }
    const firstChat = chats[0];
    if (firstChat && (!form.chatId || !chats.some((chat) => chat.chatId === form.chatId))) {
      setForm((current) => ({ ...current, chatId: String(firstChat.chatId) }));
    }
  }, [chats, form.chatId]);

  const update = (key: keyof typeof form, value: string) => setForm((current) => ({ ...current, [key]: value }));
  const exportUrl = (format = form.format) => chatArchiveExportUrl({
    chatId: form.chatId,
    format,
    since: form.since,
    until: form.until
  });

  const run = async (action: 'view' | 'download') => {
    if (!form.chatId) {
      props.onToast('warn', 'Choose a chat to export.');
      return;
    }
    setBusy(true);
    try {
      if (action === 'view') {
        await viewChatArchiveExport(exportUrl('html'), props.onAuthLost);
        props.onToast('ok', 'Chat archive opened.');
      } else {
        await downloadChatArchiveExport(exportUrl(), props.onAuthLost);
        props.onToast('ok', 'Chat archive downloaded.');
      }
    } catch (error) {
      props.onToast('error', errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  if (!chats.length) {
    return (
      <Panel title="Export">
        <p className="muted">No archived chats are available for export.</p>
      </Panel>
    );
  }

  return (
    <Panel title="Export">
      <form className="form-grid chat-archive-export-form" onSubmit={(event) => {
        event.preventDefault();
        void run('download');
      }}>
        <label className="span-2">
          Chat
          <select required value={form.chatId} onChange={(event) => update('chatId', event.target.value)}>
            {chats.map((chat) => <option key={String(chat.chatId)} value={String(chat.chatId)}>{chatArchiveTitle(chat)}</option>)}
          </select>
        </label>
        <label>
          Format
          <select value={form.format} onChange={(event) => update('format', event.target.value)}>
            <option value="html">HTML</option>
            <option value="txt">Text</option>
            <option value="json">JSON</option>
          </select>
        </label>
        <label>
          Since
          <input type="date" value={form.since} onChange={(event) => update('since', event.target.value)} />
        </label>
        <label>
          Until
          <input type="date" value={form.until} onChange={(event) => update('until', event.target.value)} />
        </label>
        <div className="form-actions span-2">
          <button className="primary-button" type="button" disabled={busy} onClick={() => void run('view')}>
            <ExternalLink size={16} aria-hidden />
            View HTML
          </button>
          <button className="secondary-button" type="submit" disabled={busy}>
            <Download size={16} aria-hidden />
            Download
          </button>
        </div>
      </form>
    </Panel>
  );
}

function ChatArchiveChatList(props: {
  chats: unknown[];
  onSelectChat: (chatId: string) => void;
  onAuthLost: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const chats = props.chats.map(asRecord).filter((chat) => typeof chat.chatId === 'string' && chat.chatId.trim());
  if (!chats.length) {
    return <p className="muted">No archived chats yet.</p>;
  }
  const groups = new Map<string, JsonObject[]>();
  for (const chat of chats) {
    const key = String(chat.communityDisplayName || chat.communityChatId || 'No community');
    groups.set(key, [...(groups.get(key) ?? []), chat]);
  }
  return (
    <div className="archive-community-list">
      {Array.from(groups.entries()).map(([community, communityChats]) => (
        <section className="archive-community" key={community}>
          <h3>{community}</h3>
          <div className="archive-chat-list">
            {communityChats.map((chat) => (
              <ChatArchiveChatRow
                key={String(chat.chatId)}
                chat={chat}
                onSelectChat={props.onSelectChat}
                onAuthLost={props.onAuthLost}
                onToast={props.onToast}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function ChatArchiveChatRow(props: {
  chat: JsonObject;
  onSelectChat: (chatId: string) => void;
  onAuthLost: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const chatId = String(props.chat.chatId);
  const run = async (action: 'view' | 'download', format: 'html' | 'txt' | 'json') => {
    try {
      const url = chatArchiveExportUrl({ chatId, format });
      if (action === 'view') {
        await viewChatArchiveExport(url, props.onAuthLost);
        props.onToast('ok', 'Chat archive opened.');
      } else {
        await downloadChatArchiveExport(url, props.onAuthLost);
        props.onToast('ok', 'Chat archive downloaded.');
      }
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  return (
    <article className="archive-chat-row">
      <div>
        <strong>{chatArchiveTitle(props.chat)}</strong>
        <div className="muted archive-chat-meta">
          <span>{chatId}</span>
          <span>{numberFrom(props.chat.archivedMessageCount).toLocaleString()} messages</span>
          <span>{formatDateTime(props.chat.lastMessageAt)}</span>
          {props.chat.retired === true ? <span>retired</span> : null}
        </div>
      </div>
      <div className="archive-chat-actions">
        <button className="secondary-button" type="button" onClick={() => props.onSelectChat(chatId)}>
          <Search size={16} aria-hidden />
          Search
        </button>
        <button className="primary-button" type="button" data-chat-archive-view onClick={() => void run('view', 'html')}>
          <ExternalLink size={16} aria-hidden />
          View HTML
        </button>
        <button className="secondary-button" type="button" data-chat-archive-download onClick={() => void run('download', 'html')}>
          <Download size={16} aria-hidden />
          Download HTML
        </button>
        <button className="secondary-button" type="button" data-chat-archive-download onClick={() => void run('download', 'txt')}>
          <Download size={16} aria-hidden />
          Download TXT
        </button>
      </div>
    </article>
  );
}

function ChatArchiveSearchForm(props: {
  chats: unknown[];
  filters: ChatArchiveSearchFilters;
  results: unknown[];
  searched: boolean;
  onUpdate: (key: keyof ChatArchiveSearchFilters, value: string) => void;
  onClear: () => void;
  onSearch: () => void;
}): ReactElement {
  const chats = props.chats.map(asRecord).filter((chat) => typeof chat.chatId === 'string' && chat.chatId.trim());
  return (
    <>
      <form className="toolbar-form chat-archive-search-form" onSubmit={(event) => {
        event.preventDefault();
        props.onSearch();
      }}>
        <label>
          Query
          <input type="search" placeholder="Search text" value={props.filters.query} onChange={(event) => props.onUpdate('query', event.target.value)} />
        </label>
        <label>
          Chat
          <select value={props.filters.chatId} onChange={(event) => props.onUpdate('chatId', event.target.value)}>
            <option value="">All readable chats</option>
            {chats.map((chat) => <option key={String(chat.chatId)} value={String(chat.chatId)}>{chatArchiveTitle(chat)}</option>)}
          </select>
        </label>
        <label>
          Author WID
          <input placeholder="user@c.us" value={props.filters.authorWid} onChange={(event) => props.onUpdate('authorWid', event.target.value)} />
        </label>
        <label>
          Since
          <input type="date" value={props.filters.since} onChange={(event) => props.onUpdate('since', event.target.value)} />
        </label>
        <label>
          Until
          <input type="date" value={props.filters.until} onChange={(event) => props.onUpdate('until', event.target.value)} />
        </label>
        <label>
          Limit
          <input type="number" min="1" max="100" value={props.filters.limit} onChange={(event) => props.onUpdate('limit', event.target.value)} />
        </label>
        <div className="form-actions span-all">
          <button className="primary-button" type="submit"><Search size={16} aria-hidden />Search</button>
          <button className="secondary-button" type="button" onClick={props.onClear}>Clear</button>
        </div>
      </form>
      <ChatArchiveResults results={props.results} searched={props.searched} />
    </>
  );
}

function ChatArchiveResults(props: { results: unknown[]; searched: boolean }): ReactElement {
  if (!props.searched) {
    return <p className="muted">No search query active.</p>;
  }
  if (!props.results.length) {
    return <p className="muted">No archived messages matched that search.</p>;
  }
  return (
    <div className="archive-result-list">
      {props.results.map((result, index) => {
        const record = asRecord(result);
        return (
          <article className="archive-result-row" key={rowKey(record, index)}>
            <div className="archive-result-head">
              <strong>{String(record.chatDisplayName || record.chatId || 'Archived chat')}</strong>
              <span className="muted">{formatDateTime(record.timestamp)}</span>
              <span className="muted">{chatArchiveAuthorLabel(record)}</span>
            </div>
            <p>{String(record.bodyText ?? '')}</p>
          </article>
        );
      })}
    </div>
  );
}

function ProfilesPage(props: ActionPageProps): ReactElement {
  const profiles = usePageData<LauncherState>('/api/v1/profiles', props.refreshKey, props.onAuthLost);
  const connection = usePageData<WhatsappConnectionState>('/api/v1/wa-accounts-bot-profiles/connection', props.refreshKey, props.onAuthLost);

  return (
    <div className="page-stack">
      <PageFrame state={profiles}>
        {(data) => (
          <>
            <CreateProfilePanel onCreated={profiles.reload} onToast={props.onToast} />
            <WaAccountManager
              profiles={data.profiles}
              onChanged={profiles.reload}
              onToast={props.onToast}
            />
            <div className="profile-grid">
              {data.profiles.map((profile) => (
                <ProfileCard
                  key={profile.envFile}
                  profile={profile}
                  connection={connection.data?.envFile === profile.envFile ? connection.data : undefined}
                  onChanged={() => {
                    profiles.reload();
                    connection.reload();
                  }}
                  onToast={props.onToast}
                />
              ))}
            </div>
            <Panel title="Launcher Logs">
              <pre className="log-block">{data.launcher.logs || 'No launcher logs.'}</pre>
            </Panel>
          </>
        )}
      </PageFrame>
      <ActionRunner actions={props.actions} onToast={props.onToast} />
    </div>
  );
}

function GroupsScopesPage(props: ActionPageProps): ReactElement {
  const groups = usePageData<JsonObject>('/api/v1/groups', props.refreshKey, props.onAuthLost);
  const scopes = usePageData<unknown[]>('/api/v1/scopes', props.refreshKey, props.onAuthLost);
  const tree = usePageData<JsonObject>('/api/v1/scopes/tree', props.refreshKey, props.onAuthLost);
  const policy = usePageData<JsonObject>('/api/v1/chat/archive-policy', props.refreshKey, props.onAuthLost);
  const pluginStore = usePageData<JsonObject>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const language = usePageData<JsonObject>('/api/v1/language-packs/control-panel', props.refreshKey, props.onAuthLost);
  const permissions = usePageData<JsonObject>('/api/v1/permissions', props.refreshKey, props.onAuthLost);
  const reloadAll = () => {
    groups.reload();
    scopes.reload();
    tree.reload();
    policy.reload();
    pluginStore.reload();
    language.reload();
    permissions.reload();
  };
  return (
    <div className="page-stack">
      <PageFrame state={scopes}>
        {(scopeRows) => (
          <PageFrame state={groups}>
            {(groupData) => (
              <PageFrame state={policy}>
                {(policyData) => (
                  <PageFrame state={pluginStore}>
                    {(pluginData) => (
                      <PageFrame state={language}>
                        {(languageData) => (
                          <PageFrame state={permissions}>
                            {(permissionData) => (
                              <GroupsScopesDashboard
                                groups={asArray(groupData.groups)}
                                scopes={scopeRows}
                                database={groupData.database}
                                archivePolicy={asRecord(policyData.policy ?? policyData)}
                                pluginStore={pluginData}
                                languageData={languageData}
                                roleNames={permissionRoleNames(permissionData)}
                                onChanged={reloadAll}
                                onToast={props.onToast}
                              />
                            )}
                          </PageFrame>
                        )}
                      </PageFrame>
                    )}
                  </PageFrame>
                )}
              </PageFrame>
            )}
          </PageFrame>
        )}
      </PageFrame>
      <PageFrame state={tree}>
        {(data) => (
          <Panel title="Scope Tree">
            <ScopeTree roots={asArray(data.roots)} />
          </Panel>
        )}
      </PageFrame>
      <PageFrame state={policy}>
        {(data) => (
          <Panel title="Archive Policy">
            <JsonBlock value={data} />
          </Panel>
        )}
      </PageFrame>
      <ActionRunner actions={props.actions} onToast={props.onToast} />
    </div>
  );
}

function GroupsScopesDashboard(props: {
  groups: unknown[];
  scopes: unknown[];
  database: unknown;
  archivePolicy: JsonObject;
  pluginStore: JsonObject;
  languageData: JsonObject;
  roleNames: string[];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const scopeRows = props.scopes.map(asRecord);
  const groupRows = props.groups.map(asRecord);
  const [scopeId, setScopeId] = useState('');
  const selectedScope = scopeRows.find((scope) => scope.id === scopeId) ?? scopeRows.find((scope) => scope.kind !== 'GLOBAL') ?? scopeRows[0] ?? null;
  const effectiveScopeId = selectedScope ? String(selectedScope.id) : '';

  useEffect(() => {
    if (!scopeId && selectedScope?.id) {
      setScopeId(String(selectedScope.id));
    }
  }, [scopeId, selectedScope]);

  return (
    <>
      {props.database && !databaseOk(props.database) ? (
        <Panel title="Database Attention">
          <KeyValueTable value={props.database} />
        </Panel>
      ) : null}
      <Panel title="Current Scope Groups">
        <div className="group-scope-toolbar">
          <label>
            Current scope
            <select value={effectiveScopeId} disabled={!scopeRows.length} onChange={(event) => setScopeId(event.target.value)}>
              {scopeRows.map((scope) => <option key={String(scope.id)} value={String(scope.id)}>{scopeLabel(scope)}</option>)}
            </select>
          </label>
          <CreateScopeForm onChanged={props.onChanged} onToast={props.onToast} />
          <button className="secondary-button" type="button" onClick={() => void runGroupsScopesAction('group.discover', {}, 'Group list refreshed.', props.onChanged, props.onToast)}>
            <RefreshCw size={16} aria-hidden />
            Refresh List
          </button>
        </div>
        <div className="scope-group-inventory">
          {groupRows.map((group, index) => (
            <ScopeGroupRow
              key={String(group.chatId || index)}
              group={group}
              currentScopeId={effectiveScopeId}
              onChanged={props.onChanged}
              onToast={props.onToast}
            />
          ))}
          {!groupRows.length ? <p className="muted">No groups are in the registry. Refresh the list after the bot runtime is running.</p> : null}
        </div>
      </Panel>
      <Panel title="Scope Inventory">
        <DataTable rows={scopeRows.map(scopeInventoryRow)} />
      </Panel>
      <ScopeDeletePanel
        scopes={scopeRows}
        onChanged={props.onChanged}
        onToast={props.onToast}
      />
      <Panel title="Scope Details">
        <div className="scope-card-grid">
          {scopeRows.map((scope, index) => (
            <ScopeDetailCard
              key={String(scope.id || index)}
              scope={scope}
              archivePolicy={props.archivePolicy}
              pluginStore={props.pluginStore}
              languageData={props.languageData}
              roleNames={props.roleNames}
              onChanged={props.onChanged}
              onToast={props.onToast}
            />
          ))}
        </div>
      </Panel>
    </>
  );
}

function CreateScopeForm(props: {
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [kind, setKind] = useState('SINGLE_GROUP');
  const [name, setName] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      props.onToast('warn', 'Scope name is required.');
      return;
    }
    await runGroupsScopesAction('group.newScope', { kind, name }, 'Scope created.', props.onChanged, props.onToast);
    setName('');
  };
  return (
    <form className="inline-form" onSubmit={(event) => void submit(event)}>
      <select value={kind} onChange={(event) => setKind(event.target.value)}>
        <option value="SINGLE_GROUP">Single group</option>
        <option value="GROUP_BUNDLE">Group bundle</option>
        <option value="COMMUNITY_LIKE">Community-like</option>
        <option value="STANDALONE_GROUP">Standalone group</option>
        <option value="GLOBAL">Global</option>
      </select>
      <input value={name} placeholder="New scope name" onChange={(event) => setName(event.target.value)} />
      <button className="secondary-button" type="submit">Create scope</button>
    </form>
  );
}

function ScopeGroupRow(props: {
  group: JsonObject;
  currentScopeId: string;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const chatId = String(props.group.chatId || '');
  const attached = Boolean(props.currentScopeId && asArray(props.group.scopes).some((scope) => asRecord(scope).id === props.currentScopeId));
  const scopeNames = asArray(props.group.scopes).map((scope) => String(asRecord(scope).name || asRecord(scope).id || '')).filter(Boolean).join(', ') || 'none';
  const changeMembership = async () => {
    const actionId = attached ? 'group.detach' : 'group.attach';
    const verb = attached ? 'Remove' : 'Add';
    if (!window.confirm(`${verb} ${chatId} ${attached ? 'from' : 'to'} scope ${props.currentScopeId}?`)) return;
    await runGroupsScopesAction(actionId, { scopeId: props.currentScopeId, chatId }, attached ? 'Group removed from current scope.' : 'Group added to current scope.', props.onChanged, props.onToast);
  };
  const setMode = async (mode: string) => {
    if (!window.confirm(`Set ${chatId} management mode to ${mode}?`)) return;
    await runGroupsScopesAction('group.mode', { chatId, mode }, 'Group mode updated.', props.onChanged, props.onToast);
  };
  return (
    <div className="scope-group-inventory-row">
      <div className="scope-group-main">
        <b>{String(props.group.displayName || chatId)}</b>
        <span className="muted">{chatId}</span>
        <span className="muted">Scopes: {scopeNames}</span>
      </div>
      <div className="scope-group-status">
        <StatusPill tone={props.group.enrollmentStatus === 'ENROLLED' ? 'ok' : 'warn'}>{String(props.group.enrollmentStatus || 'unknown')}</StatusPill>
        <select value={String(props.group.managementMode || 'OBSERVE')} onChange={(event) => void setMode(event.target.value)}>
          <option value="OBSERVE">OBSERVE</option>
          <option value="ASSIST">ASSIST</option>
          <option value="MANAGE">MANAGE</option>
        </select>
      </div>
      <button className={attached ? 'danger-button' : 'secondary-button'} type="button" disabled={!props.currentScopeId || !chatId} onClick={() => void changeMembership()}>
        {attached ? 'Remove' : 'Add'}
      </button>
    </div>
  );
}

function ScopeTree(props: { roots: unknown[] }): ReactElement {
  if (!props.roots.length) return <p className="muted">No scopes found.</p>;
  return <div className="scope-tree">{props.roots.map((root, index) => <ScopeTreeNode key={rowKey(root, index)} node={asRecord(root)} />)}</div>;
}

function ScopeTreeNode(props: { node: JsonObject }): ReactElement {
  return (
    <div className="scope-tree-node">
      <b>{String(props.node.name || props.node.id || 'Scope')}</b>
      <span className="muted">{String(props.node.kind || '')} {String(props.node.id || '')}</span>
      {asArray(props.node.children).map((child, index) => <ScopeTreeNode key={rowKey(child, index)} node={asRecord(child)} />)}
    </div>
  );
}

function ScopeDeletePanel(props: {
  scopes: JsonObject[];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement | null {
  const deletable = props.scopes.filter((scope) => String(scope.kind || '') !== 'GLOBAL');
  const [scopeId, setScopeId] = useState(String(deletable[0]?.id || ''));
  const [options, setOptions] = useState({
    detachGroups: false,
    deleteChildren: false,
    clearPluginConfig: false,
    clearPermissions: false,
    clearRuntimeData: false
  });

  useEffect(() => {
    if (!scopeId && deletable[0]?.id) {
      setScopeId(String(deletable[0].id));
    }
  }, [scopeId, deletable]);

  if (!deletable.length) {
    return null;
  }

  const update = (key: keyof typeof options, value: boolean) => setOptions((current) => ({ ...current, [key]: value }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const scope = deletable.find((candidate) => candidate.id === scopeId);
    if (!scopeId || !scope) {
      props.onToast('warn', 'Choose a scope to delete.');
      return;
    }
    if (!window.confirm(`Delete scope ${String(scope.name || scopeId)}?`)) return;
    await runGroupsScopesAction('scope.delete', { scopeId, ...options }, 'Scope deleted.', props.onChanged, props.onToast);
  };

  return (
    <Panel title="Delete Scope">
      <form className="form-grid compact" onSubmit={(event) => void submit(event)}>
        <label className="span-2">
          Scope
          <select value={scopeId} onChange={(event) => setScopeId(event.target.value)}>
            {deletable.map((scope) => <option key={String(scope.id)} value={String(scope.id)}>{scopeLabel(scope)}</option>)}
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={options.detachGroups} onChange={(event) => update('detachGroups', event.target.checked)} />Detach groups</label>
        <label className="check"><input type="checkbox" checked={options.deleteChildren} onChange={(event) => update('deleteChildren', event.target.checked)} />Delete children</label>
        <label className="check"><input type="checkbox" checked={options.clearPluginConfig} onChange={(event) => update('clearPluginConfig', event.target.checked)} />Clear plugin config</label>
        <label className="check"><input type="checkbox" checked={options.clearPermissions} onChange={(event) => update('clearPermissions', event.target.checked)} />Clear permissions</label>
        <label className="check"><input type="checkbox" checked={options.clearRuntimeData} onChange={(event) => update('clearRuntimeData', event.target.checked)} />Clear runtime data</label>
        <div className="form-actions span-2">
          <button className="danger-button" type="submit"><Trash2 size={16} aria-hidden />Delete Scope</button>
        </div>
      </form>
    </Panel>
  );
}

function ScopeDetailCard(props: {
  scope: JsonObject;
  archivePolicy: JsonObject;
  pluginStore: JsonObject;
  languageData: JsonObject;
  roleNames: string[];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const scopeId = String(props.scope.id || '');
  return (
    <section className="scope-card">
      <header className="scope-card-head">
        <div>
          <h3>{String(props.scope.name || props.scope.id || 'Scope')}</h3>
          <p className="muted">{String(props.scope.kind || '')} / {String(props.scope.id || '')}</p>
        </div>
        <div className="scope-counts">
          <StatusPill>{String(asArray(props.scope.groups).length || props.scope.groupCount || 0)} groups</StatusPill>
          <StatusPill tone={enabledCount(asArray(props.scope.pluginInstances)) ? 'ok' : 'neutral'}>{enabledCount(asArray(props.scope.pluginInstances))} plugins</StatusPill>
          <StatusPill>{asArray(props.scope.roleAssignments).length + asArray(props.scope.permissionOverrides).length} permissions</StatusPill>
        </div>
      </header>
      <ScopeCardSection title="Groups" rows={asArray(props.scope.groups)} />
      <details className="scope-card-section" open>
        <summary>Plugins</summary>
        <ScopePluginControls
          scope={props.scope}
          pluginStore={props.pluginStore}
          onChanged={props.onChanged}
          onToast={props.onToast}
        />
      </details>
      <details className="scope-card-section">
        <summary>Roles ({asArray(props.scope.roleAssignments).length})</summary>
        <ScopeRoleControls
          scopeId={scopeId}
          assignments={asArray(props.scope.roleAssignments)}
          roleNames={props.roleNames}
          onChanged={props.onChanged}
          onToast={props.onToast}
        />
      </details>
      <ScopeCardSection title="Permission Overrides" rows={asArray(props.scope.permissionOverrides)} />
      <details className="scope-card-section">
        <summary>Language</summary>
        <ScopeLanguageControl
          scope={props.scope}
          languageData={props.languageData}
          onChanged={props.onChanged}
          onToast={props.onToast}
        />
      </details>
      <details className="scope-card-section">
        <summary>Chat Archive</summary>
        <ScopeArchiveControl
          scope={props.scope}
          archivePolicy={props.archivePolicy}
          onChanged={props.onChanged}
          onToast={props.onToast}
        />
      </details>
      <ScopeCardSection title="Flow Sessions" rows={asArray(props.scope.flowSessions)} />
      <ScopeCardSection title="Access Records" rows={asArray(props.scope.accessRecords)} />
      <ScopeCardSection title="Community Policies" rows={asArray(props.scope.communityPolicies)} />
      <ScopeCardSection title="Recent Audit" rows={asArray(props.scope.auditLogs)} />
    </section>
  );
}

function ScopePluginControls(props: {
  scope: JsonObject;
  pluginStore: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const rows = scopePluginControlRows(props.scope, props.pluginStore);
  if (!rows.length) {
    return <p className="muted">No downloaded plugins are available.</p>;
  }
  return (
    <div className="scope-plugin-list">
      {rows.map((row) => (
        <ScopePluginControlRow
          key={row.pluginId}
          scopeId={String(props.scope.id || '')}
          plugin={row.plugin}
          instance={row.instance}
          quotaUsages={scopePluginQuotaUsages(props.scope, row.pluginId)}
          onChanged={props.onChanged}
          onToast={props.onToast}
        />
      ))}
    </div>
  );
}

function ScopePluginControlRow(props: {
  scopeId: string;
  plugin: JsonObject;
  instance: JsonObject | null;
  quotaUsages: unknown[];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const pluginId = String(props.plugin.pluginId || props.instance?.pluginId || '');
  const enabled = props.instance?.enabled === true;
  const run = async (action: 'enable' | 'disable') => {
    if (!pluginId || !props.scopeId) return;
    if (!window.confirm(`${action === 'enable' ? 'Enable' : 'Disable'} ${pluginId} for ${props.scopeId}?`)) return;
    try {
      await api(`/api/v1/plugins/scopes/${action}`, {
        method: 'POST',
        bodyJson: { pluginId, scopeId: props.scopeId }
      });
      props.onToast('ok', `Plugin ${action}d for scope.`);
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <section className="scope-plugin-row">
      <div className="scope-plugin-title">
        <span>
          <b>{pluginDisplayName(props.plugin)}</b>
          <small>{pluginId}</small>
        </span>
        <StatusPill tone={enabled ? 'ok' : 'warn'}>{enabled ? 'Enabled' : 'Disabled'}</StatusPill>
      </div>
      <div className="button-row">
        <button className="secondary-button" type="button" disabled={enabled} onClick={() => void run('enable')}>Enable</button>
        <button className="danger-button" type="button" disabled={!enabled} onClick={() => void run('disable')}>Disable</button>
      </div>
      {props.instance ? (
        <ScopePluginConfigEditor
          pluginId={pluginId}
          scopeId={props.scopeId}
          config={props.instance.configJson}
          onChanged={props.onChanged}
          onToast={props.onToast}
        />
      ) : (
        <p className="muted">Enable this plugin before editing its scope config.</p>
      )}
      <ScopePluginQuotaList rows={props.quotaUsages} />
    </section>
  );
}

function ScopePluginConfigEditor(props: {
  pluginId: string;
  scopeId: string;
  config: unknown;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [draft, setDraft] = useState<JsonObject>({ ...asRecord(props.config) });
  const [rawDraft, setRawDraft] = useState(JSON.stringify(props.config ?? {}, null, 2));
  const [status, setStatus] = useState('Auto-save on blur/change');

  useEffect(() => {
    setDraft({ ...asRecord(props.config) });
    setRawDraft(JSON.stringify(props.config ?? {}, null, 2));
    setStatus('Auto-save on blur/change');
  }, [props.config]);

  const saveConfig = async (config: unknown, message = 'Scope plugin config saved.') => {
    setStatus('Saving');
    try {
      await api('/api/v1/plugins/scopes/config', {
        method: 'POST',
        bodyJson: { pluginId: props.pluginId, scopeId: props.scopeId, config }
      });
      setStatus('Saved');
      setDraft({ ...asRecord(config) });
      setRawDraft(JSON.stringify(config ?? {}, null, 2));
      props.onToast('ok', message);
      props.onChanged();
    } catch (error) {
      setStatus(errorMessage(error));
      props.onToast('error', errorMessage(error));
    }
  };
  const saveField = async (key: string, value: unknown) => {
    const nextConfig = { ...draft, [key]: value };
    setDraft(nextConfig);
    await saveConfig(nextConfig, `${key} saved.`);
  };
  const saveRaw = async () => {
    let config: unknown;
    try {
      config = rawDraft.trim() ? JSON.parse(rawDraft) : {};
    } catch (error) {
      setStatus(`Invalid JSON: ${errorMessage(error)}`);
      return;
    }
    await saveConfig(config);
  };
  const entries = Object.entries(draft);

  return (
    <div className="scope-plugin-config">
      {entries.length ? (
        <div className="scope-plugin-config-fields">
          {entries.map(([key, value]) => (
            <ScopePluginConfigField
              key={key}
              name={key}
              value={value}
              onChange={(nextValue) => setDraft((current) => ({ ...current, [key]: nextValue }))}
              onSave={(nextValue) => void saveField(key, nextValue)}
            />
          ))}
        </div>
      ) : (
        <p className="muted">No configurable quota/config fields reported.</p>
      )}
      <details className="scope-plugin-raw-config">
        <summary>Advanced Raw JSON</summary>
        <label>
          Config JSON
          <textarea rows={5} value={rawDraft} onChange={(event) => setRawDraft(event.target.value)} onBlur={() => void saveRaw()} />
        </label>
        <div className="form-actions">
          <button className="secondary-button" type="button" onClick={() => void saveRaw()}><Save size={16} aria-hidden />Save config</button>
        </div>
      </details>
      {status ? <span className="saving">{status}</span> : null}
    </div>
  );
}

function ScopePluginConfigField(props: {
  name: string;
  value: unknown;
  onChange: (value: unknown) => void;
  onSave: (value: unknown) => void;
}): ReactElement {
  const kind = useRef<PluginConfigFieldKind>(pluginConfigInputKind(props.name, props.value)).current;
  const [jsonError, setJsonError] = useState('');

  useEffect(() => {
    setJsonError('');
  }, [props.name]);

  if (kind === 'boolean') {
    return (
      <label className="check">
        <input
          type="checkbox"
          checked={Boolean(props.value)}
          onChange={(event) => {
            props.onChange(event.target.checked);
            props.onSave(event.target.checked);
          }}
        />
        {props.name}
      </label>
    );
  }
  if (kind === 'json') {
    return (
      <label className="span-all">
        {props.name}
        <textarea
          rows={3}
          value={formatPluginConfigDraft(props.value, 'json')}
          onChange={(event) => props.onChange(event.target.value)}
          onBlur={(event) => {
            try {
              const parsed = event.target.value.trim() ? JSON.parse(event.target.value) : null;
              setJsonError('');
              props.onSave(parsed);
            } catch (error) {
              setJsonError(`Invalid JSON: ${errorMessage(error)}`);
            }
          }}
        />
        {jsonError ? <span className="form-error">{jsonError}</span> : null}
      </label>
    );
  }
  return (
    <label>
      {props.name}
      <input
        type={kind === 'number' ? 'number' : 'text'}
        value={formatPluginConfigDraft(props.value, kind)}
        onChange={(event) => props.onChange(event.target.value)}
        onBlur={(event) => props.onSave(kind === 'number' ? Number(event.target.value || 0) : event.target.value)}
      />
    </label>
  );
}

function ScopePluginQuotaList(props: { rows: unknown[] }): ReactElement {
  if (!props.rows.length) {
    return <p className="muted">No Plugin Quotas usage reported.</p>;
  }
  return (
    <div className="scope-quota-list" aria-label="Plugin Quotas">
      {props.rows.map((row, index) => {
        const quota = asRecord(row);
        return (
          <div className="scope-quota-row" key={rowKey(row, index)}>
            <span>
              <b>{String(quota.provider || quota.quotaProvider || 'quota')}</b>
              <small>
                {[quota.periodKind, quota.periodKey, scopeQuotaIdentity(quota.identity)].filter(Boolean).map(String).join(' / ')}
              </small>
            </span>
            <StatusPill>{String(quota.requestCount ?? quota.count ?? 0)} requests</StatusPill>
          </div>
        );
      })}
    </div>
  );
}

function ScopeRoleControls(props: {
  scopeId: string;
  assignments: unknown[];
  roleNames: string[];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  if (!props.assignments.length) {
    return <p className="muted">No role assignments.</p>;
  }
  return (
    <div className="scope-role-list">
      {props.assignments.map((assignment, index) => (
        <ScopeRoleRow
          key={rowKey(assignment, index)}
          scopeId={props.scopeId}
          assignment={asRecord(assignment)}
          roleNames={props.roleNames}
          onChanged={props.onChanged}
          onToast={props.onToast}
        />
      ))}
    </div>
  );
}

function ScopeRoleRow(props: {
  scopeId: string;
  assignment: JsonObject;
  roleNames: string[];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const identity = asRecord(props.assignment.identity);
  const targetWid = String(identity.wid || props.assignment.principalWid || props.assignment.targetWid || '');
  const currentRole = String(props.assignment.roleName || '');
  const roles = uniqueStrings([currentRole, ...props.roleNames].filter(Boolean));
  const [value, setValue] = useState(currentRole || 'none');

  useEffect(() => {
    setValue(currentRole || 'none');
  }, [currentRole]);

  const save = async (nextRole: string) => {
    if (!targetWid || !props.scopeId || nextRole === currentRole) return;
    if (!window.confirm(`Change ${targetWid} from ${currentRole || 'none'} to ${nextRole}?`)) {
      setValue(currentRole || 'none');
      return;
    }
    try {
      if (currentRole) {
        await runOperatorAction('permission.revoke', {
          targetWid,
          roleName: currentRole,
          scopeId: props.scopeId,
          confirm: true
        });
      }
      if (nextRole !== 'none') {
        await runOperatorAction('permission.grant', {
          targetWid,
          roleName: nextRole,
          scopeId: props.scopeId,
          confirm: true
        });
      }
      props.onToast('ok', 'Scope role saved.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
      setValue(currentRole || 'none');
    }
  };

  return (
    <div className="scope-role-row">
      <span>
        <b>{String(identity.displayName || props.assignment.principalDisplayName || targetWid || 'Unknown identity')}</b>
        <small>{targetWid}</small>
      </span>
      <select disabled={!targetWid} value={value} onChange={(event) => {
        setValue(event.target.value);
        void save(event.target.value);
      }}>
        <option value="none">none</option>
        {roles.map((roleName) => <option key={roleName} value={roleName}>{roleName}</option>)}
      </select>
    </div>
  );
}

function ScopeLanguageControl(props: {
  scope: JsonObject;
  languageData: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const scopeId = String(props.scope.id || '');
  const currentLocale = scopeCurrentLocale(props.scope, props.languageData);
  const choices = scopeLanguageChoices(props.scope, props.languageData, currentLocale);
  if (!scopeId || !choices.length) {
    return <p className="muted">No language locales are available.</p>;
  }
  const save = async (locale: string, sourcePath: string) => {
    if (!locale || locale === currentLocale) return;
    const verb = sourcePath ? `Install ${locale} for ${scopeId} and set it as scope language?` : `Set ${scopeId} language to ${locale}?`;
    if (!window.confirm(verb)) return;
    try {
      if (sourcePath) {
        await runOperatorAction('language.install', {
          sourcePath,
          scope: { kind: 'SCOPE', subjectId: scopeId },
          confirm: true
        });
      }
      await runOperatorAction('language.set', {
        subjectKind: 'SCOPE',
        subjectId: scopeId,
        locale,
        confirm: true
      });
      props.onToast('ok', sourcePath ? 'Scope language pack installed and selected.' : 'Scope language saved.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <div className="scope-language-form">
      <label>
        Scope language
        <select defaultValue={currentLocale} onChange={(event) => void save(event.target.value, event.target.selectedOptions[0]?.dataset.sourcePath || '')}>
          {choices.map((choice) => (
            <option key={`${choice.locale}:${choice.sourcePath || 'installed'}`} value={choice.locale} data-source-path={choice.sourcePath || ''}>
              {choice.label}
            </option>
          ))}
        </select>
      </label>
      <DataTable rows={[...asArray(props.scope.languagePacks), ...asArray(props.scope.localePreferences)]} />
    </div>
  );
}

function ScopeArchiveControl(props: {
  scope: JsonObject;
  archivePolicy: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const scopeId = String(props.scope.id || '');
  const policy = props.archivePolicy;
  const automatic = policy.archiveAllManagedGroups !== false;
  const scopeIds = new Set(asArray(policy.scopeIds).map(String));
  const included = automatic || scopeIds.has(scopeId);
  const scopePolicy = scopeArchivePolicy(policy, scopeId);
  const retentionDays = Number(policy.retentionDays || 90);

  const save = async (nextPolicy: JsonObject, message: string) => {
    try {
      await api('/api/v1/chat/archive-policy', {
        method: 'POST',
        bodyJson: nextPolicy
      });
      props.onToast('ok', message);
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  const toggleIncluded = async (checked: boolean) => {
    const nextScopeIds = new Set(scopeIds);
    if (checked) nextScopeIds.add(scopeId);
    else nextScopeIds.delete(scopeId);
    await save({ ...policy, scopeIds: [...nextScopeIds] }, 'Archive scope selection saved.');
  };
  const updatePolicyKey = async (key: string, value: unknown) => {
    const dangerous = ['includeCommands', 'includeBotMessages', 'includePrivateChats'].includes(key);
    if (dangerous && !window.confirm('This changes what chat content is captured into the archive. Continue?')) return;
    if (key === 'retentionDays') {
      await save({ ...policy, retentionDays: value }, 'Archive retention saved.');
      return;
    }
    await save({
      ...policy,
      scopePolicies: {
        ...asRecord(policy.scopePolicies),
        [scopeId]: {
          ...scopePolicy,
          [key]: value
        }
      }
    }, 'Archive scope policy saved.');
  };

  if (!scopeId) {
    return <p className="muted">Scope id unavailable.</p>;
  }

  return (
    <div className="scope-archive-form">
      <label className="check">
        <input type="checkbox" disabled={automatic} defaultChecked={included} onChange={(event) => void toggleIncluded(event.target.checked)} />
        Archive this scope
      </label>
      <label>
        Retention days
        <input type="number" min="1" max="3650" defaultValue={retentionDays} onBlur={(event) => void updatePolicyKey('retentionDays', Number(event.target.value || retentionDays))} />
      </label>
      <label className="check">
        <input type="checkbox" defaultChecked={Boolean(scopePolicy.includeCommands)} onChange={(event) => void updatePolicyKey('includeCommands', event.target.checked)} />
        Include commands
      </label>
      <label className="check">
        <input type="checkbox" defaultChecked={Boolean(scopePolicy.includeBotMessages)} onChange={(event) => void updatePolicyKey('includeBotMessages', event.target.checked)} />
        Include bot messages
      </label>
      <label className="check">
        <input type="checkbox" defaultChecked={Boolean(scopePolicy.includePrivateChats)} onChange={(event) => void updatePolicyKey('includePrivateChats', event.target.checked)} />
        Include private chats
      </label>
      <div className="scope-inline-meta">
        <StatusPill tone={automatic ? 'ok' : 'neutral'}>{automatic ? 'Automatic capture' : 'Manual capture'}</StatusPill>
        <StatusPill tone={included ? 'ok' : 'warn'}>{included ? 'Scope archived' : 'Scope not archived'}</StatusPill>
        <StatusPill>{retentionDays} retention days</StatusPill>
      </div>
    </div>
  );
}

function ScopeCardSection(props: { title: string; rows: unknown[] }): ReactElement {
  return (
    <details className="scope-card-section">
      <summary>{props.title} ({props.rows.length})</summary>
      <DataTable rows={props.rows} />
    </details>
  );
}

function PluginStorePage(props: ActionPageProps & { mode: 'pluginCatalog' | 'pluginManagement'; selectedPluginId?: string | undefined }): ReactElement {
  const store = usePageData<JsonObject>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  const scopes = usePageData<unknown[]>('/api/v1/scopes', props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={store}>
      {(data) => (
        <>
          {props.mode === 'pluginCatalog' ? (
            <PluginCatalogSurface data={data} onChanged={store.reload} onToast={props.onToast} />
          ) : (
            <PageFrame state={scopes}>
              {(scopeRows) => (
                <PluginManagementSurface
                  data={data}
                  scopes={scopeRows}
                  selectedPluginId={props.selectedPluginId ?? ''}
                  refreshKey={props.refreshKey}
                  onChanged={() => {
                    store.reload();
                    scopes.reload();
                  }}
                  onAuthLost={props.onAuthLost}
                  onToast={props.onToast}
                />
              )}
            </PageFrame>
          )}
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </>
      )}
    </PageFrame>
  );
}

function PluginCatalogSurface(props: {
  data: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  return (
    <div className="content-grid">
      <Panel title="Available Plugins">
        <DataTable rows={asArray(props.data.plugins)} actions={(row) => (
          <PluginQuickActions row={row} onChanged={props.onChanged} onToast={props.onToast} />
        )} />
      </Panel>
      <PluginRegistriesPanel data={props.data} onChanged={props.onChanged} onToast={props.onToast} />
      <PluginSideloadPanel data={props.data} onChanged={props.onChanged} onToast={props.onToast} />
      <Panel title="Policy">
        <KeyValueTable value={props.data.policy} />
      </Panel>
      <Panel title="Skipped Runtime Plugins">
        <DataTable rows={asArray(props.data.skippedRuntimePlugins)} />
      </Panel>
    </div>
  );
}

function PluginRegistriesPanel(props: {
  data: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const registries = asArray(props.data.registries).map(asRecord);
  const [form, setForm] = useState({ name: '', url: '', trustLabel: '', enabled: true });
  const update = (key: keyof typeof form, value: string | boolean) => setForm((current) => ({ ...current, [key]: value }));
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!form.url.trim()) {
      props.onToast('warn', 'Registry URL is required.');
      return;
    }
    try {
      await api('/api/v1/plugin-store/registries', {
        method: 'POST',
        bodyJson: {
          url: form.url.trim(),
          enabled: form.enabled,
          ...(form.name.trim() ? { name: form.name.trim() } : {}),
          ...(form.trustLabel.trim() ? { trustLabel: form.trustLabel.trim() } : {})
        }
      });
      setForm({ name: '', url: '', trustLabel: '', enabled: true });
      props.onToast('ok', 'Plugin registry added.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <Panel title="Registries">
      <form className="form-grid compact" onSubmit={(event) => void add(event)}>
        <label>Name<input value={form.name} onChange={(event) => update('name', event.target.value)} placeholder="optional" /></label>
        <label>URL<input type="url" value={form.url} onChange={(event) => update('url', event.target.value)} placeholder="https://example.test/plugins.json" /></label>
        <label>Trust label<input value={form.trustLabel} onChange={(event) => update('trustLabel', event.target.value)} placeholder="optional" /></label>
        <label className="check"><input type="checkbox" checked={form.enabled} onChange={(event) => update('enabled', event.target.checked)} />Enabled</label>
        <div className="form-actions span-2">
          <button className="primary-button" type="submit">Add registry</button>
        </div>
      </form>
      <div className="plugin-registry-list">
        {registries.map((registry, index) => (
          <PluginRegistryRow
            key={String(registry.id || index)}
            registry={registry}
            onChanged={props.onChanged}
            onToast={props.onToast}
          />
        ))}
        {!registries.length ? <p className="muted">No registries configured.</p> : null}
      </div>
    </Panel>
  );
}

function PluginRegistryRow(props: {
  registry: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const id = String(props.registry.id || '');
  const mutable = props.registry.mutable !== false;
  const [name, setName] = useState(String(props.registry.name || ''));
  const [url, setUrl] = useState(String(props.registry.url || ''));
  const [trustLabel, setTrustLabel] = useState(String(props.registry.trustLabel || ''));

  useEffect(() => {
    setName(String(props.registry.name || ''));
    setUrl(String(props.registry.url || ''));
    setTrustLabel(String(props.registry.trustLabel || ''));
  }, [props.registry]);

  const patch = async (bodyJson: JsonObject) => {
    if (!id || !mutable) return;
    try {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        bodyJson
      });
      props.onToast('ok', 'Plugin registry saved.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  const check = async () => {
    if (!id) return;
    try {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}/check`, { method: 'POST' });
      props.onToast('ok', 'Plugin registry checked.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  const remove = async () => {
    if (!id || !mutable) return;
    if (!window.confirm(`Delete plugin registry ${name || url || id}?`)) return;
    try {
      await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}`, { method: 'DELETE' });
      props.onToast('ok', 'Plugin registry deleted.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <section className="plugin-registry-row">
      <div className="plugin-registry-head">
        <span>
          <b>{String(props.registry.registryName || props.registry.name || props.registry.url || id)}</b>
          <small>{String(props.registry.type || '')} / {id}</small>
        </span>
        <StatusPill tone={props.registry.ok ? 'ok' : 'warn'}>{props.registry.ok ? 'OK' : String(props.registry.lastStatus || 'not checked')}</StatusPill>
      </div>
      <div className="form-grid compact">
        <label>Name<input disabled={!mutable} value={name} onChange={(event) => setName(event.target.value)} onBlur={() => void patch({ name: name.trim() || null })} /></label>
        <label>URL<input disabled={!mutable} type="url" value={url} onChange={(event) => setUrl(event.target.value)} onBlur={() => url.trim() ? void patch({ url: url.trim() }) : undefined} /></label>
        <label>Trust label<input disabled={!mutable} value={trustLabel} onChange={(event) => setTrustLabel(event.target.value)} onBlur={() => void patch({ trustLabel: trustLabel.trim() || null })} /></label>
        <label className="check"><input disabled={!mutable} type="checkbox" defaultChecked={props.registry.enabled !== false} onChange={(event) => void patch({ enabled: event.target.checked })} />Enabled</label>
      </div>
      {props.registry.lastError ? <p className="warning">{String(props.registry.lastError)}</p> : null}
      <div className="button-row">
        <button className="secondary-button" type="button" onClick={() => void check()}>Check</button>
        <button className="danger-button" type="button" disabled={!mutable} onClick={() => void remove()}>Delete</button>
      </div>
    </section>
  );
}

function PluginSideloadPanel(props: {
  data: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const policy = asRecord(props.data.policy);
  const [form, setForm] = useState({
    sourceKind: 'directory',
    sourceUri: '',
    trustLevel: 'UNSAFE'
  });
  const update = (key: keyof typeof form, value: string) => setForm((current) => ({ ...current, [key]: value }));
  const run = async (event: FormEvent) => {
    event.preventDefault();
    if (!form.sourceUri.trim()) {
      props.onToast('warn', 'Plugin source URI is required.');
      return;
    }
    if (!window.confirm(`Install plugin from ${form.sourceUri}?`)) return;
    try {
      await api('/api/v1/plugins/sideload', {
        method: 'POST',
        bodyJson: {
          sourceKind: form.sourceKind,
          sourceUri: form.sourceUri.trim(),
          trustLevel: form.trustLevel
        }
      });
      setForm({ sourceKind: 'directory', sourceUri: '', trustLevel: 'UNSAFE' });
      props.onToast('ok', 'Plugin sideload completed.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <Panel title="Sideload Plugin" actions={<StatusPill tone={policy.allowSideload ? 'ok' : 'warn'}>{policy.allowSideload ? 'Allowed' : 'Disabled'}</StatusPill>}>
      <form className="form-grid compact" onSubmit={(event) => void run(event)}>
        <label>Source kind<select value={form.sourceKind} onChange={(event) => update('sourceKind', event.target.value)}>
          <option value="directory">Directory</option>
          <option value="archive">Archive</option>
          <option value="signed_bundle">Signed bundle</option>
          <option value="npm">npm</option>
          <option value="git">Git</option>
        </select></label>
        <label>Trust<select value={form.trustLevel} onChange={(event) => update('trustLevel', event.target.value)}>
          <option value="UNSAFE">Unsafe</option>
          <option value="VERIFIED">Verified</option>
          <option value="LOCAL_DEV">Local dev</option>
        </select></label>
        <label className="span-2">Source URI<input value={form.sourceUri} onChange={(event) => update('sourceUri', event.target.value)} placeholder="/app/plugin-installations/example" /></label>
        <div className="form-actions span-2">
          <button className="primary-button" type="submit" disabled={!policy.allowSideload}>Install source</button>
        </div>
      </form>
    </Panel>
  );
}

function PluginManagementSurface(props: {
  data: JsonObject;
  scopes: unknown[];
  selectedPluginId: string;
  refreshKey: number;
  onChanged: () => void;
  onAuthLost: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const pluginRows = asArray(props.data.plugins).map(asRecord);
  const installations = asArray(props.data.installations).map(asRecord);
  const installedIds = new Set(installations.map((installation) => String(installation.pluginId || '')).filter(Boolean));
  const installedPlugins = pluginRows.filter((plugin) => plugin.installed === true || installedIds.has(String(plugin.pluginId || '')));
  const selectablePlugins = installedPlugins.length ? installedPlugins : pluginRows;
  const scopeRows = props.scopes.map(asRecord);
  const [pluginId, setPluginId] = useState(props.selectedPluginId);
  const [scopeId, setScopeId] = useState('');
  const selectedPlugin = selectablePlugins.find((plugin) => plugin.pluginId === pluginId) ?? selectablePlugins[0] ?? null;
  const selectedScope = scopeRows.find((scope) => scope.id === scopeId) ?? scopeRows[0] ?? null;
  const effectivePluginId = selectedPlugin ? String(selectedPlugin.pluginId) : '';
  const effectiveScopeId = selectedScope ? String(selectedScope.id) : '';
  const instances = asArray(props.data.instances).map(asRecord);
  const selectedInstance = instances.find((instance) => instance.pluginId === effectivePluginId && instance.scopeId === effectiveScopeId);
  const controls = usePageData<JsonObject>(
    `/api/v1/operator-console/controls${effectiveScopeId ? `?scopeId=${encodeURIComponent(effectiveScopeId)}` : ''}`,
    props.refreshKey,
    props.onAuthLost
  );
  const detail = useOptionalPageData<JsonObject>(
    effectivePluginId ? `/api/v1/plugin-store/${encodeURIComponent(effectivePluginId)}` : null,
    props.refreshKey,
    props.onAuthLost
  );
  const handleChanged = () => {
    props.onChanged();
    controls.reload();
    detail.reload();
  };
  const selectPlugin = (nextPluginId: string) => {
    setPluginId(nextPluginId);
    if (nextPluginId) {
      history.replaceState({}, '', `#${pluginManagementPageId(nextPluginId)}`);
    }
  };

  useEffect(() => {
    if (props.selectedPluginId && props.selectedPluginId !== pluginId) {
      setPluginId(props.selectedPluginId);
      return;
    }
    if (!pluginId && selectablePlugins[0]?.pluginId) {
      setPluginId(String(selectablePlugins[0].pluginId));
    }
  }, [pluginId, props.selectedPluginId, selectablePlugins]);

  useEffect(() => {
    if (!scopeId && scopeRows[0]?.id) {
      setScopeId(String(scopeRows[0].id));
    }
  }, [scopeId, scopeRows]);

  return (
    <div className="page-stack">
      <Panel title="Downloaded Plugins">
        <div className="form-grid">
          <label>
            Plugin
            <select value={effectivePluginId} onChange={(event) => selectPlugin(event.target.value)}>
              {selectablePlugins.map((plugin) => (
                <option key={String(plugin.pluginId)} value={String(plugin.pluginId)}>{pluginDisplayName(plugin)}</option>
              ))}
            </select>
          </label>
          <label>
            Scope
            <select value={effectiveScopeId} onChange={(event) => setScopeId(event.target.value)}>
              {scopeRows.map((scope) => (
                <option key={String(scope.id)} value={String(scope.id)}>{scopeLabel(scope)}</option>
              ))}
            </select>
          </label>
        </div>
        <DataTable rows={installations} actions={(row) => (
          <PluginManagementRowActions row={row} onChanged={props.onChanged} onToast={props.onToast} />
        )} />
      </Panel>
      {selectedPlugin ? (
        <>
          <PluginPackagePanel plugin={selectedPlugin} onChanged={handleChanged} onToast={props.onToast} />
          <PluginDetailPanels plugin={selectedPlugin} detail={detail} />
        </>
      ) : (
        <EmptyState title="No plugins" description="No plugins are available to manage." />
      )}
      {effectivePluginId && effectiveScopeId ? (
        <>
          <PluginScopePanel
            pluginId={effectivePluginId}
            scopeId={effectiveScopeId}
            instance={selectedInstance}
            onChanged={handleChanged}
            onToast={props.onToast}
          />
          {effectivePluginId === 'official.events' ? (
            <OfficialEventsEditor
              scopeId={effectiveScopeId}
              config={asRecord(selectedInstance?.configJson)}
              onChanged={handleChanged}
              onAuthLost={props.onAuthLost}
              onToast={props.onToast}
            />
          ) : null}
          <PageFrame state={controls}>
            {(controlData) => {
              const allControls = asArray(controlData.controls) as ControlValueResponse[];
              const pluginControls = pluginScopeControls(allControls, effectivePluginId);
              const visiblePluginControls = effectivePluginId === 'official.nl-assistant'
                ? pluginControls.filter((control) => !NL_ASSISTANT_MODEL_CONTROL_IDS.has(control.descriptor.id))
                : pluginControls;
              return (
                <>
                  {effectivePluginId === 'official.nl-assistant' ? (
                    <NlAssistantModelProviderPanel
                      controls={allControls}
                      scopeId={effectiveScopeId}
                      onChanged={handleChanged}
                      onToast={props.onToast}
                    />
                  ) : null}
                  <PluginCatalogControlsPanel
                    controls={visiblePluginControls}
                    scopeId={effectiveScopeId}
                    onChanged={handleChanged}
                    onToast={props.onToast}
                  />
                </>
              );
            }}
          </PageFrame>
          <PluginScopeConfigPanel
            pluginId={effectivePluginId}
            scopeId={effectiveScopeId}
            config={selectedInstance?.configJson}
            onChanged={handleChanged}
            onToast={props.onToast}
          />
        </>
      ) : null}
      <div className="content-grid">
        <Panel title="Enabled Instances">
          <DataTable rows={instances} />
        </Panel>
        <Panel title="Registries">
          <DataTable rows={asArray(props.data.registries)} />
        </Panel>
      </div>
    </div>
  );
}

function PluginCatalogControlsPanel(props: {
  controls: ControlValueResponse[];
  scopeId: string;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  if (!props.controls.length) {
    return (
      <Panel title="Plugin Controls">
        <p className="muted">No field-level controls are registered for this plugin. Use raw scope config only when the plugin does not expose catalog controls.</p>
      </Panel>
    );
  }
  return (
    <ControlSections
      controls={props.controls}
      scopeId={props.scopeId}
      onChanged={props.onChanged}
      onToast={props.onToast}
    />
  );
}

function NlAssistantModelProviderPanel(props: {
  controls: ControlValueResponse[];
  scopeId: string;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const providerControl = controlById(props.controls, 'plugin.official.nl-assistant.model.provider');
  const reasoningControl = controlById(props.controls, 'plugin.official.nl-assistant.model.reasoningEffort');
  const endpointControl = controlById(props.controls, 'plugin.official.nl-assistant.model.endpoint');
  const provider = nlAssistantProvider(providerControl?.effectiveValue);
  const credentialControl = provider === 'deterministic' ? undefined : controlById(props.controls, nlAssistantCredentialControlId(provider));
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState('');

  const testProvider = async () => {
    setTesting(true);
    setTestResult('');
    try {
      const result = await api<JsonObject>('/api/v1/plugins/official.nl-assistant/model-provider/test', {
        method: 'POST',
        bodyJson: {
          provider,
          ...(endpointControl?.effectiveValue ? { endpoint: String(endpointControl.effectiveValue) } : {})
        }
      });
      const ok = result.ok === true;
      setTestResult(ok
        ? `Provider test succeeded: ${String(result.provider)} ${String(result.responseKind || '')}`.trim()
        : `Provider test failed: ${String(result.error || 'unknown error')}`);
      props.onToast(ok ? 'ok' : 'error', ok ? 'Provider test succeeded.' : 'Provider test failed.');
    } catch (error) {
      const message = errorMessage(error);
      setTestResult(`Provider test failed: ${message}`);
      props.onToast('error', message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <Panel title="Model Provider">
      <div className="provider-summary">
        <PillList values={NL_ASSISTANT_PROVIDERS.map(providerLabel)} empty="No providers configured." />
      </div>
      <div className="control-list">
        {providerControl ? <ControlField control={providerControl} scopeId={props.scopeId} onChanged={props.onChanged} onToast={props.onToast} /> : null}
        {reasoningControl ? <ControlField control={reasoningControl} scopeId={props.scopeId} onChanged={props.onChanged} onToast={props.onToast} /> : null}
        {endpointControl ? <ControlField control={endpointControl} scopeId={props.scopeId} onChanged={props.onChanged} onToast={props.onToast} /> : null}
        {credentialControl ? <ControlField control={credentialControl} onChanged={props.onChanged} onToast={props.onToast} /> : (
          <div className="control-field">
            <div className="control-copy">
              <label>Provider API key</label>
              <p>Deterministic mode uses the local assistant and does not use an API key.</p>
            </div>
            <div className="control-input">
              <StatusPill tone="ok">Local</StatusPill>
            </div>
          </div>
        )}
      </div>
      <div className="button-row">
        <button className="secondary-button" type="button" disabled={testing} onClick={() => void testProvider()}>
          <Play size={16} aria-hidden />
          Test provider
        </button>
        {testResult ? <span className={testResult.includes('succeeded') ? 'saving' : 'warning'}>{testResult}</span> : null}
      </div>
    </Panel>
  );
}

function PluginManagementRowActions(props: {
  row: unknown;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement | null {
  const pluginId = stringFrom(props.row, ['pluginId', 'id', 'name']);
  if (!pluginId) return null;
  const run = async (path: string, bodyJson: unknown, dangerous = false) => {
    if (dangerous && !window.confirm(`Apply plugin action to ${pluginId}?`)) return;
    try {
      await api(path, { method: 'POST', bodyJson });
      props.onToast('ok', 'Plugin action completed.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  return (
    <div className="row-actions">
      <a className="icon-button" href={`#${pluginManagementPageId(pluginId)}`} target="_blank" rel="noreferrer" title="Open plugin detail" aria-label="Open plugin detail">
        <ExternalLink size={15} aria-hidden />
      </a>
      <button className="icon-button" type="button" title="Install" aria-label="Install plugin" onClick={() => void run('/api/v1/plugins/install', { pluginId })}><Download size={15} aria-hidden /></button>
      <button className="icon-button" type="button" title="Verify" aria-label="Verify plugin" onClick={() => void run('/api/v1/plugins/verify', { pluginId })}><CheckCircle2 size={15} aria-hidden /></button>
      <button className="icon-button danger" type="button" title="Remove" aria-label="Remove plugin" onClick={() => void run('/api/v1/plugins/remove', { pluginId, force: false, purgeData: false }, true)}><Trash2 size={15} aria-hidden /></button>
    </div>
  );
}

function PluginDetailPanels(props: {
  plugin: JsonObject;
  detail: AsyncState<JsonObject>;
}): ReactElement {
  return (
    <PageFrame state={props.detail}>
      {(detail) => {
        const plugin = { ...asRecord(detail.plugin), ...props.plugin };
        const safety = asRecord(detail.safetyReview);
        const skipped = asArray(detail.skippedRuntimePlugins);
        const enabledScopes = asArray(detail.enabledScopes).map(String).filter(Boolean);
        return (
          <div className="content-grid">
            <Panel title="Safety">
              <KeyValueTable value={{
                pluginId: plugin.pluginId,
                source: plugin.sourceSummary || plugin.installedSourceKind || '',
                trustLevel: safety.trustLevel || plugin.installedTrustLevel || plugin.trust || '',
                hasChecksum: safety.hasChecksum ?? plugin.hasChecksum,
                hasSignature: safety.hasSignature ?? plugin.hasSignature,
                compatible: plugin.compatible
              }} />
              <section className="plugin-detail-section">
                <h3>Dangerous Actions</h3>
                <PillList values={stringList(safety.dangerousActions ?? plugin.dangerousActions)} empty="No dangerous actions reported." />
              </section>
              <section className="plugin-detail-section">
                <h3>Required Permissions</h3>
                <PillList values={stringList(safety.requiredPermissions ?? plugin.requiredPermissions)} empty="No required permissions reported." />
              </section>
              <section className="plugin-detail-section">
                <h3>Required Capabilities</h3>
                <PillList values={stringList(safety.requiredBotCapabilities ?? plugin.requiredBotCapabilities)} empty="No required capabilities reported." />
              </section>
              {asArray(detail.registryVersions).length ? (
                <section className="plugin-detail-section">
                  <h3>Registry Versions</h3>
                  <DataTable rows={asArray(detail.registryVersions)} />
                </section>
              ) : null}
              {Object.keys(safety).length ? (
                <section className="plugin-detail-section">
                  <h3>Safety Review</h3>
                  <JsonBlock value={safety} />
                </section>
              ) : null}
            </Panel>
            <Panel title="Health">
              <div className="status-row">
                <StatusPill tone={plugin.installed ? 'ok' : 'warn'}>{plugin.installed ? 'Installed' : 'Not installed'}</StatusPill>
                <StatusPill tone={plugin.lastVerifiedAt ? 'ok' : 'warn'}>{plugin.lastVerifiedAt ? `Verified ${String(plugin.lastVerifiedAt)}` : 'Not recently verified'}</StatusPill>
                <StatusPill tone={skipped.length ? 'warn' : 'ok'}>{skipped.length ? 'Runtime skipped' : 'Runtime load not skipped'}</StatusPill>
              </div>
              <KeyValueTable value={{
                installedVersion: plugin.installedVersion || '',
                latestVersion: plugin.latestCompatibleVersion || plugin.latestVersion || '',
                enabledScopes: enabledScopes.length,
                generatedAt: detail.generatedAt,
                coreApiVersion: detail.coreApiVersion
              }} />
              <section className="plugin-detail-section">
                <h3>Enabled Scopes</h3>
                <PillList values={enabledScopes} empty="No enabled scopes reported." />
              </section>
              <section className="plugin-detail-section">
                <h3>Runtime Skip Reasons</h3>
                <DataTable rows={skipped} />
              </section>
              {asArray(detail.dependencyStatus).length ? (
                <section className="plugin-detail-section">
                  <h3>Dependencies</h3>
                  <DataTable rows={asArray(detail.dependencyStatus)} />
                </section>
              ) : null}
              {asArray(detail.databases).length ? (
                <section className="plugin-detail-section">
                  <h3>Databases</h3>
                  <DataTable rows={asArray(detail.databases)} />
                </section>
              ) : null}
              {Object.keys(asRecord(detail.packageManifest)).length ? (
                <details className="plugin-detail-section">
                  <summary>Package Manifest</summary>
                  <JsonBlock value={detail.packageManifest} />
                </details>
              ) : null}
            </Panel>
          </div>
        );
      }}
    </PageFrame>
  );
}

function PluginPackagePanel(props: {
  plugin: JsonObject;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const pluginId = String(props.plugin.pluginId || '');
  const [trustLevel, setTrustLevel] = useState(String(props.plugin.installedTrustLevel || props.plugin.trust || 'UNSAFE'));
  const [forceRemove, setForceRemove] = useState(false);

  useEffect(() => {
    setTrustLevel(String(props.plugin.installedTrustLevel || props.plugin.trust || 'UNSAFE'));
  }, [props.plugin]);

  const run = async (action: 'install' | 'update' | 'verify' | 'trust' | 'remove') => {
    if (!pluginId) return;
    if (action === 'remove' && !window.confirm(`Remove ${pluginId}${forceRemove ? ' and affected scopes/dependents' : ''}?`)) return;
    if (action === 'trust' && !window.confirm(`Set ${pluginId} trust to ${trustLevel}?`)) return;
    try {
      const endpoint = {
        install: '/api/v1/plugins/install',
        update: '/api/v1/plugins/update',
        verify: '/api/v1/plugins/verify',
        trust: '/api/v1/plugins/trust',
        remove: '/api/v1/plugins/remove'
      }[action];
      await api(endpoint, {
        method: 'POST',
        bodyJson: action === 'trust'
          ? { pluginId, trustLevel }
          : action === 'remove'
            ? { pluginId, force: forceRemove, purgeData: false }
            : { pluginId }
      });
      props.onToast('ok', 'Plugin action completed.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <Panel title="Package" actions={<StatusPill tone={props.plugin.installed ? 'ok' : 'warn'}>{props.plugin.installed ? 'Installed' : 'Not installed'}</StatusPill>}>
      <div className="content-grid compact">
        <KeyValueTable value={{
          pluginId,
          version: props.plugin.installedVersion || props.plugin.latestCompatibleVersion || props.plugin.latestVersion || '',
          trust: props.plugin.trust,
          enabledScopes: props.plugin.enabledScopeCount,
          updateAvailable: props.plugin.updateAvailable,
          compatible: props.plugin.compatible
        }} />
        <div className="plugin-action-stack">
          <div className="button-row">
            <button className="secondary-button" type="button" onClick={() => void run('install')} disabled={props.plugin.installed === true}>
              <Download size={16} aria-hidden />
              Install
            </button>
            <button className="secondary-button" type="button" onClick={() => void run('update')} disabled={props.plugin.updateAvailable !== true}>Update</button>
            <button className="secondary-button" type="button" onClick={() => void run('verify')}><CheckCircle2 size={16} aria-hidden />Verify</button>
          </div>
          <div className="form-grid compact">
            <label>
              Trust level
              <select value={trustLevel} onChange={(event) => setTrustLevel(event.target.value)}>
                <option value="VERIFIED">Verified</option>
                <option value="LOCAL_DEV">Local dev</option>
                <option value="UNSAFE">Unsafe</option>
              </select>
            </label>
            <div className="form-actions">
              <button className="secondary-button" type="button" onClick={() => void run('trust')}>Set trust</button>
            </div>
            <label className="check">
              <input type="checkbox" checked={forceRemove} onChange={(event) => setForceRemove(event.target.checked)} />
              Force remove affected scopes
            </label>
            <div className="form-actions">
              <button className="danger-button" type="button" onClick={() => void run('remove')}><Trash2 size={16} aria-hidden />Remove</button>
            </div>
          </div>
        </div>
      </div>
      {asArray(props.plugin.dangerousActions).length ? <p className="warning">Dangerous actions: {asArray(props.plugin.dangerousActions).map(String).join(', ')}</p> : null}
    </Panel>
  );
}

function PluginScopePanel(props: {
  pluginId: string;
  scopeId: string;
  instance: JsonObject | undefined;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const enabled = props.instance?.enabled === true;
  const run = async (action: 'enable' | 'disable') => {
    try {
      await api(`/api/v1/plugins/scopes/${action}`, {
        method: 'POST',
        bodyJson: { pluginId: props.pluginId, scopeId: props.scopeId }
      });
      props.onToast('ok', `Plugin scope ${action}d.`);
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  return (
    <Panel title="Scope Enablement" actions={<StatusPill tone={enabled ? 'ok' : 'warn'}>{enabled ? 'Enabled' : 'Disabled'}</StatusPill>}>
      <KeyValueTable value={{
        pluginId: props.pluginId,
        scopeId: props.scopeId,
        enabled,
        updatedAt: props.instance?.updatedAt || ''
      }} />
      <div className="button-row">
        <button className="secondary-button" type="button" disabled={enabled} onClick={() => void run('enable')}>Enable scope</button>
        <button className="danger-button" type="button" disabled={!enabled} onClick={() => void run('disable')}>Disable scope</button>
      </div>
    </Panel>
  );
}

function PluginScopeConfigPanel(props: {
  pluginId: string;
  scopeId: string;
  config: unknown;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [draft, setDraft] = useState(JSON.stringify(props.config ?? {}, null, 2));
  const [status, setStatus] = useState('');

  useEffect(() => {
    setDraft(JSON.stringify(props.config ?? {}, null, 2));
  }, [props.config]);

  const save = async () => {
    let config: unknown;
    try {
      config = draft.trim() ? JSON.parse(draft) : {};
    } catch (error) {
      setStatus(`Config must be valid JSON: ${errorMessage(error)}`);
      return;
    }
    setStatus('Saving');
    try {
      await api('/api/v1/plugins/scopes/config', {
        method: 'POST',
        bodyJson: { pluginId: props.pluginId, scopeId: props.scopeId, config }
      });
      setStatus('Saved');
      props.onToast('ok', 'Plugin settings saved.');
      props.onChanged();
    } catch (error) {
      setStatus(errorMessage(error));
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <Panel title="Raw Scope Config" actions={status ? <span className="saving">{status}</span> : null}>
      <textarea rows={10} value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={() => void save()} />
      <div className="form-actions">
        <button className="secondary-button" type="button" onClick={() => void save()}><Save size={16} aria-hidden />Save now</button>
      </div>
    </Panel>
  );
}

function OfficialEventsEditor(props: {
  scopeId: string;
  config: JsonObject;
  onChanged: () => void;
  onAuthLost: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [profiles, setProfiles] = useState<EventsProfileDraft[]>(eventProfilesDraft(props.config.eventProfiles));
  const [calendar, setCalendar] = useState<JsonObject | null>(null);
  const [status, setStatus] = useState('Auto-save on blur/change');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setProfiles(eventProfilesDraft(props.config.eventProfiles));
  }, [props.config]);

  useEffect(() => {
    let cancelled = false;
    setCalendar(null);
    void api<JsonObject>(`/api/v1/plugins/official.events/calendar/${encodeURIComponent(props.scopeId)}`)
      .then((payload) => {
        if (!cancelled) setCalendar(payload);
      })
      .catch((error) => {
        if (error instanceof ApiError && error.status === 401) {
          props.onAuthLost();
          return;
        }
        if (!cancelled) setCalendar({ error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [props.scopeId, props.onAuthLost]);

  const saveProfiles = async (nextProfiles = profiles) => {
    if (saving) return;
    setSaving(true);
    setStatus('Saving');
    try {
      await api('/api/v1/operator-console/controls/plugin.official.events.eventProfiles', {
        method: 'PATCH',
        bodyJson: { scopeId: props.scopeId, value: nextProfiles.map(eventsProfilePayload) }
      });
      setStatus('Saved');
      props.onToast('ok', 'Event profiles saved.');
      props.onChanged();
    } catch (error) {
      setStatus(errorMessage(error));
      props.onToast('error', errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const updateProfiles = (updater: (current: EventsProfileDraft[]) => EventsProfileDraft[], autoSave = false) => {
    const nextProfiles = updater(profiles).map(normalizeEventsProfileDraft);
    setProfiles(nextProfiles);
    if (autoSave) {
      void saveProfiles(nextProfiles);
    }
  };

  const rotateToken = async () => {
    if (calendar?.url && !window.confirm('Rotate the calendar token? Existing calendar subscriptions will stop working.')) return;
    setStatus('Generating token');
    try {
      const payload = await api<JsonObject>(`/api/v1/plugins/official.events/calendar/${encodeURIComponent(props.scopeId)}/token`, { method: 'POST', bodyJson: {} });
      setCalendar(payload);
      setStatus('Token saved');
      props.onToast('ok', 'Calendar token saved.');
    } catch (error) {
      setStatus(errorMessage(error));
      props.onToast('error', errorMessage(error));
    }
  };

  const copyCalendarUrl = async () => {
    const url = typeof calendar?.url === 'string' ? calendar.url : '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      props.onToast('ok', 'Calendar URL copied.');
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <Panel title="official.events Custom Editor" actions={<span className="saving">{status}</span>}>
      <section className="events-settings-surface" data-events-settings>
        <div className="events-calendar-tools">
          <label className="span-2">
            Subscription URL
            <input readOnly value={typeof calendar?.url === 'string' ? calendar.url : ''} placeholder={String(calendar?.error || 'Generate a token to create a subscription URL')} />
          </label>
          <div className="button-row">
            <button className="secondary-button" type="button" onClick={() => void rotateToken()}>
              {calendar?.tokenConfigured ? 'Rotate Token' : 'Generate Token'}
            </button>
            <button className="icon-button" type="button" title="Copy calendar URL" aria-label="Copy calendar URL" disabled={!calendar?.url} onClick={() => void copyCalendarUrl()}>
              <Copy size={16} aria-hidden />
            </button>
          </div>
        </div>
        <div className="events-profile-toolbar">
          <div>
            <h3>Event Profiles</h3>
            <p className="muted">Profiles define prompts, poll text, attendee options, calendar data, and lifecycle offsets.</p>
          </div>
          <button className="secondary-button" type="button" onClick={() => updateProfiles((current) => [...current, defaultEventsProfile()], true)}>Add Profile</button>
        </div>
        <div className="events-profile-list">
          {profiles.map((profile, index) => (
            <EventsProfileEditor
              key={`${profile.id}:${index}`}
              profile={profile}
              index={index}
              onChange={(nextProfile, autoSave = false) => updateProfiles((current) => current.map((candidate, candidateIndex) => candidateIndex === index ? nextProfile : candidate), autoSave)}
              onRemove={() => updateProfiles((current) => current.filter((_, candidateIndex) => candidateIndex !== index), true)}
              onSave={() => void saveProfiles()}
            />
          ))}
        </div>
      </section>
    </Panel>
  );
}

function EventsProfileEditor(props: {
  profile: EventsProfileDraft;
  index: number;
  onChange: (profile: EventsProfileDraft, autoSave?: boolean) => void;
  onRemove: () => void;
  onSave: () => void;
}): ReactElement {
  const profile = props.profile;
  const update = (patch: Partial<EventsProfileDraft>, autoSave = false) => props.onChange({ ...profile, ...patch }, autoSave);
  const updatePoll = (patch: Partial<EventsProfileDraft['poll']>, autoSave = false) => update({ poll: { ...profile.poll, ...patch } }, autoSave);
  const updateGroup = (patch: Partial<EventsProfileDraft['group']>, autoSave = false) => update({ group: { ...profile.group, ...patch } }, autoSave);
  const updateCalendar = (patch: Partial<EventsProfileDraft['calendar']>, autoSave = false) => update({ calendar: { ...profile.calendar, ...patch } }, autoSave);
  const datetimeQuestions = profile.questions.filter((question) => question.type === 'datetime');
  const variables = eventsTemplateVariables(profile);

  return (
    <section className="events-profile">
      <header className="events-profile-header">
        <div>
          <h3>{profile.label || profile.id || `Profile ${props.index + 1}`}</h3>
          <p className="muted">{profile.id || 'new-profile'}</p>
        </div>
        <button className="danger-button" type="button" onClick={props.onRemove}><Trash2 size={16} aria-hidden />Remove</button>
      </header>
      <div className="events-profile-grid">
        <label>ID<input value={profile.id} onChange={(event) => update({ id: event.target.value })} onBlur={props.onSave} /></label>
        <label>Label<input value={profile.label} onChange={(event) => update({ label: event.target.value })} onBlur={props.onSave} /></label>
        <label>Permission<input value={profile.permission} placeholder="events.create.profile" onChange={(event) => update({ permission: event.target.value })} onBlur={props.onSave} /></label>
        <label>
          Start time question
          <select value={profile.startsAtQuestionKey} onChange={(event) => update({ startsAtQuestionKey: event.target.value }, true)}>
            {datetimeQuestions.map((question) => <option key={question.key} value={question.key}>{question.prompt || question.key}</option>)}
          </select>
        </label>
        <EventsTemplateBuilder
          label="Poll title template"
          value={profile.poll.titleTemplate}
          variables={variables}
          onChange={(value, autoSave = false) => updatePoll({ titleTemplate: value }, autoSave)}
          onSave={props.onSave}
        />
        <label className="check"><input type="checkbox" checked={profile.poll.allowMultipleAnswers} onChange={(event) => updatePoll({ allowMultipleAnswers: event.target.checked }, true)} />Multiple answers</label>
        <label>Close hours before<input type="number" min="0" value={profile.poll.closeOffsetHoursBeforeStart} onChange={(event) => updatePoll({ closeOffsetHoursBeforeStart: Number(event.target.value) })} onBlur={props.onSave} /></label>
        <EventsTemplateBuilder
          label="Group title template"
          value={profile.group.titleTemplate}
          variables={variables}
          onChange={(value, autoSave = false) => updateGroup({ titleTemplate: value }, autoSave)}
          onSave={props.onSave}
        />
        <label>Cleanup hours after<input type="number" min="0" value={profile.group.cleanupOffsetHoursAfterStart} onChange={(event) => updateGroup({ cleanupOffsetHoursAfterStart: Number(event.target.value) })} onBlur={props.onSave} /></label>
        <label>Calendar duration minutes<input type="number" min="1" value={profile.calendar.durationMinutes} onChange={(event) => updateCalendar({ durationMinutes: Number(event.target.value) })} onBlur={props.onSave} /></label>
        <label>
          Calendar location question
          <select value={profile.calendar.locationQuestionKey} onChange={(event) => updateCalendar({ locationQuestionKey: event.target.value }, true)}>
            <option value="">No calendar location</option>
            {profile.questions.map((question) => <option key={question.key} value={question.key}>{question.prompt || question.key}</option>)}
          </select>
        </label>
        <EventsTemplateBuilder
          label="Calendar description template"
          value={profile.calendar.descriptionTemplate}
          variables={variables}
          optional
          onChange={(value, autoSave = false) => updateCalendar({ descriptionTemplate: value }, autoSave)}
          onSave={props.onSave}
        />
      </div>
      <EventsQuestionsEditor profile={profile} onChange={props.onChange} onSave={props.onSave} />
      <EventsResponseClassesEditor profile={profile} onChange={props.onChange} onSave={props.onSave} />
      <EventsOptionsEditor profile={profile} onChange={props.onChange} onSave={props.onSave} />
    </section>
  );
}

function EventsTemplateBuilder(props: {
  label: string;
  value: string;
  variables: Array<{ token: string; label: string }>;
  optional?: boolean;
  onChange: (value: string, autoSave?: boolean) => void;
  onSave: () => void;
}): ReactElement {
  const [segments, setSegments] = useState<EventsTemplateSegment[]>(() => parseEventsTemplateSegments(props.value));
  const [dragOverIndex, setDragOverIndex] = useState<number | 'end' | null>(null);
  const variableMap = useMemo(() => eventsTemplateVariableMap(props.variables), [props.variables]);

  useEffect(() => {
    setSegments(parseEventsTemplateSegments(props.value));
  }, [props.value]);

  const updateSegments = (nextSegments: EventsTemplateSegment[], autoSave = false) => {
    setSegments(nextSegments);
    props.onChange(serializeEventsTemplateSegments(nextSegments), autoSave);
  };
  const addText = () => updateSegments([...segments, { type: 'text', text: '' }]);
  const addToken = (token: string, index = segments.length) => {
    if (!variableMap.has(token)) return;
    updateSegments(insertEventTemplateSegment(segments, index, { type: 'token', token }), true);
  };
  const removeSegment = (index: number) => updateSegments(segments.filter((_, segmentIndex) => segmentIndex !== index), true);
  const updateText = (index: number, text: string) => {
    updateSegments(segments.map((segment, segmentIndex) => segmentIndex === index ? { type: 'text', text: sanitizeEventsTemplateText(text) } : segment));
  };
  const moveSegment = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= segments.length) return;
    const nextSegments = [...segments];
    const [segment] = nextSegments.splice(fromIndex, 1);
    if (!segment) return;
    const insertionIndex = fromIndex < toIndex ? toIndex - 1 : toIndex;
    nextSegments.splice(Math.max(0, Math.min(insertionIndex, nextSegments.length)), 0, segment);
    updateSegments(nextSegments, true);
  };
  const dropAt = (event: DragEvent<HTMLElement>, index: number) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOverIndex(null);
    const token = event.dataTransfer.getData('application/x-events-token');
    if (token) {
      addToken(token, index);
      return;
    }
    const sourceIndex = Number(event.dataTransfer.getData('application/x-events-segment-index'));
    if (Number.isFinite(sourceIndex)) {
      moveSegment(sourceIndex, index);
    }
  };
  const dragOver = (event: DragEvent<HTMLElement>, index: number | 'end') => {
    if (!hasEventsTemplateDragData(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setDragOverIndex(index);
  };
  return (
    <div className="events-template-builder span-2">
      <div className="events-template-head">
        <b>{props.label}</b>
        {props.optional ? <span className="muted">optional</span> : null}
        <button className="secondary-button" type="button" onClick={addText}>
          <Plus size={16} aria-hidden />
          Add Text
        </button>
      </div>
      <div className="events-template-palette">
        {props.variables.map((variable) => (
          <button
            className="events-template-token-source"
            type="button"
            key={variable.token}
            draggable
            title={variable.label}
            onClick={() => addToken(variable.token)}
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'copy';
              event.dataTransfer.setData('application/x-events-token', variable.token);
            }}
          >
            <span>{`{${variable.token}}`}</span>
            <small>{variable.label}</small>
          </button>
        ))}
      </div>
      <div
        className={dragOverIndex === 'end' ? 'events-template-segments drag-over' : 'events-template-segments'}
        onDragOver={(event) => dragOver(event, 'end')}
        onDragLeave={() => setDragOverIndex(null)}
        onDrop={(event) => dropAt(event, segments.length)}
      >
        {segments.length ? segments.map((segment, index) => {
          const variable = segment.type === 'token' ? variableMap.get(segment.token) : undefined;
          return (
            <div
              className={`events-template-segment ${segment.type}${segment.type === 'token' && !variable ? ' invalid' : ''}${dragOverIndex === index ? ' drag-over' : ''}`}
              draggable
              key={`${segment.type}:${index}`}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('application/x-events-segment-index', String(index));
              }}
              onDragEnd={() => setDragOverIndex(null)}
              onDragOver={(event) => dragOver(event, index)}
              onDrop={(event) => dropAt(event, index)}
            >
              <GripVertical size={16} aria-hidden className="events-template-grip" />
              {segment.type === 'token' ? (
                <>
                  <span className="events-template-token">{`{${segment.token}}`}</span>
                  <span className="muted">{variable?.label || 'Unknown variable'}</span>
                </>
              ) : (
                <input
                  aria-label="Template text"
                  value={segment.text}
                  onChange={(event) => updateText(index, event.target.value)}
                  onBlur={props.onSave}
                />
              )}
              <button className="danger-button" type="button" onClick={() => removeSegment(index)}>
                <Trash2 size={16} aria-hidden />
                Remove
              </button>
            </div>
          );
        }) : <span className="muted">No template parts.</span>}
      </div>
    </div>
  );
}

function EventsQuestionsEditor(props: {
  profile: EventsProfileDraft;
  onChange: (profile: EventsProfileDraft, autoSave?: boolean) => void;
  onSave: () => void;
}): ReactElement {
  const updateQuestions = (questions: EventsQuestionDraft[], autoSave = false) => {
    const normalized = normalizeEventsProfileDraft({ ...props.profile, questions });
    props.onChange(normalized, autoSave);
  };
  const updateQuestion = (index: number, patch: Partial<EventsQuestionDraft>, autoSave = false) => {
    updateQuestions(props.profile.questions.map((question, questionIndex) => questionIndex === index ? { ...question, ...patch } : question), autoSave);
  };
  return (
    <section className="events-subtable">
      <div className="events-subtable-head">
        <b>Questions</b>
        <button className="secondary-button" type="button" onClick={() => updateQuestions([...props.profile.questions, defaultEventsQuestion(props.profile)], true)}>Add Question</button>
      </div>
      {props.profile.questions.map((question, index) => (
        <div className="events-subrow events-question-card" key={`${question.key}:${index}`}>
          <div className="events-question-variable">
            <span className="muted">Variable</span>
            <StatusPill>{`{${question.key}}`}</StatusPill>
          </div>
          <label>Key<input value={question.key} onChange={(event) => updateQuestion(index, { key: event.target.value })} onBlur={props.onSave} /></label>
          <label>Prompt<input value={question.prompt} onChange={(event) => updateQuestion(index, { prompt: event.target.value })} onBlur={props.onSave} /></label>
          <label>Type<select value={question.type} onChange={(event) => updateQuestion(index, { type: event.target.value as EventQuestionType }, true)}>
            <option value="text">Text</option>
            <option value="datetime">Date/time</option>
          </select></label>
          <label className="check"><input type="checkbox" checked={question.required} onChange={(event) => updateQuestion(index, { required: event.target.checked }, true)} />Required</label>
          <button className="danger-button" type="button" onClick={() => updateQuestions(props.profile.questions.filter((_, questionIndex) => questionIndex !== index), true)}>
            <Trash2 size={16} aria-hidden />
            Remove
          </button>
        </div>
      ))}
    </section>
  );
}

function EventsResponseClassesEditor(props: {
  profile: EventsProfileDraft;
  onChange: (profile: EventsProfileDraft, autoSave?: boolean) => void;
  onSave: () => void;
}): ReactElement {
  const updateClasses = (responseClasses: EventsResponseClassDraft[], autoSave = false) => {
    props.onChange(normalizeEventsProfileDraft({ ...props.profile, poll: { ...props.profile.poll, responseClasses } }), autoSave);
  };
  const updateClass = (index: number, patch: Partial<EventsResponseClassDraft>, autoSave = false) => {
    updateClasses(props.profile.poll.responseClasses.map((responseClass, classIndex) => classIndex === index ? { ...responseClass, ...patch } : responseClass), autoSave);
  };
  return (
    <section className="events-subtable">
      <div className="events-subtable-head">
        <b>Response Classes</b>
        <button className="secondary-button" type="button" onClick={() => updateClasses([...props.profile.poll.responseClasses, defaultEventsResponseClass()], true)}>Add Class</button>
      </div>
      {props.profile.poll.responseClasses.map((responseClass, index) => (
        <div className="events-subrow" key={`${responseClass.id}:${index}`}>
          <label>ID<input value={responseClass.id} onChange={(event) => updateClass(index, { id: event.target.value })} onBlur={props.onSave} /></label>
          <label>Label<input value={responseClass.label} onChange={(event) => updateClass(index, { label: event.target.value })} onBlur={props.onSave} /></label>
          <label className="check"><input type="checkbox" checked={responseClass.includeInEventGroup} onChange={(event) => updateClass(index, { includeInEventGroup: event.target.checked }, true)} />Event group</label>
          <label className="check"><input type="checkbox" checked={responseClass.includeInAttendanceCount} onChange={(event) => updateClass(index, { includeInAttendanceCount: event.target.checked }, true)} />Attendance count</label>
          <button className="danger-button" type="button" onClick={() => updateClasses(props.profile.poll.responseClasses.filter((_, classIndex) => classIndex !== index), true)}>
            <Trash2 size={16} aria-hidden />
            Remove
          </button>
        </div>
      ))}
    </section>
  );
}

function EventsOptionsEditor(props: {
  profile: EventsProfileDraft;
  onChange: (profile: EventsProfileDraft, autoSave?: boolean) => void;
  onSave: () => void;
}): ReactElement {
  const responseClasses = props.profile.poll.responseClasses;
  const attendeeClass = responseClasses.find((responseClass) => responseClass.includeInAttendanceCount)?.id ?? responseClasses[0]?.id ?? 'event_group_member';
  const updateOptions = (options: EventsOptionDraft[], autoSave = false) => {
    props.onChange(normalizeEventsProfileDraft({ ...props.profile, poll: { ...props.profile.poll, options } }), autoSave);
  };
  const updateOption = (index: number, patch: Partial<EventsOptionDraft>, autoSave = false) => {
    updateOptions(props.profile.poll.options.map((option, optionIndex) => optionIndex === index ? { ...option, ...patch } : option), autoSave);
  };
  return (
    <section className="events-subtable">
      <div className="events-subtable-head">
        <b>Poll Options</b>
        <button className="secondary-button" type="button" onClick={() => updateOptions([...props.profile.poll.options, defaultEventsOption(attendeeClass)], true)}>Add Option</button>
      </div>
      {props.profile.poll.options.map((option, index) => {
        const selectedClass = responseClasses.find((responseClass) => responseClass.id === option.responseClassId);
        return (
          <div className="events-subrow" key={`${option.id}:${index}`}>
            <label>ID<input value={option.id} onChange={(event) => updateOption(index, { id: event.target.value })} onBlur={props.onSave} /></label>
            <label>Label<input value={option.label} onChange={(event) => updateOption(index, { label: event.target.value })} onBlur={props.onSave} /></label>
            <label>Response class<select value={option.responseClassId} onChange={(event) => updateOption(index, { responseClassId: event.target.value }, true)}>
              {responseClasses.map((responseClass) => <option key={responseClass.id} value={responseClass.id}>{responseClass.label || responseClass.id}</option>)}
            </select></label>
            <label className="check">
              <input
                type="checkbox"
                checked={selectedClass?.includeInAttendanceCount === true}
                onChange={(event) => updateOption(index, { responseClassId: event.target.checked ? attendeeClass : responseClasses.find((responseClass) => !responseClass.includeInAttendanceCount)?.id ?? attendeeClass }, true)}
              />
              Attendee
            </label>
            <button className="danger-button" type="button" onClick={() => updateOptions(props.profile.poll.options.filter((_, optionIndex) => optionIndex !== index), true)}>
              <Trash2 size={16} aria-hidden />
              Remove
            </button>
          </div>
        );
      })}
    </section>
  );
}

function PermissionsPage(props: PageProps): ReactElement {
  const state = usePageData<JsonObject>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <div className="page-stack">
          <AccessPermissionsDashboard
            data={data}
            refreshKey={props.refreshKey}
            onAuthLost={props.onAuthLost}
            onToast={props.onToast}
          />
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </div>
      )}
    </PageFrame>
  );
}

function AccessPermissionsDashboard(props: {
  data: JsonObject;
  refreshKey: number;
  onAuthLost: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [inventory, setInventory] = useState<JsonObject | null>(null);
  const [subowners, setSubowners] = useState<unknown[]>([]);
  const [subownerAudit, setSubownerAudit] = useState<unknown[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);

  const reload = () => setLocalRefresh((value) => value + 1);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    void Promise.all([
      runOperatorAction<unknown[]>('subowner.list'),
      runOperatorAction<unknown[]>('subowner.audit', { limit: 20 }),
      runOperatorAction<JsonObject>('account.list')
    ])
      .then(([subownerRows, auditRows, accountInventory]) => {
        if (cancelled) return;
        setSubowners(asArray(subownerRows));
        setSubownerAudit(asArray(auditRows));
        setInventory(asRecord(accountInventory));
      })
      .catch((error) => {
        if (error instanceof ApiError && error.status === 401) {
          props.onAuthLost();
          return;
        }
        if (!cancelled) setError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [props.refreshKey, localRefresh, props.onAuthLost]);

  if (loading && !inventory) {
    return <LoadingPanel />;
  }
  if (error) {
    return <EmptyState title="Unable to load access controls" description={error} tone="error" />;
  }

  const roles = asArray(inventory?.roles).length ? asArray(inventory?.roles).map(String) : asArray(props.data.roles).map((role) => String(asRecord(role).name || ''));
  return (
    <>
      <SubownerPanel
        rows={subowners}
        auditRows={subownerAudit}
        inventory={inventory ?? {}}
        onReload={reload}
        onToast={props.onToast}
      />
      <KnownAccountsPanel
        inventory={inventory ?? {}}
        roles={roles.filter(Boolean)}
        onReload={reload}
        onToast={props.onToast}
      />
      <PermissionToolsPanel
        roles={roles.filter(Boolean)}
        onReload={reload}
        onToast={props.onToast}
      />
      <div className="content-grid">
        <Panel title="Roles"><DataTable rows={asArray(props.data.roles)} /></Panel>
        <Panel title="Assignments"><DataTable rows={asArray(props.data.assignments)} /></Panel>
        <Panel title="Overrides"><DataTable rows={asArray(props.data.overrides)} /></Panel>
      </div>
    </>
  );
}

function SubownerPanel(props: {
  rows: unknown[];
  auditRows: unknown[];
  inventory: JsonObject;
  onReload: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const accounts = asArray(props.inventory.rows).map(asRecord);
  const [filter, setFilter] = useState('');
  const [selectedWids, setSelectedWids] = useState<string[]>([]);
  const activeSubowners = new Set(props.rows.map((row) => String(asRecord(row).wid || '')).filter(Boolean));
  const filteredAccounts = accounts.filter((account) => accountMatchesFilter(account, filter));
  const selectedCount = selectedWids.length;

  const toggleSelected = (wid: string, checked: boolean) => {
    setSelectedWids((current) => checked ? uniqueStrings([...current, wid]) : current.filter((value) => value !== wid));
  };

  const run = async (actionId: 'subowner.grant' | 'subowner.revoke') => {
    if (!selectedWids.length) {
      props.onToast('warn', 'Select at least one account.');
      return;
    }
    const verb = actionId === 'subowner.grant' ? 'Make' : 'Revoke';
    if (!window.confirm(`${verb} ${selectedWids.length} selected account${selectedWids.length === 1 ? '' : 's'}?`)) return;
    try {
      const result = await runOperatorAction<JsonObject>(actionId, { targetWids: selectedWids, confirm: true });
      const rows = asArray(asRecord(result).results);
      props.onToast('ok', `${verb} subowner completed for ${rows.length || selectedWids.length} account${selectedWids.length === 1 ? '' : 's'}.`);
      setSelectedWids([]);
      props.onReload();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <Panel title="Subowners">
      <div className="content-grid compact">
        <section>
          <h3>Active Subowners</h3>
          <DataTable rows={props.rows} />
        </section>
        <section>
          <h3>Recent Subowner Audit</h3>
          <DataTable rows={props.auditRows} />
        </section>
      </div>
      <div className="subowner-picker">
        <label>
          Accounts
          <input value={filter} onChange={(event) => setFilter(event.target.value)} autoComplete="off" placeholder="Display name, WID, or LID" />
        </label>
        <div className="subowner-account-picker">
          {filteredAccounts.map((account) => {
            const wid = accountWid(account);
            const active = activeSubowners.has(String(account.wid || '')) || activeSubowners.has(String(account.lid || ''));
            return (
              <label className="subowner-account-option" key={wid || rowKey(account, 0)}>
                <input type="checkbox" disabled={!wid} checked={Boolean(wid && selectedWids.includes(wid))} onChange={(event) => wid ? toggleSelected(wid, event.target.checked) : undefined} />
                <span className="subowner-account-main">
                  <strong>{String(account.displayName || wid || 'Unknown account')}</strong>
                  <span className="subowner-account-ids">
                    {account.wid ? <code>{String(account.wid)}</code> : null}
                    {account.lid ? <code>{String(account.lid)}</code> : null}
                  </span>
                </span>
                <span className="subowner-account-meta">
                  {account.knownType ? <StatusPill>{String(account.knownType)}</StatusPill> : null}
                  {account.accessPlane ? <StatusPill>{String(account.accessPlane)}</StatusPill> : null}
                  {active ? <StatusPill tone="ok">subowner</StatusPill> : null}
                </span>
              </label>
            );
          })}
          {!filteredAccounts.length ? <p className="muted">No matching accounts.</p> : null}
        </div>
        <div className="button-row">
          <button className="primary-button" type="button" disabled={!selectedCount} onClick={() => void run('subowner.grant')}>Make subowner</button>
          <button className="danger-button" type="button" disabled={!selectedCount} onClick={() => void run('subowner.revoke')}>Revoke subowner</button>
        </div>
      </div>
    </Panel>
  );
}

function KnownAccountsPanel(props: {
  inventory: JsonObject;
  roles: string[];
  onReload: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const rows = asArray(props.inventory.rows).map(asRecord);
  const knownTypes = asArray(props.inventory.knownTypes).map(String);
  const accessPlanes = asArray(props.inventory.accessPlanes).map(String);

  const refresh = async () => {
    try {
      const result = await runOperatorAction<JsonObject>('account.refreshKnownAccounts');
      props.onToast('ok', `Refreshed ${String(asRecord(result).contactCount ?? 0)} contacts and ${String(asRecord(result).participantCount ?? 0)} group participants.`);
      props.onReload();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <Panel title="Known Accounts" actions={<button className="secondary-button" type="button" onClick={() => void refresh()}><RefreshCw size={16} aria-hidden />Refresh contacts & group members</button>}>
      <div className="table-wrap account-table-wrap">
        <table className="known-accounts-table">
          <thead>
            <tr>
              <th>Display Name</th>
              <th>WID</th>
              <th>LID</th>
              <th>Known Type</th>
              <th>Access Plane</th>
              <th>Scopes & Roles</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <KnownAccountRow
                key={rowKey(row, index)}
                row={row}
                knownTypes={knownTypes}
                accessPlanes={accessPlanes}
                roles={props.roles}
                onReload={props.onReload}
                onToast={props.onToast}
              />
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length ? <p className="muted">No known accounts.</p> : null}
    </Panel>
  );
}

function KnownAccountRow(props: {
  row: JsonObject;
  knownTypes: string[];
  accessPlanes: string[];
  roles: string[];
  onReload: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const wid = accountWid(props.row);
  const changeKnownType = (value: string) => void changeKnownAccountSelect({
    actionId: 'account.setKnownType',
    label: 'known type',
    body: { wid, knownType: value, confirm: true },
    onReload: props.onReload,
    onToast: props.onToast
  });
  const changeAccessPlane = (value: string) => void changeKnownAccountSelect({
    actionId: 'account.setAccessPlane',
    label: 'access plane',
    body: { wid, accessPlane: value, confirm: true },
    onReload: props.onReload,
    onToast: props.onToast
  });
  return (
    <tr>
      <td>{String(props.row.displayName || '')}</td>
      <td><code>{String(props.row.wid || '')}</code></td>
      <td><code>{String(props.row.lid || '')}</code></td>
      <td>
        <select disabled={!wid} value={String(props.row.knownType || '')} onChange={(event) => changeKnownType(event.target.value)}>
          {props.knownTypes.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
        </select>
      </td>
      <td>
        <select disabled={!wid} value={String(props.row.accessPlane || 'none')} onChange={(event) => changeAccessPlane(event.target.value)}>
          {props.accessPlanes.map((plane) => <option key={plane} value={plane}>{plane}</option>)}
        </select>
      </td>
      <td>
        <div className="account-scope-roles">
          {asArray(props.row.scopesAndRoles).map((scope, index) => {
            const record = asRecord(scope);
            return (
              <div className="account-scope-role" key={`${String(record.scopeId || index)}:${String(record.roleName || '')}`}>
                <span>
                  <b>{String(record.scopeName || record.scopeId || '')}</b>
                  <small>{String(record.groupDisplayName || record.groupWid || '')}</small>
                </span>
                <select disabled={!wid} value={String(record.roleName || 'none')} onChange={(event) => void changeKnownAccountSelect({
                  actionId: 'account.setScopedRole',
                  label: 'scoped role',
                  body: { wid, scopeId: String(record.scopeId || ''), roleName: event.target.value, confirm: true },
                  onReload: props.onReload,
                  onToast: props.onToast
                })}>
                  <option value="none">none</option>
                  {props.roles.map((role) => <option key={role} value={role}>{role}</option>)}
                </select>
              </div>
            );
          })}
          {!asArray(props.row.scopesAndRoles).length ? <span className="muted">none</span> : null}
        </div>
      </td>
    </tr>
  );
}

function PermissionToolsPanel(props: {
  roles: string[];
  onReload: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [roleForm, setRoleForm] = useState({
    targetWid: '',
    roleName: props.roles[0] || '',
    scopeId: ''
  });
  const [overrideForm, setOverrideForm] = useState({
    targetWid: '',
    action: '',
    scopeId: '',
    reason: ''
  });
  const [inspectForm, setInspectForm] = useState({
    actorWid: '',
    targetWid: '',
    action: '',
    scopeId: ''
  });
  const [result, setResult] = useState<unknown>(null);

  useEffect(() => {
    if (!roleForm.roleName && props.roles[0]) {
      setRoleForm((current) => ({ ...current, roleName: props.roles[0] || '' }));
    }
  }, [roleForm.roleName, props.roles]);

  const updateRole = (key: keyof typeof roleForm, value: string) => setRoleForm((current) => ({ ...current, [key]: value }));
  const updateOverride = (key: keyof typeof overrideForm, value: string) => setOverrideForm((current) => ({ ...current, [key]: value }));
  const updateInspect = (key: keyof typeof inspectForm, value: string) => setInspectForm((current) => ({ ...current, [key]: value }));

  const runRole = async (actionId: 'permission.grant' | 'permission.revoke') => {
    if (!roleForm.targetWid.trim() || !roleForm.roleName.trim()) {
      props.onToast('warn', 'Target WID and role are required.');
      return;
    }
    if (!window.confirm(`${actionId === 'permission.grant' ? 'Grant' : 'Revoke'} ${roleForm.roleName} for ${roleForm.targetWid}?`)) return;
    try {
      const payload = await runOperatorAction(actionId, {
        targetWid: roleForm.targetWid.trim(),
        roleName: roleForm.roleName.trim(),
        ...(roleForm.scopeId.trim() ? { scopeId: roleForm.scopeId.trim() } : {}),
        confirm: true
      });
      setResult(payload);
      props.onToast('ok', 'Permission role action completed.');
      props.onReload();
    } catch (error) {
      setResult({ error: errorMessage(error) });
      props.onToast('error', errorMessage(error));
    }
  };

  const runOverride = async (actionId: 'permission.allow' | 'permission.deny' | 'permission.clearOverride') => {
    if (!overrideForm.targetWid.trim() || !overrideForm.action.trim()) {
      props.onToast('warn', 'Target WID and permission action are required.');
      return;
    }
    if (!window.confirm(`${actionId.replace('permission.', '')} ${overrideForm.action} for ${overrideForm.targetWid}?`)) return;
    try {
      const payload = await runOperatorAction(actionId, {
        targetWid: overrideForm.targetWid.trim(),
        action: overrideForm.action.trim(),
        ...(overrideForm.scopeId.trim() ? { scopeId: overrideForm.scopeId.trim() } : {}),
        ...(overrideForm.reason.trim() && actionId !== 'permission.clearOverride' ? { reason: overrideForm.reason.trim() } : {}),
        confirm: true
      });
      setResult(payload);
      props.onToast('ok', 'Permission override action completed.');
      props.onReload();
    } catch (error) {
      setResult({ error: errorMessage(error) });
      props.onToast('error', errorMessage(error));
    }
  };

  const runInspect = async (actionId: 'permission.effective' | 'permission.whoCan' | 'permission.why' | 'permission.simulate') => {
    const body: JsonObject = actionId === 'permission.effective'
      ? {
          targetWid: inspectForm.targetWid.trim(),
          ...(inspectForm.scopeId.trim() ? { scopeId: inspectForm.scopeId.trim() } : {})
        }
      : actionId === 'permission.whoCan'
        ? {
            action: inspectForm.action.trim(),
            ...(inspectForm.scopeId.trim() ? { scopeId: inspectForm.scopeId.trim() } : {})
          }
        : {
            actorWid: inspectForm.actorWid.trim(),
            action: inspectForm.action.trim(),
            ...(inspectForm.scopeId.trim() ? { scopeId: inspectForm.scopeId.trim() } : {}),
            ...(inspectForm.targetWid.trim() ? { targetWid: inspectForm.targetWid.trim() } : {})
          };
    if ((actionId === 'permission.effective' && !body.targetWid) || (actionId !== 'permission.effective' && !body.action)) {
      props.onToast('warn', 'Fill the required fields for this permission lookup.');
      return;
    }
    if ((actionId === 'permission.why' || actionId === 'permission.simulate') && !body.actorWid) {
      props.onToast('warn', 'Actor WID is required for why/simulate.');
      return;
    }
    try {
      const payload = await runOperatorAction(actionId, body);
      setResult(payload);
      props.onToast('ok', 'Permission lookup completed.');
    } catch (error) {
      setResult({ error: errorMessage(error) });
      props.onToast('error', errorMessage(error));
    }
  };

  return (
    <Panel title="Permission Tools" actions={result !== null ? <StatusPill tone="ok">Result ready</StatusPill> : null}>
      <div className="content-grid compact">
        <section className="permission-tool-card">
          <h3>Roles</h3>
          <div className="form-grid compact">
            <label>Target WID<input value={roleForm.targetWid} onChange={(event) => updateRole('targetWid', event.target.value)} placeholder="351...@c.us" /></label>
            <label>Role<input list="permissionRoleOptions" value={roleForm.roleName} onChange={(event) => updateRole('roleName', event.target.value)} /></label>
            <label className="span-2">Scope ID<input value={roleForm.scopeId} onChange={(event) => updateRole('scopeId', event.target.value)} placeholder="optional" /></label>
          </div>
          <datalist id="permissionRoleOptions">
            {props.roles.map((role) => <option key={role} value={role} />)}
          </datalist>
          <div className="button-row">
            <button className="primary-button" type="button" onClick={() => void runRole('permission.grant')}>Grant role</button>
            <button className="danger-button" type="button" onClick={() => void runRole('permission.revoke')}>Revoke role</button>
          </div>
        </section>
        <section className="permission-tool-card">
          <h3>Overrides</h3>
          <div className="form-grid compact">
            <label>Target WID<input value={overrideForm.targetWid} onChange={(event) => updateOverride('targetWid', event.target.value)} /></label>
            <label>Permission<input value={overrideForm.action} onChange={(event) => updateOverride('action', event.target.value)} placeholder="plugin.configure" /></label>
            <label>Scope ID<input value={overrideForm.scopeId} onChange={(event) => updateOverride('scopeId', event.target.value)} placeholder="optional" /></label>
            <label>Reason<input value={overrideForm.reason} onChange={(event) => updateOverride('reason', event.target.value)} placeholder="optional" /></label>
          </div>
          <div className="button-row">
            <button className="primary-button" type="button" onClick={() => void runOverride('permission.allow')}>Allow</button>
            <button className="danger-button" type="button" onClick={() => void runOverride('permission.deny')}>Deny</button>
            <button className="secondary-button" type="button" onClick={() => void runOverride('permission.clearOverride')}>Clear</button>
          </div>
        </section>
        <section className="permission-tool-card">
          <h3>Inspect</h3>
          <div className="form-grid compact">
            <label>Actor WID<input value={inspectForm.actorWid} onChange={(event) => updateInspect('actorWid', event.target.value)} /></label>
            <label>Target WID<input value={inspectForm.targetWid} onChange={(event) => updateInspect('targetWid', event.target.value)} /></label>
            <label>Permission<input value={inspectForm.action} onChange={(event) => updateInspect('action', event.target.value)} /></label>
            <label>Scope ID<input value={inspectForm.scopeId} onChange={(event) => updateInspect('scopeId', event.target.value)} /></label>
          </div>
          <div className="button-row">
            <button className="secondary-button" type="button" onClick={() => void runInspect('permission.effective')}>Effective</button>
            <button className="secondary-button" type="button" onClick={() => void runInspect('permission.whoCan')}>Who can</button>
            <button className="secondary-button" type="button" onClick={() => void runInspect('permission.why')}>Why</button>
            <button className="secondary-button" type="button" onClick={() => void runInspect('permission.simulate')}>Simulate</button>
          </div>
        </section>
      </div>
      {result !== null ? <JsonBlock value={result} /> : null}
    </Panel>
  );
}

function AuditOpsPage(props: ActionPageProps): ReactElement {
  const audit = usePageData<unknown[]>('/api/v1/audit', props.refreshKey, props.onAuthLost);
  const outbox = usePageData<unknown[]>('/api/v1/outbox', props.refreshKey, props.onAuthLost);
  const [result, setResult] = useState<unknown>(null);
  return (
    <div className="page-stack">
      <PageFrame state={audit}>{(data) => <Panel title="Recent Audit Events"><DataTable rows={data} /></Panel>}</PageFrame>
      <PageFrame state={outbox}>{(data) => (
        <Panel title="Outbox">
          <DataTable rows={data} actions={(row) => (
            <OutboxRowActions
              row={row}
              onResult={setResult}
              onChanged={outbox.reload}
              onToast={props.onToast}
            />
          )} />
        </Panel>
      )}</PageFrame>
      {result !== null ? <Panel title="Outbox Action Result"><JsonBlock value={result} /></Panel> : null}
      <ActionRunner actions={props.actions} onToast={props.onToast} />
    </div>
  );
}

function OutboxRowActions(props: {
  row: unknown;
  onResult: (value: unknown) => void;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement | null {
  const record = asRecord(props.row);
  const id = String(record.id || '');
  if (!id) return null;
  const show = async () => {
    try {
      const payload = await runOperatorAction('outbox.show', { id });
      props.onResult(payload);
      props.onToast('ok', 'Outbox message loaded.');
    } catch (error) {
      props.onResult({ error: errorMessage(error) });
      props.onToast('error', errorMessage(error));
    }
  };
  const retry = async () => {
    if (!window.confirm(`Retry outbox message ${id}?`)) return;
    try {
      const payload = await runOperatorAction('outbox.retry', { id, confirm: true });
      props.onResult(payload);
      props.onToast('ok', 'Outbox message queued for retry.');
      props.onChanged();
    } catch (error) {
      props.onResult({ error: errorMessage(error) });
      props.onToast('error', errorMessage(error));
    }
  };
  return (
    <div className="row-actions">
      <button className="icon-button" type="button" title="Inspect outbox message" aria-label="Inspect outbox message" onClick={() => void show()}><Search size={15} aria-hidden /></button>
      <button className="icon-button" type="button" title="Retry outbox message" aria-label="Retry outbox message" onClick={() => void retry()}><RefreshCw size={15} aria-hidden /></button>
    </div>
  );
}

function ContainerRuntimePage(props: PageProps): ReactElement {
  const state = usePageData<JsonObject>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <div className="page-stack">
          <QuickActionButtons actions={props.actions} onToast={props.onToast} />
          <ResourceView value={data} />
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </div>
      )}
    </PageFrame>
  );
}

function SettingsDataPage(props: PageProps): ReactElement {
  const state = usePageData<unknown[]>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <div className="page-stack">
          <Panel title="Runtime Settings">
            <DataTable rows={data} />
          </Panel>
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </div>
      )}
    </PageFrame>
  );
}

function CommandParityPage(props: PageProps): ReactElement {
  const state = usePageData<unknown[]>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <div className="page-stack">
          <Panel title="Command Inventory">
            <DataTable rows={data} />
          </Panel>
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </div>
      )}
    </PageFrame>
  );
}

function TableDataPage(props: PageProps & { title: string }): ReactElement {
  const state = usePageData<unknown[]>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <div className="page-stack">
          <Panel title={props.title}>
            <DataTable rows={data} />
          </Panel>
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </div>
      )}
    </PageFrame>
  );
}

function CatalogPage(props: PageProps): ReactElement {
  const state = usePageData<CatalogResponse>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <>
          <div className="content-grid">
            <Panel title="Controls"><DataTable rows={data.controls} /></Panel>
            <Panel title="Actions"><DataTable rows={data.actions} /></Panel>
          </div>
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </>
      )}
    </PageFrame>
  );
}

function GenericDataPage(props: PageProps): ReactElement {
  const state = usePageData<unknown>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <>
          <ResourceView value={data} />
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </>
      )}
    </PageFrame>
  );
}

interface PageProps extends ActionPageProps {
  page: OperatorConsolePageDescriptor;
}

interface ActionPageProps {
  refreshKey: number;
  onAuthLost: () => void;
  onToast: (tone: ToastTone, message: string) => void;
  actions: OperatorConsoleActionDescriptor[];
}

interface AsyncState<T> {
  data: T | null;
  loading: boolean;
  error: string;
  reload: () => void;
}

function usePageData<T>(path: string, refreshKey: number, onAuthLost: () => void): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    void api<T>(path)
      .then((payload) => {
        if (!cancelled) setData(payload);
      })
      .catch((error) => {
        if (error instanceof ApiError && error.status === 401) {
          onAuthLost();
          return;
        }
        if (!cancelled) setError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [path, refreshKey, localRefresh, onAuthLost]);

  return {
    data,
    loading,
    error,
    reload: () => setLocalRefresh((value) => value + 1)
  };
}

function useOptionalPageData<T>(path: string | null, refreshKey: number, onAuthLost: () => void): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const [error, setError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);

  useEffect(() => {
    if (!path) {
      setData(null);
      setLoading(false);
      setError('');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    void api<T>(path)
      .then((payload) => {
        if (!cancelled) setData(payload);
      })
      .catch((error) => {
        if (error instanceof ApiError && error.status === 401) {
          onAuthLost();
          return;
        }
        if (!cancelled) setError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [path, refreshKey, localRefresh, onAuthLost]);

  return {
    data,
    loading,
    error,
    reload: () => setLocalRefresh((value) => value + 1)
  };
}

function PageFrame<T>(props: { state: AsyncState<T>; children: (data: T) => ReactNode }): ReactElement {
  if (props.state.loading && props.state.data === null) {
    return <LoadingPanel />;
  }
  if (props.state.error) {
    return <EmptyState title="Unable to load page" description={props.state.error} tone="error" />;
  }
  if (props.state.data === null) {
    return <EmptyState title="No data" description="This endpoint returned no data." />;
  }
  return <>{props.children(props.state.data)}</>;
}

function LoadingPanel(): ReactElement {
  return (
    <Panel title="Loading">
      <div className="loading-row"><RefreshCw size={18} aria-hidden /> Fetching current state</div>
    </Panel>
  );
}

function EmptyState(props: { title: string; description: string; tone?: 'error' | 'neutral' }): ReactElement {
  return (
    <section className={`empty-state ${props.tone ?? 'neutral'}`}>
      {props.tone === 'error' ? <AlertTriangle size={22} aria-hidden /> : <Activity size={22} aria-hidden />}
      <h2>{props.title}</h2>
      <p>{props.description}</p>
    </section>
  );
}

function Panel(props: { title: string; children: ReactNode; actions?: ReactNode }): ReactElement {
  return (
    <section className="panel">
      <header className="panel-header">
        <h2>{props.title}</h2>
        {props.actions ? <div className="panel-actions">{props.actions}</div> : null}
      </header>
      {props.children}
    </section>
  );
}

function Metric(props: { title: string; value: string; tone?: 'ok' | 'warn' | 'error' }): ReactElement {
  return (
    <section className={`metric ${props.tone ?? ''}`}>
      <span>{props.title}</span>
      <strong>{props.value}</strong>
    </section>
  );
}

function ControlSections(props: {
  controls: ControlValueResponse[];
  scopeId?: string | undefined;
  onToast: (tone: ToastTone, message: string) => void;
  onChanged: () => void;
}): ReactElement {
  const visible = props.controls
    .filter((control) => control.descriptor.visibility !== 'internal')
    .sort((left, right) => left.descriptor.section.localeCompare(right.descriptor.section) || left.descriptor.order - right.descriptor.order);
  const sections = new Map<string, ControlValueResponse[]>();
  for (const control of visible) {
    const entries = sections.get(control.descriptor.section) ?? [];
    entries.push(control);
    sections.set(control.descriptor.section, entries);
  }

  if (!visible.length) {
    return <EmptyState title="No controls" description="No configurable controls are registered for this page." />;
  }

  return (
    <div className="page-stack">
      {Array.from(sections.entries()).map(([section, controls]) => (
        <Panel key={section} title={section}>
          <div className="control-list">
            {controls.map((control) => (
              <ControlField key={control.descriptor.id} control={control} scopeId={props.scopeId} onChanged={props.onChanged} onToast={props.onToast} />
            ))}
          </div>
        </Panel>
      ))}
    </div>
  );
}

function ControlField(props: {
  control: ControlValueResponse;
  scopeId?: string | undefined;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const { descriptor } = props.control;
  const [draft, setDraft] = useState(formatControlDraft(props.control));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(formatControlDraft(props.control));
  }, [props.control]);

  const save = async (raw: string | boolean = draft) => {
    if (!descriptor.configurable || saving) {
      return;
    }
    if (descriptor.dangerous && !window.confirm(descriptor.confirmation?.message ?? `Apply dangerous control ${descriptor.label}?`)) {
      setDraft(formatControlDraft(props.control));
      return;
    }
    if (props.control.redacted && typeof raw === 'string' && !raw.trim()) {
      return;
    }

    setSaving(true);
    try {
      await api(`/api/v1/operator-console/controls/${encodeURIComponent(descriptor.id)}`, {
        method: 'PATCH',
        bodyJson: {
          value: parseControlValue(raw, descriptor.schema.type),
          ...(props.scopeId ? { scopeId: props.scopeId } : {})
        }
      });
      props.onToast('ok', `Saved ${descriptor.label}.`);
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
      setDraft(formatControlDraft(props.control));
    } finally {
      setSaving(false);
    }
  };

  const common = {
    disabled: !descriptor.configurable || saving,
    'aria-label': descriptor.label
  };
  const options = descriptor.ui.options ?? descriptor.schema.enum ?? [];
  const input = (() => {
    if (descriptor.schema.type === 'boolean' || descriptor.ui.widget === 'toggle') {
      const checked = draft === true || draft === 'true';
      return <input {...common} type="checkbox" checked={checked} onChange={(event) => {
        const value = event.target.checked;
        setDraft(value);
        void save(value);
      }} />;
    }
    if (descriptor.ui.widget === 'select' || descriptor.ui.widget === 'segmented' || descriptor.schema.type === 'enum') {
      return (
        <select {...common} value={String(draft)} onChange={(event) => {
          setDraft(event.target.value);
          void save(event.target.value);
        }}>
          <option value="">Unset</option>
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      );
    }
    if (descriptor.schema.type === 'object' || descriptor.schema.type === 'array' || descriptor.ui.widget === 'json' || descriptor.ui.widget === 'tags') {
      return <textarea {...common} rows={descriptor.schema.type === 'array' ? 3 : 6} value={String(draft)} onChange={(event) => setDraft(event.target.value)} onBlur={() => void save()} />;
    }
    if (descriptor.schema.type === 'number' || descriptor.ui.widget === 'number' || descriptor.ui.widget === 'port' || descriptor.ui.widget === 'duration') {
      return <input {...common} type="number" min={descriptor.schema.min} max={descriptor.schema.max} value={String(draft)} onChange={(event) => setDraft(event.target.value)} onBlur={() => void save()} />;
    }
    return (
      <input
        {...common}
        type={descriptor.schema.type === 'secret' || descriptor.ui.widget === 'secret' ? 'password' : descriptor.ui.widget === 'url' ? 'url' : 'text'}
        placeholder={props.control.redacted ? 'Configured; enter a new value to replace' : undefined}
        value={String(draft)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => void save()}
      />
    );
  })();

  return (
    <div className={descriptor.dangerous ? 'control-field dangerous' : 'control-field'}>
      <div className="control-copy">
        <label>{descriptor.label}</label>
        <p>{descriptor.description}</p>
        <div className="control-meta">
          <StatusPill tone={restartTone(props.control.restartRequirement)}>{String(props.control.restartRequirement).replaceAll('_', ' ')}</StatusPill>
          {props.control.source ? <span>{props.control.source}</span> : null}
          {descriptor.sensitivity.sensitive ? <span>sensitive</span> : null}
        </div>
      </div>
      <div className="control-input">
        {input}
        {saving ? <span className="saving">Saving</span> : null}
      </div>
    </div>
  );
}

function RemoteAccessForm(props: {
  data: RemoteAccessState;
  onSaved: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [form, setForm] = useState(remoteAccessForm(props.data.saved));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setForm(remoteAccessForm(props.data.saved));
  }, [props.data]);

  const save = async () => {
    if (form.operatorConsoleAllowBroadBind && !window.confirm('Allowing all interfaces can expose host-admin controls. Save this remote access setting?')) {
      return;
    }
    setSaving(true);
    try {
      await api('/api/v1/platform-settings/remote-access', { method: 'POST', bodyJson: form });
      props.onToast('ok', 'Saved remote access settings.');
      props.onSaved();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const update = (key: keyof typeof form, value: string | number | boolean) => setForm((current) => ({ ...current, [key]: value }));

  return (
    <Panel title="Remote Access" actions={props.data.restartRequired ? <StatusPill tone="warn">Restart required</StatusPill> : <StatusPill tone="ok">Running config matches</StatusPill>}>
      <div className="form-grid">
        <label>Host<input value={form.operatorConsoleHost} onChange={(event) => update('operatorConsoleHost', event.target.value)} onBlur={() => void save()} /></label>
        <label>Port<input type="number" min="1" max="65535" value={form.operatorConsolePort} onChange={(event) => update('operatorConsolePort', Number(event.target.value))} onBlur={() => void save()} /></label>
        <label className="span-2">Public origin<input type="url" value={form.operatorConsolePublicOrigin} onChange={(event) => update('operatorConsolePublicOrigin', event.target.value)} onBlur={() => void save()} /></label>
        <label className="span-2">New admin token<input type="password" value={form.operatorConsoleAdminToken} onChange={(event) => update('operatorConsoleAdminToken', event.target.value)} onBlur={() => form.operatorConsoleAdminToken ? void save() : undefined} placeholder={props.data.saved.adminTokenConfigured ? 'Configured; enter a new token to rotate' : 'Set an admin token'} /></label>
        <label className="span-2">Additional allowed origins<textarea rows={3} value={form.operatorConsoleAllowedOrigins} onChange={(event) => update('operatorConsoleAllowedOrigins', event.target.value)} onBlur={() => void save()} /></label>
        <label className="check"><input type="checkbox" checked={form.operatorConsoleAllowBroadBind} onChange={(event) => {
          update('operatorConsoleAllowBroadBind', event.target.checked);
          void save();
        }} />Allow all interfaces</label>
        <label className="check"><input type="checkbox" checked={form.operatorConsoleStartOnBoot} onChange={(event) => {
          update('operatorConsoleStartOnBoot', event.target.checked);
          void save();
        }} />Start on machine boot</label>
      </div>
      <div className="form-actions">
        <button className="secondary-button" type="button" disabled={saving} onClick={() => void save()}><Save size={16} aria-hidden />Save</button>
      </div>
      <div className="content-grid compact">
        <Panel title="Effective"><KeyValueTable value={props.data.effective} /></Panel>
        <Panel title="Saved"><KeyValueTable value={props.data.saved} /></Panel>
      </div>
    </Panel>
  );
}

function TailscalePanel(props: {
  data: TailscaleAccessState;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const run = async (path: string, method = 'POST', bodyJson?: unknown) => {
    try {
      await api(path, { method, bodyJson });
      props.onToast('ok', 'Tailscale setting updated.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  const copyUrl = async () => {
    const url = props.data.url || props.data.publicOrigin || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      props.onToast('ok', 'Tailscale URL copied.');
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  const url = props.data.url || props.data.publicOrigin || '';
  return (
    <Panel title="Tailscale Access" actions={<StatusPill tone={props.data.serving ? 'ok' : props.data.available ? 'warn' : 'error'}>{props.data.serving ? 'Serving' : props.data.available ? 'Available' : 'Unavailable'}</StatusPill>}>
      <div className="button-row">
        <button className="secondary-button" type="button" onClick={() => void run('/api/v1/platform-settings/tailscale-access/connect')}><Play size={16} aria-hidden />Connect</button>
        <button className="secondary-button" type="button" onClick={() => void run('/api/v1/platform-settings/tailscale-access/disconnect')}><Square size={16} aria-hidden />Disconnect</button>
        <label className="check inline"><input type="checkbox" checked={props.data.startOnBoot} onChange={(event) => void run('/api/v1/platform-settings/tailscale-access/start-on-boot', 'PATCH', { enabled: event.target.checked })} />Start on boot</label>
        <button className="icon-button" type="button" title="Copy URL" aria-label="Copy Tailscale URL" disabled={!url} onClick={() => void copyUrl()}><Copy size={16} aria-hidden /></button>
      </div>
      {props.data.loginUrl ? <p><a href={props.data.loginUrl} target="_blank" rel="noreferrer">Open Tailscale login</a></p> : null}
      {url ? <p><a href={url} target="_blank" rel="noreferrer">{url}</a></p> : null}
      <KeyValueTable value={props.data} />
      {props.data.logs ? <pre className="log-block">{props.data.logs}</pre> : null}
    </Panel>
  );
}

function WaAccountManager(props: {
  profiles: LauncherState['profiles'];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const groups = botAccountGroups(props.profiles);
  if (!groups.length) {
    return (
      <Panel title="WhatsApp Accounts">
        <p className="muted">No WhatsApp accounts are configured yet.</p>
      </Panel>
    );
  }
  return (
    <Panel title="WhatsApp Accounts">
      <div className="wa-account-grid">
        {groups.map((group) => (
          <WaAccountCard
            key={group.id}
            group={group}
            allProfiles={props.profiles}
            onChanged={props.onChanged}
            onToast={props.onToast}
          />
        ))}
      </div>
    </Panel>
  );
}

function WaAccountCard(props: {
  group: ReturnType<typeof botAccountGroups>[number];
  allProfiles: LauncherState['profiles'];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const [addEnvFile, setAddEnvFile] = useState('');
  const movable = props.allProfiles.filter((profile) => profile.botAccountId !== props.group.id && !profile.bot.running);
  const saveAccountName = async (value: string) => {
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(props.group.primary.envFile)}/names`, {
        method: 'PATCH',
        bodyJson: { botAccountDisplayName: value.trim() || null }
      });
      props.onToast('ok', 'Saved account name.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  const addProfile = async () => {
    const envFile = addEnvFile || movable[0]?.envFile || '';
    if (!envFile) return;
    await assignProfileToAccount(envFile, props.group.id, props.group.displayName, props.onToast, props.onChanged);
    setAddEnvFile('');
  };
  return (
    <section className="wa-account-card">
      <header className="wa-account-head">
        <div>
          <h3>{props.group.displayName}</h3>
          <p className="muted">{props.group.id} / {props.group.profiles.length} bot profiles</p>
        </div>
      </header>
      <div className="form-grid compact">
        <label className="span-2">
          Account display name
          <input defaultValue={props.group.primary.botAccountDisplayName || ''} onBlur={(event) => void saveAccountName(event.target.value)} />
        </label>
        <label>
          Add stopped profile
          <select value={addEnvFile} disabled={!movable.length} onChange={(event) => setAddEnvFile(event.target.value)}>
            <option value="">{movable.length ? 'Choose profile' : 'No stopped profiles'}</option>
            {movable.map((profile) => <option key={profile.envFile} value={profile.envFile}>{profileDisplayLabel(profile)} ({profile.envFile})</option>)}
          </select>
        </label>
        <div className="form-actions">
          <button className="secondary-button" type="button" disabled={!movable.length} onClick={() => void addProfile()}>Add</button>
        </div>
      </div>
      <div className="wa-profile-list">
        {props.group.profiles.map((profile) => (
          <WaAccountProfileRow
            key={profile.envFile}
            accountId={props.group.id}
            profile={profile}
            onChanged={props.onChanged}
            onToast={props.onToast}
          />
        ))}
      </div>
    </section>
  );
}

function WaAccountProfileRow(props: {
  accountId: string;
  profile: LauncherState['profiles'][number];
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const remove = async () => {
    if (!window.confirm(`Remove ${props.profile.botProfileId} from this bot account?`)) return;
    await assignProfileToAccount(
      props.profile.envFile,
      props.profile.botProfileId,
      props.profile.botProfileDisplayName || props.profile.botProfileId,
      props.onToast,
      props.onChanged
    );
  };
  return (
    <div className="wa-profile-row">
      <span>
        <b>{profileDisplayLabel(props.profile)}</b>
        <small>{props.profile.envFile}</small>
      </span>
      <StatusPill tone={props.profile.bot.running ? 'ok' : 'warn'}>{props.profile.bot.running ? 'running' : 'stopped'}</StatusPill>
      {props.profile.botAccountId !== props.profile.botProfileId ? (
        <button className="secondary-button" type="button" disabled={props.profile.bot.running} onClick={() => void remove()}>Remove from account</button>
      ) : null}
    </div>
  );
}

function CreateProfilePanel(props: { onCreated: () => void; onToast: (tone: ToastTone, message: string) => void }): ReactElement {
  const [form, setForm] = useState({
    botAccountId: '',
    botAccountDisplayName: '',
    botProfileId: '',
    botProfileDisplayName: '',
    appPort: 3000,
    enableWhatsappRuntime: false,
    waLinkMethod: 'pairing_code'
  });
  const update = (key: keyof typeof form, value: string | number | boolean) => setForm((current) => ({ ...current, [key]: value }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await api('/api/v1/profiles', {
        method: 'POST',
        bodyJson: {
          botAccountId: form.botAccountId || form.botProfileId,
          botAccountDisplayName: form.botAccountDisplayName || undefined,
          botProfileId: form.botProfileId,
          botProfileDisplayName: form.botProfileDisplayName || undefined,
          appPort: form.appPort,
          settings: {
            enableWhatsappRuntime: form.enableWhatsappRuntime,
            startOnOperatorConsoleBoot: false,
            waLinkMethod: form.waLinkMethod,
            waPairingPhoneNumber: '',
            waPairingCodeShowNotification: true,
            waPairingCodeIntervalMs: 180000
          }
        }
      });
      props.onToast('ok', 'Created bot profile.');
      props.onCreated();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  return (
    <Panel title="Create Bot Profile">
      <form className="form-grid" onSubmit={(event) => void submit(event)}>
        <label>Bot profile ID<input required value={form.botProfileId} onChange={(event) => update('botProfileId', event.target.value)} /></label>
        <label>Bot account ID<input value={form.botAccountId} onChange={(event) => update('botAccountId', event.target.value)} placeholder="Defaults to profile ID" /></label>
        <label>Profile display name<input value={form.botProfileDisplayName} onChange={(event) => update('botProfileDisplayName', event.target.value)} /></label>
        <label>Account display name<input value={form.botAccountDisplayName} onChange={(event) => update('botAccountDisplayName', event.target.value)} /></label>
        <label>App port<input required type="number" min="1" max="65535" value={form.appPort} onChange={(event) => update('appPort', Number(event.target.value))} /></label>
        <label>Link method<select value={form.waLinkMethod} onChange={(event) => update('waLinkMethod', event.target.value)}>
          <option value="pairing_code">Pairing code</option>
          <option value="qr">QR</option>
        </select></label>
        <label className="check"><input type="checkbox" checked={form.enableWhatsappRuntime} onChange={(event) => update('enableWhatsappRuntime', event.target.checked)} />Enable WhatsApp runtime</label>
        <div className="form-actions"><button className="primary-button" type="submit"><Save size={16} aria-hidden />Create</button></div>
      </form>
    </Panel>
  );
}

function ProfileCard(props: {
  profile: LauncherState['profiles'][number];
  connection: WhatsappConnectionState | undefined;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement {
  const profile = props.profile;
  const runProfileAction = async (action: 'start' | 'stop' | 'restart' | 'delete') => {
    if (action === 'delete' && !window.confirm(`Delete bot profile ${profile.envFile}?`)) {
      return;
    }
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}${action === 'delete' ? '' : `/${action}`}`, {
        method: action === 'delete' ? 'DELETE' : 'POST'
      });
      props.onToast('ok', `${action} requested for ${profile.botProfileId}.`);
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  const saveSettings = async (patch: Partial<LauncherState['profiles'][number]['settings']>) => {
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}/settings`, {
        method: 'POST',
        bodyJson: { ...profile.settings, ...patch }
      });
      props.onToast('ok', 'Saved profile settings.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  const runWaAction = async (actionId: string, dangerous = false) => {
    if (dangerous && !window.confirm(`Run ${actionId} for ${profile.botProfileId}?`)) {
      return;
    }
    try {
      await api(`/api/v1/operator-console/actions/${encodeURIComponent(actionId)}`, {
        method: 'POST',
        bodyJson: { envFile: profile.envFile, confirm: dangerous ? true : undefined }
      });
      props.onToast('ok', `${actionId} requested.`);
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  const saveNames = async (patch: { botAccountDisplayName?: string | null; botProfileDisplayName?: string | null }) => {
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}/names`, {
        method: 'PATCH',
        bodyJson: patch
      });
      props.onToast('ok', 'Saved profile names.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };

  const moveAccount = async (botAccountId: string) => {
    const nextAccountId = botAccountId.trim();
    if (!nextAccountId || nextAccountId === profile.botAccountId) return;
    if (!window.confirm(`Move ${profile.botProfileId} to bot account ${nextAccountId}?`)) return;
    await assignProfileToAccount(profile.envFile, nextAccountId, profile.botAccountDisplayName || '', props.onToast, props.onChanged);
  };

  return (
    <section className="profile-card">
      <header>
        <div>
          <h2>{profile.botProfileDisplayName || profile.botProfileId}</h2>
          <p>{profile.botAccountDisplayName || profile.botAccountId} / {profile.envFile}</p>
        </div>
        <StatusPill tone={profile.bot.running ? 'ok' : 'warn'}>{profile.bot.running ? 'running' : 'stopped'}</StatusPill>
      </header>
      <div className="button-row">
        <button className="secondary-button" type="button" onClick={() => void runProfileAction('start')}><Play size={16} aria-hidden />Start</button>
        <button className="secondary-button" type="button" onClick={() => void runProfileAction('stop')}><Square size={16} aria-hidden />Stop</button>
        <button className="secondary-button" type="button" onClick={() => void runProfileAction('restart')}><RefreshCw size={16} aria-hidden />Restart</button>
        {profile.envFile !== '.env' ? <button className="danger-button" type="button" onClick={() => void runProfileAction('delete')}><Trash2 size={16} aria-hidden />Delete</button> : null}
      </div>
      <div className="form-grid compact">
        <label>Account display name<input defaultValue={profile.botAccountDisplayName || ''} onBlur={(event) => void saveNames({ botAccountDisplayName: event.target.value.trim() || null })} /></label>
        <label>Profile display name<input defaultValue={profile.botProfileDisplayName || ''} onBlur={(event) => void saveNames({ botProfileDisplayName: event.target.value.trim() || null })} /></label>
        <label>Bot account ID<input defaultValue={profile.botAccountId} disabled={profile.bot.running} onBlur={(event) => void moveAccount(event.target.value)} /></label>
      </div>
      <div className="form-grid compact">
        <label className="check"><input type="checkbox" defaultChecked={profile.settings.enableWhatsappRuntime} onChange={(event) => void saveSettings({ enableWhatsappRuntime: event.target.checked })} />WhatsApp runtime</label>
        <label className="check"><input type="checkbox" defaultChecked={profile.settings.startOnOperatorConsoleBoot} onChange={(event) => void saveSettings({ startOnOperatorConsoleBoot: event.target.checked })} />Start on console boot</label>
        <label>Link method<select defaultValue={profile.settings.waLinkMethod} onChange={(event) => void saveSettings({ waLinkMethod: event.target.value as 'pairing_code' | 'qr' })}>
          <option value="pairing_code">Pairing code</option>
          <option value="qr">QR</option>
        </select></label>
        <label>Pairing phone<input type="tel" inputMode="tel" autoComplete="tel" defaultValue={profile.settings.waPairingPhoneNumber} onBlur={(event) => void saveSettings({ waPairingPhoneNumber: event.target.value })} /></label>
        <label>Pairing interval<input type="number" min="1000" defaultValue={profile.settings.waPairingCodeIntervalMs} onBlur={(event) => void saveSettings({ waPairingCodeIntervalMs: Number(event.target.value) })} /></label>
        <label className="check"><input type="checkbox" defaultChecked={profile.settings.waPairingCodeShowNotification} onChange={(event) => void saveSettings({ waPairingCodeShowNotification: event.target.checked })} />Show pairing notification</label>
      </div>
      <div className="wa-panel">
        <div className="status-row">
          <StatusPill tone={props.connection?.runtimeStatus?.whatsappReady ? 'ok' : props.connection?.bridge.healthReachable ? 'warn' : 'error'}>
            {props.connection?.runtimeStatus?.state ?? 'runtime unavailable'}
          </StatusPill>
          {props.connection?.runtimeStatus?.botWid ? <span>{props.connection.runtimeStatus.botWid}</span> : null}
        </div>
        {props.connection?.runtimeStatusError ? <p className="warning">{props.connection.runtimeStatusError.message}</p> : null}
        {props.connection?.runtimeStatus?.pairingCode ? <p className="pairing-code">{props.connection.runtimeStatus.pairingCode.code}</p> : null}
        {props.connection?.runtimeStatus?.qrCode ? <QrMatrixCanvas matrix={props.connection.runtimeStatus.qrCode.matrix} /> : null}
        <div className="button-row">
          <button className="secondary-button" type="button" onClick={() => void runWaAction('whatsapp.pairing.request')}>Request pairing code</button>
          <button className="danger-button" type="button" onClick={() => void runWaAction('whatsapp.session.unpair', true)}>Unpair</button>
        </div>
      </div>
      <pre className="log-block">{profile.logs || 'No profile logs.'}</pre>
    </section>
  );
}

function QrMatrixCanvas(props: { matrix: string[] }): ReactElement | null {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rows = useMemo(() => props.matrix.filter((row) => row.length > 0), [props.matrix]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !rows.length) return;
    const quietZone = 4;
    const cellSize = 8;
    const moduleCount = rows.length + quietZone * 2;
    canvas.width = moduleCount * cellSize;
    canvas.height = moduleCount * cellSize;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000000';
    rows.forEach((row, rowIndex) => {
      for (let columnIndex = 0; columnIndex < row.length; columnIndex += 1) {
        if (row[columnIndex] === '1') {
          context.fillRect(
            (columnIndex + quietZone) * cellSize,
            (rowIndex + quietZone) * cellSize,
            cellSize,
            cellSize
          );
        }
      }
    });
  }, [rows]);

  if (!rows.length) return null;
  return (
    <div className="qr-display">
      <canvas ref={canvasRef} className="qr-canvas" role="img" aria-label="WhatsApp QR code" />
      <details>
        <summary>QR matrix text</summary>
        <pre className="qr-block">{rows.join('\n')}</pre>
      </details>
    </div>
  );
}

function PluginQuickActions(props: {
  row: unknown;
  onChanged: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement | null {
  const pluginId = stringFrom(props.row, ['pluginId', 'id', 'name']);
  if (!pluginId) return null;
  const run = async (path: string, bodyJson: unknown, dangerous = false) => {
    if (dangerous && !window.confirm(`Apply plugin action to ${pluginId}?`)) return;
    try {
      await api(path, { method: 'POST', bodyJson });
      props.onToast('ok', 'Plugin action completed.');
      props.onChanged();
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  return (
    <div className="row-actions">
      <button className="icon-button" type="button" title="Install" aria-label="Install plugin" onClick={() => void run('/api/v1/plugins/install', { pluginId })}><Download size={15} aria-hidden /></button>
      <button className="icon-button" type="button" title="Verify" aria-label="Verify plugin" onClick={() => void run('/api/v1/plugins/verify', { pluginId })}><CheckCircle2 size={15} aria-hidden /></button>
      <button className="icon-button danger" type="button" title="Remove" aria-label="Remove plugin" onClick={() => void run('/api/v1/plugins/remove', { pluginId, force: false, purgeData: false }, true)}><Trash2 size={15} aria-hidden /></button>
    </div>
  );
}

function QuickActionButtons(props: {
  actions: OperatorConsoleActionDescriptor[];
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement | null {
  const actions = props.actions.filter((action) => action.status === 'implemented').slice(0, 8);
  if (!actions.length) return null;
  const run = async (action: OperatorConsoleActionDescriptor) => {
    if (action.dangerous && !window.confirm(`Run ${action.title}?`)) return;
    try {
      await api(`/api/v1/operator-console/actions/${encodeURIComponent(action.id)}`, {
        method: 'POST',
        bodyJson: action.dangerous ? { confirm: true } : {}
      });
      props.onToast('ok', `${action.title} completed.`);
    } catch (error) {
      props.onToast('error', errorMessage(error));
    }
  };
  return (
    <Panel title="Quick Actions">
      <div className="button-row">
        {actions.map((action) => (
          <button className={action.dangerous ? 'danger-button' : 'secondary-button'} type="button" key={action.id} onClick={() => void run(action)}>
            <Play size={16} aria-hidden />
            {action.title}
          </button>
        ))}
      </div>
    </Panel>
  );
}

function ActionRunner(props: {
  actions: OperatorConsoleActionDescriptor[];
  onToast: (tone: ToastTone, message: string) => void;
}): ReactElement | null {
  const actions = props.actions.filter((action) => action.status === 'implemented');
  const [actionId, setActionId] = useState(actions[0]?.id ?? '');
  const [body, setBody] = useState('{}');
  const [confirmed, setConfirmed] = useState(false);
  const [result, setResult] = useState<unknown>(null);
  const selected = actions.find((action) => action.id === actionId);

  useEffect(() => {
    if (!actionId && actions[0]) {
      setActionId(actions[0].id);
    }
  }, [actionId, actions]);

  if (!actions.length) {
    return null;
  }

  const run = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected) return;
    if (selected.dangerous && !confirmed) {
      props.onToast('warn', 'Confirm the dangerous action before running it.');
      return;
    }
    let parsed: JsonObject;
    try {
      parsed = JSON.parse(body || '{}') as JsonObject;
    } catch (error) {
      props.onToast('error', `Invalid JSON body: ${errorMessage(error)}`);
      return;
    }
    try {
      const payload = await api(`/api/v1/operator-console/actions/${encodeURIComponent(selected.id)}`, {
        method: 'POST',
        bodyJson: selected.dangerous ? { ...parsed, confirm: true } : parsed
      });
      setResult(payload);
      props.onToast('ok', `${selected.title} completed.`);
    } catch (error) {
      props.onToast('error', errorMessage(error));
      setResult({ error: errorMessage(error) });
    }
  };

  return (
    <Panel title="Actions">
      <form className="action-runner" onSubmit={(event) => void run(event)}>
        <label>Action<select value={actionId} onChange={(event) => {
          setActionId(event.target.value);
          setConfirmed(false);
          setResult(null);
        }}>
          {actions.map((action) => <option key={action.id} value={action.id}>{action.title}</option>)}
        </select></label>
        {selected ? <p className="muted">{selected.description}</p> : null}
        <label>JSON body<textarea rows={6} value={body} onChange={(event) => setBody(event.target.value)} /></label>
        {selected?.dangerous ? (
          <label className="check"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />Confirm dangerous action</label>
        ) : null}
        <div className="form-actions">
          <button className={selected?.dangerous ? 'danger-button' : 'secondary-button'} type="submit">
            <Play size={16} aria-hidden />
            Run
          </button>
        </div>
      </form>
      {result !== null ? <JsonBlock value={result} /> : null}
    </Panel>
  );
}

function ResourceView(props: { value: unknown }): ReactElement {
  if (Array.isArray(props.value)) {
    return <Panel title="Results"><DataTable rows={props.value} /></Panel>;
  }
  if (props.value && typeof props.value === 'object') {
    const record = props.value as JsonObject;
    const arrays = Object.entries(record).filter(([, value]) => Array.isArray(value));
    const scalars = Object.fromEntries(Object.entries(record).filter(([, value]) => !Array.isArray(value)));
    return (
      <div className="content-grid">
        {Object.keys(scalars).length ? <Panel title="Summary"><KeyValueTable value={scalars} /></Panel> : null}
        {arrays.map(([key, value]) => <Panel key={key} title={titleCase(key)}><DataTable rows={value as unknown[]} /></Panel>)}
        <Panel title="Raw Data"><JsonBlock value={props.value} /></Panel>
      </div>
    );
  }
  return <Panel title="Result"><pre>{String(props.value)}</pre></Panel>;
}

function DataTable(props: { rows: unknown[]; actions?: (row: unknown) => ReactNode }): ReactElement {
  if (!props.rows.length) {
    return <p className="muted">No rows.</p>;
  }
  const columns = tableColumns(props.rows);
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {columns.map((column) => <th key={column}>{titleCase(column)}</th>)}
            {props.actions ? <th aria-label="Actions" /> : null}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row, index) => (
            <tr key={rowKey(row, index)}>
              {columns.map((column) => <td key={column}>{formatCell(asRecord(row)[column])}</td>)}
              {props.actions ? <td>{props.actions(row)}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function KeyValueTable(props: { value: unknown }): ReactElement {
  const entries = Object.entries(asRecord(props.value));
  if (!entries.length) return <p className="muted">No data.</p>;
  return (
    <dl className="key-values">
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>{titleCase(key)}</dt>
          <dd>{formatCell(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

function PillList(props: { values: string[]; empty: string }): ReactElement {
  if (!props.values.length) return <p className="muted">{props.empty}</p>;
  return <div className="pill-list">{props.values.map((value) => <StatusPill key={value}>{value}</StatusPill>)}</div>;
}

function JsonBlock(props: { value: unknown }): ReactElement {
  return <pre className="json-block">{JSON.stringify(props.value, null, 2)}</pre>;
}

function StatusPill(props: { tone?: 'ok' | 'warn' | 'error' | 'neutral'; children: ReactNode }): ReactElement {
  return <span className={`status-pill ${props.tone ?? 'neutral'}`}>{props.children}</span>;
}

function formatCell(value: unknown): ReactNode {
  if (value === null || value === undefined || value === '') return <span className="muted">none</span>;
  if (typeof value === 'boolean') return <StatusPill tone={value ? 'ok' : 'warn'}>{value ? 'yes' : 'no'}</StatusPill>;
  if (typeof value === 'number') return value.toLocaleString();
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.length ? <span>{value.map((entry) => primitiveLabel(entry)).join(', ')}</span> : <span className="muted">empty</span>;
  return <code>{JSON.stringify(value)}</code>;
}

function tableColumns(rows: unknown[]): string[] {
  const preferred = ['id', 'pluginId', 'name', 'title', 'displayName', 'scopeId', 'chatId', 'wid', 'status', 'state', 'enabled', 'version', 'createdAt', 'updatedAt'];
  const keys = new Set<string>();
  for (const row of rows.slice(0, 20)) {
    Object.keys(asRecord(row)).forEach((key) => keys.add(key));
  }
  return [...preferred.filter((key) => keys.has(key)), ...[...keys].filter((key) => !preferred.includes(key))].slice(0, 10);
}

function rowKey(row: unknown, index: number): string {
  const record = asRecord(row);
  return String(record.id ?? record.pluginId ?? record.scopeId ?? record.chatId ?? record.wid ?? index);
}

function asRecord(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringList(value: unknown): string[] {
  return asArray(value).map(String).filter(Boolean);
}

function stringFrom(row: unknown, keys: string[]): string {
  const record = asRecord(row);
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function numberFrom(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
}

function primitiveLabel(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function formatDateTime(value: unknown): string {
  if (!value) return '';
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function chatArchivePolicyDraft(policy: unknown) {
  const record = asRecord(policy);
  return {
    archiveAllManagedGroups: record.archiveAllManagedGroups !== false,
    communityMemberAccess: record.communityMemberAccess !== false,
    retentionDays: String(record.retentionDays ?? 90),
    scopeIds: asArray(record.scopeIds).map(String).join('\n')
  };
}

function chatArchivePolicyRequest(draft: ReturnType<typeof chatArchivePolicyDraft>, currentPolicy: unknown): JsonObject {
  const current = asRecord(currentPolicy);
  return {
    ...current,
    archiveAllManagedGroups: draft.archiveAllManagedGroups,
    communityMemberAccess: draft.communityMemberAccess,
    retentionDays: Number(draft.retentionDays),
    scopeIds: draft.scopeIds.split(/[\s,]+/).map((scopeId) => scopeId.trim()).filter(Boolean)
  };
}

function chatArchiveExportUrl(input: {
  chatId: string;
  format: ChatArchiveExportFormat | string;
  since?: string;
  until?: string;
}): string {
  const params = new URLSearchParams();
  params.set('chatId', input.chatId);
  params.set('format', input.format || 'html');
  if (input.since) params.set('since', input.since);
  if (input.until) params.set('until', input.until);
  return `/api/v1/chat/archive-export?${params.toString()}`;
}

function chatArchiveTitle(chat: JsonObject): string {
  return String(chat.chatDisplayName || chat.groupDisplayName || chat.displayName || chat.chatId || 'Archived chat');
}

function chatArchiveAuthorLabel(message: JsonObject): string {
  const identity = asRecord(message.authorIdentity);
  const displayName = String(identity.displayName || '').trim();
  const wid = String(message.authorWid || identity.wid || asArray(identity.wids)[0] || '').trim();
  const lid = String(identity.lid || asArray(identity.lids)[0] || '').trim();
  return [displayName, wid, lid].filter(Boolean).join(' / ') || 'unknown author';
}

async function viewChatArchiveExport(url: string, onAuthLost: () => void): Promise<void> {
  const previewWindow = openChatArchivePreviewWindow();
  try {
    const { blobUrl } = await fetchChatArchiveExportBlob(url, onAuthLost);
    const opened = openChatArchiveBlob(previewWindow, blobUrl);
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 5 * 60 * 1000);
    if (!opened) {
      throw new Error('Archive generated. Browser blocked opening the file.');
    }
  } catch (error) {
    if (previewWindow && !previewWindow.closed) previewWindow.close();
    throw error;
  }
}

async function downloadChatArchiveExport(url: string, onAuthLost: () => void): Promise<void> {
  const { blobUrl, filename } = await fetchChatArchiveExportBlob(url, onAuthLost);
  triggerBrowserDownload(blobUrl, filename);
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60 * 1000);
}

async function fetchChatArchiveExportBlob(url: string, onAuthLost: () => void): Promise<{ blobUrl: string; filename: string }> {
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin'
  });
  if (!response.ok) {
    if (response.status === 401) {
      onAuthLost();
    }
    throw new Error(await responseErrorMessage(response));
  }
  const blob = await response.blob();
  return {
    blobUrl: URL.createObjectURL(blob),
    filename: chatArchiveFilenameFromDisposition(response.headers.get('content-disposition'))
  };
}

function openChatArchivePreviewWindow(): Window | null {
  const previewWindow = window.open('about:blank', '_blank');
  if (!previewWindow) return null;
  try {
    previewWindow.opener = null;
    previewWindow.document.title = 'Opening chat archive';
    previewWindow.document.body.innerHTML = '<p style="font: 14px sans-serif; margin: 24px;">Preparing chat archive...</p>';
  } catch {
    // Best effort for browsers that restrict a newly opened window immediately.
  }
  return previewWindow;
}

function openChatArchiveBlob(previewWindow: Window | null, blobUrl: string): boolean {
  if (previewWindow && !previewWindow.closed) {
    previewWindow.location.href = blobUrl;
    return true;
  }
  const opened = window.open(blobUrl, '_blank');
  if (!opened) return false;
  try {
    opened.opener = null;
  } catch {
    // Best effort; this blob URL is generated from the current operator session.
  }
  return true;
}

function chatArchiveFilenameFromDisposition(disposition: string | null): string {
  if (!disposition) return 'chat-archive';
  const encoded = disposition.match(/filename\*\s*=\s*([^;]+)/i);
  if (encoded?.[1]) {
    const value = encoded[1].trim().replace(/^"(.*)"$/, '$1');
    const filename = value.match(/^[^']*'[^']*'(.*)$/)?.[1] || value;
    try {
      return decodeURIComponent(filename);
    } catch {
      return filename;
    }
  }
  const plain = disposition.match(/filename\s*=\s*(?:"([^"]*)"|([^;]*))/i);
  return (plain?.[1] || plain?.[2] || 'chat-archive').trim() || 'chat-archive';
}

function triggerBrowserDownload(blobUrl: string, filename: string): void {
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

async function responseErrorMessage(response: Response): Promise<string> {
  const text = await response.text();
  if (!text) {
    return response.statusText || `HTTP ${response.status}`;
  }
  try {
    const payload = JSON.parse(text) as { error?: unknown };
    return payload.error ? String(payload.error) : text;
  } catch {
    return text;
  }
}

async function runOperatorAction<T = unknown>(actionId: string, bodyJson: JsonObject = {}): Promise<T> {
  const payload = await api<JsonObject>(`/api/v1/operator-console/actions/${encodeURIComponent(actionId)}`, {
    method: 'POST',
    bodyJson
  });
  return (Object.hasOwn(payload, 'result') ? payload.result : payload) as T;
}

async function changeKnownAccountSelect(input: {
  actionId: string;
  label: string;
  body: JsonObject;
  onReload: () => void;
  onToast: (tone: ToastTone, message: string) => void;
}): Promise<void> {
  const wid = String(input.body.wid || '');
  if (!wid) return;
  if (!window.confirm(`Change ${input.label} for ${wid}?`)) return;
  try {
    await runOperatorAction(input.actionId, input.body);
    input.onToast('ok', 'Known account updated.');
    input.onReload();
  } catch (error) {
    input.onToast('error', errorMessage(error));
  }
}

function accountWid(account: JsonObject): string {
  return String(account.wid || account.lid || '').trim();
}

function accountMatchesFilter(account: JsonObject, filter: string): boolean {
  const normalized = filter.trim().toLowerCase();
  if (!normalized) return true;
  return [
    account.displayName,
    account.wid,
    account.lid,
    account.knownType,
    account.accessPlane
  ].filter(Boolean).join(' ').toLowerCase().includes(normalized);
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort();
}

async function runLanguageAction(
  actionId: string,
  body: JsonObject,
  message: string,
  onChanged: () => void,
  onToast: (tone: ToastTone, message: string) => void
): Promise<void> {
  try {
    await runOperatorAction(actionId, { ...body, confirm: true });
    onToast('ok', message);
    onChanged();
  } catch (error) {
    onToast('error', errorMessage(error));
  }
}

async function runGroupsScopesAction(
  actionId: string,
  body: JsonObject,
  message: string,
  onChanged: () => void,
  onToast: (tone: ToastTone, message: string) => void
): Promise<void> {
  try {
    await runOperatorAction(actionId, { ...body, confirm: true });
    onToast('ok', message);
    onChanged();
  } catch (error) {
    onToast('error', errorMessage(error));
  }
}

function scopeInventoryRow(scope: JsonObject): JsonObject {
  return {
    kind: scope.kind,
    name: scope.name,
    id: scope.id,
    parent: scope.parentName ? `${String(scope.parentName)} (${String(scope.parentScopeId || '')})` : scope.parentScopeId || '',
    groups: asArray(scope.groups).length || scope.groupCount || 0,
    plugins: `${enabledCount(asArray(scope.pluginInstances))} / ${asArray(scope.pluginInstances).length}`,
    permissions: asArray(scope.roleAssignments).length + asArray(scope.permissionOverrides).length,
    language: asArray(scope.languagePacks).length + asArray(scope.localePreferences).length,
    audit: asArray(scope.auditLogs).length,
    createdAt: scope.createdAt
  };
}

function scopePluginControlRows(scope: JsonObject, pluginStore: JsonObject): Array<{ pluginId: string; plugin: JsonObject; instance: JsonObject | null }> {
  const instances = asArray(scope.pluginInstances).map(asRecord);
  const byPluginId = new Map(instances.map((instance) => [String(instance.pluginId || ''), instance]));
  const installed = asArray(pluginStore.plugins)
    .map(asRecord)
    .filter((plugin) => plugin.installed === true || byPluginId.has(String(plugin.pluginId || '')));
  const pluginRows = installed.length
    ? installed
    : instances.map((instance) => ({ pluginId: instance.pluginId, name: instance.pluginId }));
  return pluginRows
    .map((plugin) => {
      const pluginId = String(plugin.pluginId || '');
      return { pluginId, plugin, instance: byPluginId.get(pluginId) ?? null };
    })
    .filter((row) => row.pluginId)
    .sort((left, right) => pluginDisplayName(left.plugin).localeCompare(pluginDisplayName(right.plugin)));
}

function scopePluginQuotaUsages(scope: JsonObject, pluginId: string): unknown[] {
  return asArray(scope.pluginQuotaUsages).filter((usage) => asRecord(usage).pluginId === pluginId);
}

function pluginConfigInputKind(key: string, value: unknown): PluginConfigFieldKind {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (value && typeof value === 'object') return 'json';
  return /quota|limit|max|min|count|ttl|retention|timeout|days|seconds/i.test(key) ? 'number' : 'text';
}

function formatPluginConfigDraft(value: unknown, kind: PluginConfigFieldKind): string {
  if (value === null || value === undefined) return '';
  if (kind === 'json') {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  }
  return String(value);
}

function scopeQuotaIdentity(value: unknown): string {
  const identity = asRecord(value);
  return String(
    identity.displayName ||
    identity.wid ||
    identity.lid ||
    identity.scopeId ||
    identity.groupWid ||
    primitiveLabel(value)
  );
}

function permissionRoleNames(data: JsonObject): string[] {
  return uniqueStrings(asArray(data.roles).map((role) => String(asRecord(role).name || asRecord(role).roleName || asRecord(role).id || '')).filter(Boolean));
}

function scopeCurrentLocale(scope: JsonObject, languageData: JsonObject): string {
  const preference = asArray(scope.localePreferences).map(asRecord)[0];
  return String(
    preference?.locale ||
    languageData.defaultLocale ||
    asArray(scope.languagePacks).map(asRecord)[0]?.locale ||
    ''
  );
}

function scopeLanguageChoices(scope: JsonObject, languageData: JsonObject, selectedLocale = ''): Array<{ locale: string; label: string; sourcePath?: string }> {
  const choices = new Map<string, { locale: string; label: string; sourcePath?: string }>();
  const defaultLocale = String(languageData.defaultLocale || '');
  if (defaultLocale) {
    choices.set(defaultLocale, { locale: defaultLocale, label: `${defaultLocale} - built-in` });
  }
  for (const pack of asArray(scope.languagePacks).map(asRecord)) {
    const locale = String(pack.locale || '');
    if (!locale || pack.enabled === false) continue;
    choices.set(locale, { locale, label: `${locale} - ${String(pack.displayName || pack.packId || 'installed')}` });
  }
  const installedInScope = new Set(
    asArray(scope.languagePacks)
      .map(asRecord)
      .filter((pack) => pack.enabled !== false)
      .map((pack) => String(pack.locale || ''))
  );
  for (const sourcePack of asArray(languageData.sourcePacks).map(asRecord)) {
    const locale = String(sourcePack.locale || '');
    const sourcePath = String(sourcePack.sourcePath || '');
    if (!locale || !sourcePath || sourcePack.valid === false || installedInScope.has(locale)) continue;
    const alreadyInstalled = asArray(sourcePack.installedScopes)
      .map(asRecord)
      .some((row) => row.kind === 'SCOPE' && row.subjectId === scope.id && row.enabled !== false);
    if (alreadyInstalled) continue;
    choices.set(locale, {
      locale,
      sourcePath,
      label: `${locale} - ${String(sourcePack.displayName || sourcePack.packId || sourcePack.directoryName || 'source pack')} (install)`
    });
  }
  if (selectedLocale && !choices.has(selectedLocale)) {
    choices.set(selectedLocale, { locale: selectedLocale, label: `${selectedLocale} - saved preference` });
  }
  return [...choices.values()].sort((left, right) => {
    if (left.locale === defaultLocale) return -1;
    if (right.locale === defaultLocale) return 1;
    return left.locale.localeCompare(right.locale);
  });
}

function scopeArchivePolicy(policy: JsonObject, scopeId: string): JsonObject {
  return asRecord(asRecord(policy.scopePolicies)[scopeId]);
}

function enabledCount(rows: unknown[]): number {
  return rows.filter((row) => asRecord(row).enabled === true).length;
}

function languageLocaleChoices(data: JsonObject, selectedLocale = ''): string[] {
  const defaultLocale = String(data.defaultLocale || '');
  const locales = uniqueStrings([
    defaultLocale,
    selectedLocale,
    ...asArray(data.installedLocales).map(String),
    ...asArray(data.installedPacks).map((pack) => String(asRecord(pack).locale || '')),
    ...asArray(data.preferences).map((preference) => String(asRecord(preference).locale || ''))
  ]);
  return locales.sort((left, right) => {
    if (left === defaultLocale) return -1;
    if (right === defaultLocale) return 1;
    return left.localeCompare(right);
  });
}

function languageLocaleLabel(data: JsonObject, locale: string): string {
  const pack = asArray(data.installedPacks).map(asRecord).find((candidate) => candidate.locale === locale);
  return pack ? `${locale} - ${String(pack.displayName || pack.packId || locale)}` : locale;
}

function botAccountGroups(profiles: LauncherState['profiles']): Array<{
  id: string;
  displayName: string;
  primary: LauncherState['profiles'][number];
  profiles: LauncherState['profiles'];
}> {
  const groups = new Map<string, {
    id: string;
    displayName: string;
    primary: LauncherState['profiles'][number];
    profiles: LauncherState['profiles'];
  }>();
  for (const profile of profiles) {
    const id = profile.botAccountId || profile.botProfileId;
    const existing = groups.get(id) ?? {
      id,
      displayName: accountDisplayLabel(profile),
      primary: profile,
      profiles: []
    };
    existing.profiles.push(profile);
    if (!existing.primary.botAccountDisplayName && profile.botAccountDisplayName) {
      existing.primary = profile;
      existing.displayName = accountDisplayLabel(profile);
    }
    groups.set(id, existing);
  }
  return [...groups.values()].sort((left, right) => left.displayName.localeCompare(right.displayName));
}

function accountDisplayLabel(profile: LauncherState['profiles'][number]): string {
  return profile.botAccountDisplayName || profile.botAccountId || profile.botProfileId;
}

function profileDisplayLabel(profile: LauncherState['profiles'][number]): string {
  return profile.botProfileDisplayName || profile.botProfileId || profile.envFile;
}

async function assignProfileToAccount(
  envFile: string,
  botAccountId: string,
  botAccountDisplayName: string,
  onToast: (tone: ToastTone, message: string) => void,
  onChanged: () => void
): Promise<void> {
  try {
    await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/account`, {
      method: 'PATCH',
      bodyJson: {
        botAccountId,
        ...(botAccountDisplayName.trim() ? { botAccountDisplayName: botAccountDisplayName.trim() } : {})
      }
    });
    onToast('ok', 'Bot profile moved.');
    onChanged();
  } catch (error) {
    onToast('error', errorMessage(error));
  }
}

function pluginDisplayName(plugin: JsonObject): string {
  return String(plugin.name || plugin.displayName || plugin.pluginId || 'Unknown plugin');
}

function pluginScopeControls(rows: unknown[], pluginId: string): ControlValueResponse[] {
  return rows
    .map((row) => row as ControlValueResponse)
    .filter((row) => {
      const storage = row.descriptor?.storage;
      return storage?.kind === 'plugin-scope-config' && storage.pluginId === pluginId;
    });
}

function controlById(rows: ControlValueResponse[], id: string): ControlValueResponse | undefined {
  return rows.find((control) => control.descriptor.id === id);
}

function nlAssistantProvider(value: unknown): NlAssistantProvider {
  return NL_ASSISTANT_PROVIDERS.includes(value as NlAssistantProvider)
    ? value as NlAssistantProvider
    : 'deterministic';
}

function nlAssistantCredentialControlId(provider: Exclude<NlAssistantProvider, 'deterministic'>): string {
  return `botSetting.modelCredentials.${provider}.apiKey`;
}

function providerLabel(provider: NlAssistantProvider): string {
  switch (provider) {
    case 'openai':
      return 'OpenAI';
    case 'anthropic':
      return 'Anthropic';
    case 'google':
      return 'Google Gemini';
    case 'openrouter':
      return 'OpenRouter';
    case 'ollama':
      return 'Ollama';
    default:
      return 'Deterministic';
  }
}

function scopeLabel(scope: JsonObject): string {
  const name = String(scope.name || scope.displayName || '').trim();
  const id = String(scope.id || scope.scopeId || '').trim();
  const kind = String(scope.kind || '').trim();
  return [name || id || 'Unknown scope', kind, id && name ? id : ''].filter(Boolean).join(' ');
}

function eventProfilesDraft(value: unknown): EventsProfileDraft[] {
  const profiles = asArray(value).map((profile) => normalizeEventsProfileDraft(profile));
  return profiles.length ? profiles : [defaultEventsProfile()];
}

function normalizeEventsProfileDraft(value: unknown): EventsProfileDraft {
  const record = asRecord(value);
  const poll = asRecord(record.poll);
  const group = asRecord(record.group);
  const calendar = asRecord(record.calendar);
  const questions = normalizeEventsQuestions(record.questions);
  const responseClasses = normalizeEventsResponseClasses(poll.responseClasses);
  const fallbackResponseClassId = responseClasses[0]?.id ?? 'event_group_member';
  const options = normalizeEventsOptions(poll.options, fallbackResponseClassId);
  const startsAtCandidate = eventVariableKey(record.startsAtQuestionKey || 'startsAt');
  const startsAtQuestionKey = questions.some((question) => question.key === startsAtCandidate && question.type === 'datetime')
    ? startsAtCandidate
    : questions.find((question) => question.type === 'datetime')?.key ?? questions[0]?.key ?? 'startsAt';
  const locationCandidate = eventVariableKey(calendar.locationQuestionKey || '');
  const locationQuestionKey = locationCandidate && questions.some((question) => question.key === locationCandidate) ? locationCandidate : '';
  return {
    id: eventProfileId(record.id || 'new-event'),
    label: String(record.label || 'New Event'),
    permission: String(record.permission || ''),
    startsAtQuestionKey,
    questions,
    poll: {
      titleTemplate: String(poll.titleTemplate || '{profileLabel}: {weekday}, {dd}-{mm}-{yy}'),
      responseClasses,
      options,
      allowMultipleAnswers: Boolean(poll.allowMultipleAnswers),
      closeOffsetHoursBeforeStart: finiteNumber(poll.closeOffsetHoursBeforeStart, 8)
    },
    group: {
      titleTemplate: String(group.titleTemplate || '{profileLabel}: {weekday}, {dd}-{mm}-{yy}'),
      cleanupOffsetHoursAfterStart: finiteNumber(group.cleanupOffsetHoursAfterStart, 48)
    },
    calendar: {
      durationMinutes: finiteNumber(calendar.durationMinutes, 240),
      locationQuestionKey,
      descriptionTemplate: String(calendar.descriptionTemplate || '')
    }
  };
}

function normalizeEventsQuestions(value: unknown): EventsQuestionDraft[] {
  const rows = asArray(value);
  const source = rows.length ? rows : [
    { key: 'place', prompt: 'Where', type: 'text', required: true },
    { key: 'startsAt', prompt: 'When', type: 'datetime', required: true }
  ];
  const used = new Set<string>();
  return source.map((row, index) => {
    const record = asRecord(row);
    const key = uniqueEventVariableKey(eventVariableKey(record.key || record.prompt || `question${index + 1}`), used);
    return {
      key,
      prompt: String(record.prompt || key),
      type: record.type === 'datetime' ? 'datetime' : 'text',
      required: record.required !== false
    };
  });
}

function normalizeEventsResponseClasses(value: unknown): EventsResponseClassDraft[] {
  const rows = asArray(value);
  if (!rows.length) {
    return [defaultEventsResponseClass()];
  }
  const used = new Set<string>();
  return rows.map((row, index) => {
    const record = asRecord(row);
    const id = uniqueEventVariableKey(eventVariableKey(record.id || `class${index + 1}`), used);
    return {
      id,
      label: String(record.label || id),
      includeInEventGroup: record.includeInEventGroup !== false,
      includeInAttendanceCount: record.includeInAttendanceCount !== false
    };
  });
}

function normalizeEventsOptions(value: unknown, fallbackResponseClassId: string): EventsOptionDraft[] {
  const rows = asArray(value);
  const source = rows.length ? rows : [defaultEventsOption(fallbackResponseClassId)];
  const used = new Set<string>();
  return source.map((row, index) => {
    const record = asRecord(row);
    const id = uniqueEventVariableKey(eventVariableKey(record.id || `option${index + 1}`), used);
    return {
      id,
      label: String(record.label || id),
      responseClassId: String(record.responseClassId || (record.countsAsAttendee === false ? '' : fallbackResponseClassId) || fallbackResponseClassId)
    };
  });
}

function eventsProfilePayload(profile: EventsProfileDraft): JsonObject {
  const normalized = normalizeEventsProfileDraft(profile);
  return {
    id: eventProfileId(normalized.id),
    label: normalized.label.trim() || 'New Event',
    ...(normalized.permission.trim() ? { permission: normalized.permission.trim() } : {}),
    startsAtQuestionKey: normalized.startsAtQuestionKey,
    questions: normalized.questions.map((question) => ({
      key: eventVariableKey(question.key),
      prompt: question.prompt.trim() || question.key,
      type: question.type,
      required: question.required
    })),
    poll: {
      titleTemplate: normalized.poll.titleTemplate.trim() || '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      responseClasses: normalized.poll.responseClasses.map((responseClass) => ({
        id: eventVariableKey(responseClass.id),
        label: responseClass.label.trim() || responseClass.id,
        includeInEventGroup: responseClass.includeInEventGroup,
        includeInAttendanceCount: responseClass.includeInAttendanceCount
      })),
      options: normalized.poll.options.map((option) => ({
        id: eventVariableKey(option.id),
        label: option.label.trim() || option.id,
        responseClassId: option.responseClassId || normalized.poll.responseClasses[0]?.id || 'event_group_member'
      })),
      allowMultipleAnswers: normalized.poll.allowMultipleAnswers,
      closeOffsetHoursBeforeStart: finiteNumber(normalized.poll.closeOffsetHoursBeforeStart, 8)
    },
    group: {
      titleTemplate: normalized.group.titleTemplate.trim() || '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      cleanupOffsetHoursAfterStart: finiteNumber(normalized.group.cleanupOffsetHoursAfterStart, 48)
    },
    calendar: {
      durationMinutes: finiteNumber(normalized.calendar.durationMinutes, 240),
      ...(normalized.calendar.locationQuestionKey ? { locationQuestionKey: normalized.calendar.locationQuestionKey } : {}),
      ...(normalized.calendar.descriptionTemplate.trim() ? { descriptionTemplate: normalized.calendar.descriptionTemplate.trim() } : {})
    }
  };
}

function defaultEventsProfile(): EventsProfileDraft {
  return {
    id: 'new-event',
    label: 'New Event',
    permission: 'events.create.new-event',
    startsAtQuestionKey: 'startsAt',
    questions: [
      { key: 'place', prompt: 'Where', type: 'text', required: true },
      { key: 'startsAt', prompt: 'When', type: 'datetime', required: true }
    ],
    poll: {
      titleTemplate: '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      responseClasses: [defaultEventsResponseClass()],
      options: [defaultEventsOption('event_group_member')],
      allowMultipleAnswers: false,
      closeOffsetHoursBeforeStart: 8
    },
    group: {
      titleTemplate: '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      cleanupOffsetHoursAfterStart: 48
    },
    calendar: {
      durationMinutes: 240,
      locationQuestionKey: 'place',
      descriptionTemplate: ''
    }
  };
}

function defaultEventsQuestion(profile: EventsProfileDraft): EventsQuestionDraft {
  const used = new Set(profile.questions.map((question) => question.key));
  return { key: uniqueEventVariableKey(`question${used.size + 1}`, used), prompt: 'Question', type: 'text', required: true };
}

function defaultEventsResponseClass(): EventsResponseClassDraft {
  return {
    id: 'event_group_member',
    label: 'Event group member',
    includeInEventGroup: true,
    includeInAttendanceCount: true
  };
}

function defaultEventsOption(responseClassId = 'event_group_member'): EventsOptionDraft {
  return { id: 'going', label: "I'm going", responseClassId };
}

function eventsTemplateVariables(profile: EventsProfileDraft): Array<{ token: string; label: string }> {
  return [
    ...profile.questions.map((question) => ({ token: question.key, label: question.prompt || question.key })),
    { token: 'profileId', label: 'Profile ID' },
    { token: 'profileLabel', label: 'Profile label' },
    { token: 'creatorDisplayName', label: 'Creator display name' },
    { token: 'weekday', label: 'Weekday' },
    { token: 'dd', label: 'Day' },
    { token: 'mm', label: 'Month' },
    { token: 'yy', label: '2-digit year' },
    { token: 'yyyy', label: '4-digit year' },
    { token: 'hour', label: 'Hour' },
    { token: 'minute', label: 'Minute' }
  ];
}

function eventsTemplateVariableMap(variables: Array<{ token: string; label: string }>): Map<string, { token: string; label: string }> {
  return new Map(variables.map((variable) => [variable.token, variable]));
}

function parseEventsTemplateSegments(template: unknown): EventsTemplateSegment[] {
  const value = String(template || '');
  const segments: EventsTemplateSegment[] = [];
  const pattern = /\{([A-Za-z][A-Za-z0-9_-]*)\}/g;
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > cursor) {
      segments.push({ type: 'text', text: value.slice(cursor, match.index) });
    }
    segments.push({ type: 'token', token: match[1] ?? '' });
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) {
    segments.push({ type: 'text', text: value.slice(cursor) });
  }
  return segments.filter((segment) => segment.type === 'token' || segment.text.length > 0);
}

function serializeEventsTemplateSegments(segments: EventsTemplateSegment[]): string {
  return segments.map((segment) => (
    segment.type === 'token' ? `{${segment.token}}` : sanitizeEventsTemplateText(segment.text)
  )).join('').trim();
}

function sanitizeEventsTemplateText(value: unknown): string {
  return String(value || '').replace(/[{}]/g, '');
}

function insertEventTemplateSegment(segments: EventsTemplateSegment[], index: number, segment: EventsTemplateSegment): EventsTemplateSegment[] {
  const nextSegments = [...segments];
  nextSegments.splice(Math.max(0, Math.min(index, nextSegments.length)), 0, segment);
  return nextSegments;
}

function hasEventsTemplateDragData(event: DragEvent<HTMLElement>): boolean {
  const types = Array.from(event.dataTransfer.types);
  return types.includes('application/x-events-token') || types.includes('application/x-events-segment-index');
}

function eventVariableKey(value: unknown): string {
  const normalized = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^[^A-Za-z]+/, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!normalized) return 'question';
  return /^[A-Za-z]/.test(normalized) ? normalized : `q${normalized}`;
}

function eventProfileId(value: unknown): string {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return normalized || 'new-event';
}

function uniqueEventVariableKey(base: string, used: Set<string>): string {
  let candidate = base || 'question';
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function finiteNumber(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function titleCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_.]/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatControlDraft(control: ControlValueResponse): string | boolean {
  if (control.redacted) return '';
  const value = control.effectiveValue ?? control.defaultValue ?? '';
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((entry) => primitiveLabel(entry)).join('\n');
  if (value && typeof value === 'object') return JSON.stringify(value, null, 2);
  return String(value);
}

function parseControlValue(value: string | boolean, schemaType: string): unknown {
  if (typeof value === 'boolean') return value;
  if (schemaType === 'number') return value.trim() ? Number(value) : null;
  if (schemaType === 'boolean') return value === 'true';
  if (schemaType === 'array') return value.split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);
  if (schemaType === 'object') return value.trim() ? JSON.parse(value) : {};
  return value;
}

function restartTone(value: unknown): 'ok' | 'warn' {
  return value === 'NO_RESTART' || value === 'no restart' ? 'ok' : 'warn';
}

function remoteAccessForm(value: RemoteAccessState['saved']) {
  return {
    operatorConsoleHost: value.host || '',
    operatorConsolePort: Number(value.port || 3100),
    operatorConsolePublicOrigin: value.publicOrigin || '',
    operatorConsoleAdminToken: '',
    clearOperatorConsoleAdminToken: false,
    operatorConsoleAllowedOrigins: value.allowedOrigins || '',
    operatorConsoleAllowBroadBind: value.allowBroadBind,
    operatorConsoleStartOnBoot: value.startOnBoot
  };
}

async function checkSession(authStatus: AuthStatus): Promise<boolean> {
  if (!authStatus.required) {
    return true;
  }
  try {
    await api('/api/v1/operator-console/catalog', { authOptional: true });
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return false;
    }
    throw error;
  }
}

function allPages(manifest: OperatorConsoleManifest | null): OperatorConsolePageDescriptor[] {
  return (manifest?.modules ?? [])
    .flatMap((module) => module.pages.map((page) => ({ ...page })))
    .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title));
}

function pageForRoute(pages: OperatorConsolePageDescriptor[], routePageId: string): OperatorConsolePageDescriptor | null {
  return pages.find((candidate) => candidate.id === routePageId)
    ?? (pluginManagementRoutePluginId(routePageId) ? pages.find((candidate) => candidate.id === 'plugin-management') : null)
    ?? pages[0]
    ?? null;
}

function actionsForPage(manifest: OperatorConsoleManifest, page: OperatorConsolePageDescriptor): OperatorConsoleActionDescriptor[] {
  return manifest.modules.find((module) => module.pages.some((candidate) => candidate.id === page.id))?.actions ?? [];
}

function groupNavPages(pages: OperatorConsolePageDescriptor[]): Array<{ id: string; label: string; order: number; pages: OperatorConsolePageDescriptor[] }> {
  const buckets = new Map<string, { id: string; label: string; order: number; pages: OperatorConsolePageDescriptor[] }>();
  for (const page of pages) {
    const group = page.navGroup ?? { id: 'top', label: '', order: 0 };
    const bucket = buckets.get(group.id) ?? { ...group, pages: [] };
    bucket.pages.push(page);
    buckets.set(group.id, bucket);
  }
  return [...buckets.values()]
    .map((group) => ({ ...group, pages: group.pages.sort((left, right) => left.order - right.order || left.title.localeCompare(right.title)) }))
    .sort((left, right) => left.order - right.order || left.label.localeCompare(right.label));
}

function currentHashPage(): string {
  return location.hash.replace(/^#/, '') || 'overview';
}

function pluginManagementPageId(pluginId: string): string {
  return `plugin-management:${encodeURIComponent(pluginId)}`;
}

function pluginManagementRoutePluginId(pageId: string): string {
  if (!pageId.startsWith('plugin-management:')) return '';
  const encoded = pageId.replace(/^plugin-management:/, '');
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function safeNextPath(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/login')) {
    return '/';
  }
  return value;
}

function loginPathWithoutToken(): string {
  const url = new URL(location.href);
  url.searchParams.delete('token');
  return `${url.pathname}${url.search}${url.hash}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function databaseOk(value: unknown): boolean {
  return asRecord(value).ok === true;
}

function databaseLabel(value: unknown): string {
  const record = asRecord(value);
  if (record.ok === true) return 'Ready';
  return typeof record.reason === 'string' ? record.reason : 'Unavailable';
}

function summaryValue(value: unknown, numerator: string, denominator: string): string {
  const record = asRecord(value);
  return `${String(record[numerator] ?? 0)} / ${String(record[denominator] ?? 0)}`;
}
