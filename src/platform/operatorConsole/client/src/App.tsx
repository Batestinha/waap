import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  ExternalLink,
  LogOut,
  Menu,
  Play,
  RefreshCw,
  Save,
  Search,
  Shield,
  Square,
  Trash2
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactElement, ReactNode } from 'react';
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
  const page = pages.find((candidate) => candidate.id === pageId) ?? pages[0] ?? null;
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
      return <PluginStorePage mode={props.page.renderer} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
    case 'permissions':
      return <PermissionsPage page={props.page} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
    case 'auditOps':
      return <AuditOpsPage refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} onToast={props.onToast} actions={props.actions} />;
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
          <div className="content-grid">
            <Panel title="Installed Locales">
              <PillList values={asArray(data.installedLocales).map(String)} empty="No installed locales reported." />
              <DataTable rows={asArray(data.installedPacks)} />
            </Panel>
            <Panel title="Source Packs">
              <DataTable rows={asArray(data.sourcePacks)} />
            </Panel>
            <Panel title="Locale Preferences">
              <DataTable rows={asArray(data.preferences)} />
            </Panel>
          </div>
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
  const policy = usePageData<JsonObject>('/api/v1/chat/archive-policy', props.refreshKey, props.onAuthLost);
  return (
    <div className="page-stack">
      <PageFrame state={groups}>
        {(data) => (
          <Panel title="Managed Groups">
            <DataTable rows={asArray(data.groups)} />
            {data.database ? <JsonBlock value={data.database} /> : null}
          </Panel>
        )}
      </PageFrame>
      <PageFrame state={scopes}>
        {(data) => (
          <Panel title="Scopes">
            <DataTable rows={data} />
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

function PluginStorePage(props: ActionPageProps & { mode: 'pluginCatalog' | 'pluginManagement' }): ReactElement {
  const store = usePageData<JsonObject>('/api/v1/plugin-store', props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={store}>
      {(data) => (
        <>
          <div className="content-grid">
            <Panel title={props.mode === 'pluginCatalog' ? 'Available Plugins' : 'Installed Plugins'}>
              <DataTable rows={asArray(props.mode === 'pluginCatalog' ? data.plugins : data.installations)} actions={(row) => (
                <PluginQuickActions row={row} onChanged={store.reload} onToast={props.onToast} />
              )} />
            </Panel>
            <Panel title="Enabled Instances">
              <DataTable rows={asArray(data.instances)} />
            </Panel>
            <Panel title="Registries">
              <DataTable rows={asArray(data.registries)} />
            </Panel>
            <Panel title="Policy">
              <KeyValueTable value={data.policy} />
            </Panel>
          </div>
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </>
      )}
    </PageFrame>
  );
}

function PermissionsPage(props: PageProps): ReactElement {
  const state = usePageData<JsonObject>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <PageFrame state={state}>
      {(data) => (
        <>
          <div className="content-grid">
            <Panel title="Roles"><DataTable rows={asArray(data.roles)} /></Panel>
            <Panel title="Assignments"><DataTable rows={asArray(data.assignments)} /></Panel>
            <Panel title="Overrides"><DataTable rows={asArray(data.overrides)} /></Panel>
          </div>
          <ActionRunner actions={props.actions} onToast={props.onToast} />
        </>
      )}
    </PageFrame>
  );
}

function AuditOpsPage(props: ActionPageProps): ReactElement {
  const audit = usePageData<unknown[]>('/api/v1/audit', props.refreshKey, props.onAuthLost);
  const outbox = usePageData<unknown[]>('/api/v1/outbox', props.refreshKey, props.onAuthLost);
  return (
    <div className="page-stack">
      <PageFrame state={audit}>{(data) => <Panel title="Recent Audit Events"><DataTable rows={data} /></Panel>}</PageFrame>
      <PageFrame state={outbox}>{(data) => <Panel title="Outbox"><DataTable rows={data} /></Panel>}</PageFrame>
      <ActionRunner actions={props.actions} onToast={props.onToast} />
    </div>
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
              <ControlField key={control.descriptor.id} control={control} onChanged={props.onChanged} onToast={props.onToast} />
            ))}
          </div>
        </Panel>
      ))}
    </div>
  );
}

function ControlField(props: {
  control: ControlValueResponse;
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
        bodyJson: { value: parseControlValue(raw, descriptor.schema.type) }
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
  return (
    <Panel title="Tailscale Access" actions={<StatusPill tone={props.data.serving ? 'ok' : props.data.available ? 'warn' : 'error'}>{props.data.serving ? 'Serving' : props.data.available ? 'Available' : 'Unavailable'}</StatusPill>}>
      <div className="button-row">
        <button className="secondary-button" type="button" onClick={() => void run('/api/v1/platform-settings/tailscale-access/connect')}><Play size={16} aria-hidden />Connect</button>
        <button className="secondary-button" type="button" onClick={() => void run('/api/v1/platform-settings/tailscale-access/disconnect')}><Square size={16} aria-hidden />Disconnect</button>
        <label className="check inline"><input type="checkbox" checked={props.data.startOnBoot} onChange={(event) => void run('/api/v1/platform-settings/tailscale-access/start-on-boot', 'PATCH', { enabled: event.target.checked })} />Start on boot</label>
      </div>
      {props.data.loginUrl ? <p><a href={props.data.loginUrl} target="_blank" rel="noreferrer">Open Tailscale login</a></p> : null}
      {props.data.url ? <p><a href={props.data.url} target="_blank" rel="noreferrer">{props.data.url}</a></p> : null}
      <KeyValueTable value={props.data} />
      {props.data.logs ? <pre className="log-block">{props.data.logs}</pre> : null}
    </Panel>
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

  return (
    <section className="profile-card">
      <header>
        <div>
          <h2>{profile.botProfileDisplayName || profile.botProfileId}</h2>
          <p>{profile.botAccountDisplayName || profile.botAccountId} · {profile.envFile}</p>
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
        {props.connection?.runtimeStatus?.qrCode ? <pre className="qr-block">{props.connection.runtimeStatus.qrCode.matrix.join('\n')}</pre> : null}
        <div className="button-row">
          <button className="secondary-button" type="button" onClick={() => void runWaAction('whatsapp.pairing.request')}>Request pairing code</button>
          <button className="danger-button" type="button" onClick={() => void runWaAction('whatsapp.session.unpair', true)}>Unpair</button>
        </div>
      </div>
      <pre className="log-block">{profile.logs || 'No profile logs.'}</pre>
    </section>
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
