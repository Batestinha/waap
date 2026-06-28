let operatorConsoleManifest = null;
let pages = [];
let dynamicPluginPages = [];
let actions = [];
let catalogCache = null;
const WHATSAPP_CONNECTION_REFRESH_MS = 3000;
const PAGE_REFRESH_INTERVALS_MS = {
  overview: 15000,
  database: 30000,
  'container-runtime': 10000,
  'runtime-bridge': 5000,
  'audit-ops': 20000
};
const PLATFORM_SETTINGS_PAGE_IDS = [
  'operator-console-settings',
  'platform-language',
  'platform-remote-access',
  'secret-resolution',
  'app-bootstrap',
  'database-settings',
  'chat-archive'
];
const MOBILE_DEVICE_QUERY = '(max-width: 760px)';
const COARSE_POINTER_QUERY = '(pointer: coarse)';
const mobileDeviceMedia = window.matchMedia(MOBILE_DEVICE_QUERY);
const coarsePointerMedia = window.matchMedia(COARSE_POINTER_QUERY);

const state = {
  page: 'overview',
  authenticated: false,
  activeEnvFile: null,
  lastProfiles: null,
  lastScopes: [],
  lastGroups: [],
  currentScopeId: null,
  lastChatArchivePolicy: null,
  lastChatArchiveChats: [],
  lastChatArchiveManagedGroups: [],
  lastChatArchiveReplay: null,
  pluginTab: 'discover',
  pluginSettingsScopeId: null,
  groupsActionResult: '{}',
  chatArchiveFilters: {},
  languageLastResult: null,
  deviceMode: 'desktop',
  navOpen: false,
  whatsappConnectionRefreshTimer: null,
  pageRefreshTimer: null
};

const nodes = {
  sidebar: document.getElementById('sidebar'),
  nav: document.getElementById('nav'),
  content: document.getElementById('content'),
  title: document.getElementById('pageTitle'),
  subtitle: document.getElementById('pageSubtitle'),
  refresh: document.getElementById('refreshButton'),
  logout: document.getElementById('logoutButton'),
  mobileNavButton: document.getElementById('mobileNavButton'),
  mobileNavBackdrop: document.getElementById('mobileNavBackdrop'),
  remoteMode: document.getElementById('remoteMode'),
  toast: document.getElementById('toast')
};

init();

async function init() {
  setupDeviceMode();
  nodes.mobileNavButton?.addEventListener('click', () => setMobileNavOpen(!state.navOpen));
  nodes.mobileNavBackdrop?.addEventListener('click', () => setMobileNavOpen(false));
  nodes.refresh.addEventListener('click', () => loadPage());
  nodes.logout.addEventListener('click', logout);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setMobileNavOpen(false);
  });
  window.addEventListener('hashchange', () => {
    state.page = location.hash.replace(/^#/, '') || 'overview';
    setMobileNavOpen(false);
    loadPage();
  });
  await loadManifest();
  renderNav();
  state.page = location.hash.replace(/^#/, '') || 'overview';
  await loadAuthStatus();
  await refreshPluginNavPages();
  await loadPage();
}

function setupDeviceMode() {
  applyDeviceMode();
  addMediaChangeListener(mobileDeviceMedia, applyDeviceMode);
  addMediaChangeListener(coarsePointerMedia, applyDeviceMode);
}

function addMediaChangeListener(mediaQuery, listener) {
  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', listener);
  } else if (typeof mediaQuery.addListener === 'function') {
    mediaQuery.addListener(listener);
  }
}

function applyDeviceMode() {
  const mode = detectDeviceMode();
  state.deviceMode = mode;
  document.documentElement.dataset.device = mode;
  document.body.classList.toggle('is-mobile', mode === 'mobile');
  if (mode !== 'mobile') {
    setMobileNavOpen(false);
  } else {
    syncMobileNavControls();
  }
}

function detectDeviceMode() {
  const userAgentMobile = navigator.userAgentData?.mobile === true ||
    /Android|iPhone|iPad|iPod|IEMobile|Mobile|Opera Mini/i.test(navigator.userAgent);
  return mobileDeviceMedia.matches || (coarsePointerMedia.matches && userAgentMobile) ? 'mobile' : 'desktop';
}

function setMobileNavOpen(open) {
  state.navOpen = Boolean(open && state.deviceMode === 'mobile');
  document.body.classList.toggle('nav-open', state.navOpen);
  syncMobileNavControls();
}

function syncMobileNavControls() {
  if (nodes.mobileNavButton) {
    nodes.mobileNavButton.setAttribute('aria-expanded', state.navOpen ? 'true' : 'false');
    nodes.mobileNavButton.setAttribute('aria-label', state.navOpen ? 'Close navigation' : 'Open navigation');
  }
  if (nodes.mobileNavBackdrop) {
    nodes.mobileNavBackdrop.hidden = !state.navOpen;
  }
}

async function loadManifest() {
  operatorConsoleManifest = await api('/api/v1/operator-console/manifest', { authOptional: true });
  pages = operatorConsoleManifest.modules
    .flatMap((module) => module.pages.map((page) => ({ ...page, moduleId: module.id })))
    .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title));
  actions = operatorConsoleManifest.modules
    .flatMap((module) => (module.actions || []).map((action) => ({ ...action, moduleId: module.id })))
    .sort((left, right) => left.domain.localeCompare(right.domain) || left.title.localeCompare(right.title));
  nodes.remoteMode.textContent = operatorConsoleManifest.remote.mode === 'private' ? 'Private remote' : 'Local only';
}

function renderNav() {
  nodes.nav.innerHTML = '';
  const navPages = allPages().sort(pageSort);
  const ungrouped = navPages.filter((page) => !page.navGroup);
  for (const page of ungrouped) {
    nodes.nav.append(navButton(page));
  }
  const groups = unique(navPages
    .filter((page) => page.navGroup)
    .map((page) => page.navGroup.id))
    .map((id) => navPages.find((page) => page.navGroup?.id === id)?.navGroup)
    .filter(Boolean)
    .sort((left, right) => left.order - right.order || left.label.localeCompare(right.label));
  for (const group of groups) {
    const section = document.createElement('section');
    section.className = 'nav-group';
    const label = document.createElement('div');
    label.className = 'nav-group-label';
    label.textContent = group.label;
    section.append(label);
    for (const page of navPages.filter((candidate) => candidate.navGroup?.id === group.id)) {
      section.append(navButton(page));
    }
    nodes.nav.append(section);
  }
  syncNav();
}

function navButton(page) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `nav-button${page.navParentId ? ' nav-child' : ''}`;
  button.textContent = page.navLabel;
  button.dataset.page = page.id;
  if (page.navParentId) button.dataset.parentPage = page.navParentId;
  button.addEventListener('click', () => {
    if (state.page === page.id) setMobileNavOpen(false);
    location.hash = page.id;
  });
  return button;
}

function allPages() {
  return [...pages, ...dynamicPluginPages];
}

function pageSort(left, right) {
  return (left.navGroup?.order ?? 0) - (right.navGroup?.order ?? 0) ||
    left.order - right.order ||
    left.title.localeCompare(right.title);
}

async function loadAuthStatus() {
  try {
    const status = await api('/api/v1/auth/status', { authOptional: true });
    nodes.logout.hidden = !status.required;
  } catch {
    nodes.logout.hidden = true;
  }
}

async function logout() {
  await api('/api/v1/auth/session', { method: 'DELETE', authOptional: true }).catch(() => {});
  state.authenticated = false;
  location.replace('/login.html');
}

async function loadPage() {
  clearWhatsAppConnectionRefresh();
  clearPageAutoRefresh();
  syncNav();
  if (pages.length === 0) {
    await loadManifest();
    renderNav();
  }
  const descriptor = pageDescriptorFor(state.page) || pages[0];
  const page = descriptor?.id || 'overview';
  nodes.title.textContent = descriptor?.title || 'Overview';
  nodes.subtitle.textContent = descriptor?.description || '';
  nodes.content.innerHTML = '<div class="panel muted">Loading...</div>';

  let rendered = false;
  try {
    if (page === 'overview') await renderOverview();
    else if (isPlatformSettingsPage(page)) await renderPlatformSettings(page);
    else if (page === 'wa-accounts-bot-profiles') await renderWaAccountsBotProfiles();
    else if (page === 'groups-scopes') await renderGroupsScopes();
    else if (page === 'access-permissions') await renderPermissions();
    else if (page === 'plugin-catalog') await renderPluginCatalog();
    else if (page === 'plugin-management' || page.startsWith('plugin-management:')) await renderPluginManagement();
    else await renderGenericPage(descriptor);
    rendered = true;
  } catch (error) {
    if (error.status === 401) {
      redirectToLogin();
      return;
    }
    nodes.content.innerHTML = panel('Error', `<p class="muted">${escapeHtml(error.message)}</p>`);
  }
  if (rendered) {
    schedulePageAutoRefresh(page);
  }
}

async function renderGenericPage(descriptor) {
  if (!descriptor?.apiPath) {
    nodes.content.innerHTML = panel('Unavailable', '<p class="muted">This operator-console page does not expose an API path.</p>');
    return;
  }
  const data = await api(descriptor.apiPath);
  const rows = Array.isArray(data) ? data : [data];
  const columns = unique(rows.flatMap((row) => row && typeof row === 'object' ? Object.keys(row) : ['value']));
  nodes.content.innerHTML = panel(descriptor.title, simpleTable(rows, columns));
}

function pageDescriptorFor(pageId) {
  const direct = allPages().find((candidate) => candidate.id === pageId);
  if (direct) return direct;
  if (pageId.startsWith('plugin-management:')) {
    const base = pages.find((candidate) => candidate.id === 'plugin-management');
    const pluginId = decodePluginManagementPageId(pageId);
    return {
      ...(base || {}),
      id: pageId,
      title: 'Downloaded Plugins',
      navLabel: pluginId,
      description: base?.description || 'Manage a downloaded plugin.',
      renderer: 'pluginManagement'
    };
  }
  return null;
}

async function refreshPluginNavPages(data) {
  try {
    const pluginData = data || await api('/api/v1/plugin-store');
    dynamicPluginPages = pluginSettingsNavPages(pluginData);
    renderNav();
  } catch {
    dynamicPluginPages = [];
  }
}

function pluginSettingsNavPages(data) {
  const base = pages.find((page) => page.id === 'plugin-management');
  if (!base) return [];
  return (data.plugins || [])
    .filter((plugin) => plugin.installed)
    .slice()
    .sort((left, right) => pluginDisplayName(left).localeCompare(pluginDisplayName(right)))
    .map((plugin, index) => ({
      ...base,
      id: pluginManagementPageId(plugin.pluginId),
      title: pluginDisplayName(plugin),
      navLabel: pluginDisplayName(plugin),
      description: `Manage ${pluginDisplayName(plugin)}.`,
      order: base.order + ((index + 1) / 1000),
      navParentId: 'plugin-management'
    }));
}

function pluginManagementPageId(pluginId) {
  return `plugin-management:${encodeURIComponent(pluginId)}`;
}

function decodePluginManagementPageId(pageId) {
  return decodeURIComponent(pageId.replace(/^plugin-management:/, ''));
}

function activePluginManagementId() {
  if (state.page.startsWith('plugin-management:')) return decodePluginManagementPageId(state.page);
  return null;
}

function pluginDisplayName(plugin) {
  return plugin?.name || plugin?.pluginId || 'Unknown plugin';
}

function syncNav() {
  const buttons = Array.from(nodes.nav.querySelectorAll('button'));
  for (const button of buttons) {
    const active = button.dataset.page === state.page;
    const parentActive = Boolean(button.dataset.page && state.page.startsWith(`${button.dataset.page}:`));
    const childActive = buttons.some((candidate) =>
      candidate.dataset.parentPage === button.dataset.page && candidate.dataset.page === state.page);
    button.classList.toggle('active', active);
    button.classList.toggle('active-parent', !active && (parentActive || childActive));
  }
}

async function renderOverview() {
  const [overview, profiles] = await Promise.all([
    api('/api/v1/overview'),
    api('/api/v1/profiles')
  ]);
  state.lastProfiles = profiles;
  nodes.remoteMode.textContent = profiles.launcher.remoteEnabled ? 'Private remote' : 'Local only';
  nodes.content.innerHTML = `
    ${overview.database && !overview.database.ok ? panel('Database Attention', databaseStatusCard(overview.database)) : ''}
    <div class="grid cols-3">
      ${metric('Bot Runtime', overview.profiles.total, `${overview.profiles.running} health/running`)}
      ${metric('Groups', overview.groups.total, `${overview.groups.byEnrollmentStatus.ENROLLED || 0} enrolled`)}
      ${metric('Plugins', overview.plugins.installed, `${overview.plugins.enabledInstances} enabled scopes`)}
      ${metric('Outbox', sumValues(overview.outbox.byStatus), `${overview.outbox.byStatus.FAILED || 0} failed`)}
      ${metric('Audit', overview.recentAuditCount, 'events in last 24h')}
      ${metric('Runtime', overview.profiles.whatsappRuntimeEnabled, 'WhatsApp-enabled configs')}
    </div>
    ${panel('Container Runtime', '<p class="muted">Docker Compose is the required runtime boundary for bot, operator-console, postgres, redis, migrate, and worker services.</p>' + profileTable(profiles.profiles))}
  `;
}

async function loadCatalog() {
  catalogCache = await api('/api/v1/operator-console/catalog');
  return catalogCache;
}

async function renderBootstrapRecovery() {
  await renderControlDomain('bootstrap', {
    intro: 'These are bootstrap and recovery controls from the Compose env file. Normal mutable bot behavior belongs in the DB-backed pages.',
    includeRawWarning: true
  });
}

function isPlatformSettingsPage(page) {
  return PLATFORM_SETTINGS_PAGE_IDS.includes(page);
}

async function renderPlatformSettings(page = state.page) {
  if (page === 'chat-archive') {
    await renderChatArchive();
    return;
  }
  const [controlData, remoteData, tailscaleData, languageData] = await Promise.all([
    api('/api/v1/operator-console/controls'),
    api('/api/v1/platform-settings/remote-access').catch(() => null),
    api('/api/v1/platform-settings/tailscale-access').catch((error) => ({ error: error.message })),
    api('/api/v1/language-packs/control-panel').catch((error) => ({ error: error.message }))
  ]);
  const rows = (controlData.controls || []).filter(isPlatformSettingsControl);
  const operatorRows = rows.filter((row) => platformSettingsSection(row) === 'Operator Console Settings');
  const secretRows = rows.filter((row) => platformSettingsSection(row) === 'Secret Resolution');
  const appRows = rows.filter((row) => platformSettingsSection(row) === 'App Bootstrap');
  const databaseRows = rows.filter((row) => platformSettingsSection(row) === 'Database Settings');
  if (page === 'platform-language') {
    nodes.content.innerHTML = panel('Language', platformLanguageBody(languageData));
    wirePlatformLanguageControls();
    return;
  }
  if (page === 'platform-remote-access') {
    nodes.content.innerHTML = platformRemoteAccessBody(remoteData, tailscaleData);
    document.getElementById('remoteAccessForm')?.addEventListener('submit', saveRemoteAccess);
    wireTailscaleAccessControls();
    return;
  }
  if (page === 'secret-resolution') {
    nodes.content.innerHTML = platformControlPageBody('Secret Resolution', secretRows);
    wireControlForms();
    return;
  }
  if (page === 'app-bootstrap') {
    nodes.content.innerHTML = platformControlPageBody('App Bootstrap', appRows);
    wireControlForms();
    return;
  }
  if (page === 'database-settings') {
    nodes.content.innerHTML = platformControlPageBody('Database Settings', databaseRows);
    wireControlForms();
    return;
  }
  nodes.content.innerHTML = `
    ${restartBanner(operatorRows.concat(remoteData?.restartRequired ? [{ restartRequirement: 'PLATFORM_RESTART', descriptor: { ui: { affectedService: 'operator-console' } } }] : []))}
    ${panel('Operator Console Settings', `
      ${controlSection(operatorRows)}
      ${remoteData?.restartRequired ? '<p class="warning">Saved remote access settings differ from the running operator-console container. Restart operator-console to apply bind, port, origin, or token changes.</p>' : ''}
    `)}
  `;
  wireControlForms();
}

async function renderChatArchive() {
  const params = chatArchiveQueryParams(state.chatArchiveFilters);
  const [data, groupsData] = await Promise.all([
    api(`/api/v1/chat/archive${params.toString() ? `?${params.toString()}` : ''}`),
    api('/api/v1/groups?filter=ENROLLED').catch((error) => ({ ok: false, error: error.message, groups: [] }))
  ]);
  const chats = data.chats || [];
  const results = data.results || [];
  const managedGroups = groupsData.ok === false ? [] : (groupsData.groups || []);
  state.lastChatArchivePolicy = data.policy || null;
  state.lastChatArchiveChats = chats;
  state.lastChatArchiveManagedGroups = managedGroups;

  const totalMessages = chats.reduce((sum, chat) => sum + Number(chat.archivedMessageCount || 0), 0);
  const retiredChats = chats.filter((chat) => chat.retired).length;
  const groupsError = groupsData.error || (groupsData.ok === false && groupsData.filter ? `Unsupported group filter: ${groupsData.filter}` : '');
  nodes.content.innerHTML = `
    ${data.database && !data.database.ok ? panel('Database Attention', databaseStatusCard(data.database)) : ''}
    <div class="grid cols-3">
      ${metric('Archived Chats', chats.length, `${retiredChats} retired`)}
      ${metric('Archived Messages', totalMessages, 'retained rows')}
      ${metric('Search Results', results.length, state.chatArchiveFilters.query ? 'current query' : 'no active query')}
    </div>
    <div class="grid cols-2">
      ${panel('Settings', chatArchivePolicyBody(state.lastChatArchivePolicy))}
      ${panel('Export', chatArchiveExportBody(chats))}
    </div>
    ${panel('Managed Groups', chatArchiveManagedGroupsBody(managedGroups, state.lastChatArchiveReplay, groupsError))}
    ${panel('Archived Chats', chatArchiveChatList(chats))}
    ${panel('Search', chatArchiveSearchBody(chats, results, state.chatArchiveFilters))}
  `;
  wireChatArchiveControls();
}

function chatArchiveQueryParams(filters = {}) {
  const params = new URLSearchParams();
  for (const key of ['query', 'chatId', 'authorWid', 'since', 'until']) {
    const value = String(filters[key] || '').trim();
    if (value) params.set(key, value);
  }
  return params;
}

function chatArchivePolicyBody(policy) {
  if (!policy) return '<p class="muted">Chat Archive policy is unavailable.</p>';
  const automatic = policy.archiveAllManagedGroups !== false;
  const communityAccess = policy.communityMemberAccess !== false;
  const retentionDays = policy.retentionDays || 90;
  const scopeIds = Array.isArray(policy.scopeIds) ? policy.scopeIds.join('\n') : '';
  return `
    <form id="chatArchivePolicyForm" class="chat-archive-policy-form">
      <label class="check"><input type="checkbox" name="archiveAllManagedGroups" data-chat-archive-automatic ${automatic ? 'checked' : ''}>Archive all managed groups</label>
      <label class="check"><input type="checkbox" name="communityMemberAccess" ${communityAccess ? 'checked' : ''}>Community member access</label>
      <label>Retention days
        <input type="number" name="retentionDays" min="1" max="3650" value="${escapeAttr(retentionDays)}">
      </label>
      <label data-chat-archive-manual-scopes>Manual scope IDs
        <textarea name="scopeIds" rows="5" ${automatic ? 'disabled' : ''}>${escapeHtml(scopeIds)}</textarea>
      </label>
      <div class="scope-inline-meta">
        <span class="pill ${automatic ? 'ok' : ''}" data-chat-archive-mode>${automatic ? 'Automatic capture' : 'Manual scopes'}</span>
        <span class="pill ${communityAccess ? 'ok' : ''}">${communityAccess ? 'Community access on' : 'Community access off'}</span>
      </div>
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <div class="actions">
        <button type="submit" class="primary">Save Settings</button>
        <span class="control-save-status muted" aria-live="polite"></span>
      </div>
    </form>
  `;
}

function chatArchiveExportBody(chats) {
  if (!chats.length) return '<p class="muted">No archived chats are available for export.</p>';
  return `
    <form id="chatArchiveExportForm" class="chat-archive-export-form">
      <label>Chat
        <select name="chatId" required>
          ${chats.map((chat) => `<option value="${escapeAttr(chat.chatId)}">${escapeHtml(chatArchiveTitle(chat))}</option>`).join('')}
        </select>
      </label>
      <label>Format
        <select name="format">
          <option value="html">HTML</option>
          <option value="txt">Text</option>
          <option value="json">JSON</option>
        </select>
      </label>
      <label>Since
        <input type="date" name="since">
      </label>
      <label>Until
        <input type="date" name="until">
      </label>
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <div class="actions span-all">
        <button type="submit" class="primary">Download</button>
        <span class="control-save-status muted" aria-live="polite"></span>
      </div>
    </form>
  `;
}

function chatArchiveManagedGroupsBody(groups, replay, error) {
  if (error) return `<p class="danger-text">${escapeHtml(error)}</p>`;
  if (!groups.length) return '<p class="muted">No enrolled managed groups are available.</p>';
  return `
    <form id="chatArchiveReplayForm" class="chat-archive-replay-form">
      <div class="archive-replay-toolbar">
        <label class="check"><input type="checkbox" data-chat-archive-select-all>Select all managed groups</label>
        <label>Messages per group
          <input type="number" name="limit" min="1" max="1000" value="500">
        </label>
      </div>
      <div class="archive-managed-group-list">
        ${groups.map(chatArchiveManagedGroupRow).join('')}
      </div>
      <div class="control-validation danger-text" aria-live="polite"></div>
      <div class="actions">
        <button type="submit" class="primary">Archive chats</button>
        <span class="control-save-status muted" aria-live="polite"></span>
      </div>
    </form>
    ${chatArchiveReplaySummary(replay)}
  `;
}

function chatArchiveManagedGroupRow(group) {
  const scopes = Array.isArray(group.scopes) && group.scopes.length
    ? group.scopes.map((scope) => scope.name || scope.id).join(', ')
    : 'No scopes';
  const capability = group.latestCapability
    ? `${group.latestCapability.botIsMember ? 'Bot member' : 'Bot not member'}${group.latestCapability.botIsAdmin ? ', admin' : ''}`
    : 'Capability unknown';
  return `
    <label class="archive-managed-group-row">
      <input type="checkbox" name="chatIds" value="${escapeAttr(group.chatId)}" data-chat-archive-managed-group>
      <span>
        <strong>${escapeHtml(group.displayName || group.chatId)}</strong>
        <span class="muted archive-chat-meta">
          <span>${escapeHtml(group.chatId)}</span>
          <span>${escapeHtml(scopes)}</span>
          <span>${escapeHtml(capability)}</span>
        </span>
      </span>
    </label>
  `;
}

function chatArchiveReplaySummary(replay) {
  if (!replay) return '';
  const summary = replay.summary || {};
  const results = Array.isArray(replay.results) ? replay.results : [];
  return `
    <div class="archive-replay-summary" aria-live="polite">
      <strong>Last archive run</strong>
      <div class="archive-replay-totals">
        <span class="pill">${escapeHtml(summary.chatCount || results.length || 0)} groups</span>
        <span class="pill ok">${escapeHtml(summary.archived || 0)} archived</span>
        <span class="pill">${escapeHtml(summary.fetched || 0)} fetched</span>
        <span class="pill">${escapeHtml(summary.skipped || 0)} skipped</span>
      </div>
      ${results.length ? `
        <div class="archive-replay-result-list">
          ${results.map((result) => `
            <div class="archive-replay-result-row">
              <strong>${escapeHtml(chatArchiveManagedGroupTitle(result.chatId))}</strong>
              <span class="muted">${escapeHtml(result.archived || 0)} archived / ${escapeHtml(result.considered || 0)} considered</span>
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `;
}

function chatArchiveManagedGroupTitle(chatId) {
  const group = state.lastChatArchiveManagedGroups.find((candidate) => candidate.chatId === chatId);
  return group?.displayName || chatId;
}

function chatArchiveChatList(chats) {
  if (!chats.length) return '<p class="muted">No archived chats yet.</p>';
  const groups = new Map();
  for (const chat of chats) {
    const key = chat.communityDisplayName || chat.communityChatId || 'No community';
    groups.set(key, [...(groups.get(key) || []), chat]);
  }
  return `
    <div class="archive-community-list">
      ${[...groups.entries()].map(([community, communityChats]) => `
        <section class="archive-community">
          <h3>${escapeHtml(community)}</h3>
          <div class="archive-chat-list">
            ${communityChats.map(archiveChatRow).join('')}
          </div>
        </section>
      `).join('')}
    </div>
  `;
}

function archiveChatRow(chat) {
  const title = chatArchiveTitle(chat);
  return `
    <article class="archive-chat-row">
      <div>
        <strong>${escapeHtml(title)}</strong>
        <div class="muted archive-chat-meta">
          <span>${escapeHtml(chat.chatId)}</span>
          <span>${escapeHtml(chat.archivedMessageCount)} messages</span>
          <span>${escapeHtml(formatDateTime(chat.lastMessageAt))}</span>
          ${chat.retired ? '<span>retired</span>' : ''}
        </div>
      </div>
      <div class="archive-chat-actions">
        <button type="button" data-chat-archive-chat-select="${escapeAttr(chat.chatId)}">Search</button>
        <a class="button-link" href="${escapeAttr(chatArchiveExportUrl({ chatId: chat.chatId, format: 'html' }))}" data-chat-archive-download-open>HTML</a>
        <a class="button-link" href="${escapeAttr(chatArchiveExportUrl({ chatId: chat.chatId, format: 'txt' }))}" data-chat-archive-download-open>TXT</a>
      </div>
    </article>
  `;
}

function chatArchiveSearchBody(chats, results, filters = {}) {
  return `
    <form id="chatArchiveSearchForm" class="chat-archive-search-form">
      <label>Query
        <input type="search" name="query" value="${escapeAttr(filters.query || '')}" placeholder="Search text">
      </label>
      <label>Chat
        <select name="chatId">
          <option value="">All readable chats</option>
          ${chats.map((chat) => `<option value="${escapeAttr(chat.chatId)}" ${filters.chatId === chat.chatId ? 'selected' : ''}>${escapeHtml(chatArchiveTitle(chat))}</option>`).join('')}
        </select>
      </label>
      <label>Author WID
        <input type="text" name="authorWid" value="${escapeAttr(filters.authorWid || '')}" placeholder="user@c.us">
      </label>
      <label>Since
        <input type="date" name="since" value="${escapeAttr(filters.since || '')}">
      </label>
      <label>Until
        <input type="date" name="until" value="${escapeAttr(filters.until || '')}">
      </label>
      <div class="actions span-all">
        <button type="submit" class="primary">Search</button>
        <button type="button" id="chatArchiveClearSearch">Clear</button>
      </div>
    </form>
    ${chatArchiveResultsList(results, Boolean(filters.query))}
  `;
}

function chatArchiveResultsList(results, searched) {
  if (!searched) return '<p class="muted">No search query active.</p>';
  if (!results.length) return '<p class="muted">No archived messages matched that search.</p>';
  return `
    <div class="archive-result-list">
      ${results.map((result) => `
        <article class="archive-result-row">
          <div class="archive-result-head">
            <strong>${escapeHtml(result.chatDisplayName || result.chatId)}</strong>
            <span class="muted">${escapeHtml(formatDateTime(result.timestamp))}</span>
            <span class="muted">${escapeHtml(result.authorWid || (result.fromMe ? 'bot' : 'unknown'))}</span>
          </div>
          <p>${escapeHtml(result.bodyText)}</p>
        </article>
      `).join('')}
    </div>
  `;
}

function wireChatArchiveControls() {
  const policyForm = document.getElementById('chatArchivePolicyForm');
  policyForm?.addEventListener('submit', saveChatArchivePolicy);
  policyForm?.querySelector('[data-chat-archive-automatic]')?.addEventListener('change', () => syncChatArchivePolicyMode(policyForm));
  syncChatArchivePolicyMode(policyForm);

  document.getElementById('chatArchiveSearchForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    state.chatArchiveFilters = readChatArchiveFilters(event.currentTarget);
    renderChatArchive();
  });
  document.getElementById('chatArchiveClearSearch')?.addEventListener('click', () => {
    state.chatArchiveFilters = {};
    renderChatArchive();
  });
  document.getElementById('chatArchiveExportForm')?.addEventListener('submit', submitChatArchiveExport);
  const replayForm = document.getElementById('chatArchiveReplayForm');
  replayForm?.addEventListener('submit', submitChatArchiveReplay);
  replayForm?.querySelector('[data-chat-archive-select-all]')?.addEventListener('change', (event) => {
    for (const input of replayForm.querySelectorAll('[data-chat-archive-managed-group]')) {
      input.checked = event.currentTarget.checked;
    }
    syncChatArchiveReplaySelection(replayForm);
  });
  for (const input of replayForm?.querySelectorAll('[data-chat-archive-managed-group]') || []) {
    input.addEventListener('change', () => syncChatArchiveReplaySelection(replayForm));
  }
  syncChatArchiveReplaySelection(replayForm);
  for (const button of nodes.content.querySelectorAll('[data-chat-archive-chat-select]')) {
    button.addEventListener('click', () => {
      state.chatArchiveFilters = { ...state.chatArchiveFilters, chatId: button.dataset.chatArchiveChatSelect || '' };
      renderChatArchive();
    });
  }
  for (const link of nodes.content.querySelectorAll('[data-chat-archive-download-open]')) {
    link.addEventListener('click', async (event) => {
      event.preventDefault();
      try {
        await downloadAndOpenChatArchive(link.href);
        toast('Chat archive downloaded and opened.');
      } catch (error) {
        toast(error.message);
      }
    });
  }
}

async function saveChatArchivePolicy(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = chatArchivePolicyRequestFromForm(form);
  setControlValidation(form, '');
  setControlStatus(form, 'Saving...');
  try {
    const result = await api('/api/v1/chat/archive-policy', { method: 'POST', body });
    state.lastChatArchivePolicy = normalizeRecord(result.policy);
    setControlStatus(form, 'Saved');
    toast('Chat Archive settings saved.');
    await renderChatArchive();
  } catch (error) {
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

function chatArchivePolicyRequestFromForm(form) {
  const data = new FormData(form);
  const currentPolicy = normalizeRecord(state.lastChatArchivePolicy);
  const scopeIds = data.has('scopeIds')
    ? String(data.get('scopeIds') || '').split(/[\s,]+/).map((scopeId) => scopeId.trim()).filter(Boolean)
    : (Array.isArray(currentPolicy.scopeIds) ? currentPolicy.scopeIds : []);
  return cleanArchivePolicyRequest({
    ...currentPolicy,
    archiveAllManagedGroups: data.get('archiveAllManagedGroups') === 'on',
    communityMemberAccess: data.get('communityMemberAccess') === 'on',
    retentionDays: Number(data.get('retentionDays')),
    scopeIds
  });
}

function syncChatArchivePolicyMode(form) {
  if (!form) return;
  const automatic = Boolean(form.querySelector('[data-chat-archive-automatic]')?.checked);
  const textarea = form.querySelector('textarea[name="scopeIds"]');
  if (textarea) textarea.disabled = automatic;
  const mode = form.querySelector('[data-chat-archive-mode]');
  if (mode) {
    mode.textContent = automatic ? 'Automatic capture' : 'Manual scopes';
    mode.classList.toggle('ok', automatic);
  }
}

function readChatArchiveFilters(form) {
  const data = new FormData(form);
  return compactObject({
    query: String(data.get('query') || '').trim(),
    chatId: String(data.get('chatId') || '').trim(),
    authorWid: String(data.get('authorWid') || '').trim(),
    since: String(data.get('since') || '').trim(),
    until: String(data.get('until') || '').trim()
  });
}

async function submitChatArchiveExport(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const chatId = String(data.get('chatId') || '').trim();
  if (!chatId) {
    toast('Choose a chat to export.');
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  setControlValidation(form, '');
  setControlStatus(form, 'Downloading...');
  try {
    await downloadAndOpenChatArchive(chatArchiveExportUrl({
      chatId,
      format: String(data.get('format') || 'html'),
      since: String(data.get('since') || '').trim(),
      until: String(data.get('until') || '').trim()
    }));
    setControlStatus(form, 'Downloaded');
    toast('Chat archive downloaded and opened.');
  } catch (error) {
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

async function downloadAndOpenChatArchive(url) {
  const previewWindow = openChatArchivePreviewWindow();
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      credentials: 'same-origin'
    });
    if (!response.ok) {
      if (response.status === 401) redirectToLogin();
      throw await chatArchiveExportResponseError(response);
    }
    const blob = await response.blob();
    const blobUrl = URL.createObjectURL(blob);
    const filename = chatArchiveFilenameFromDisposition(response.headers.get('content-disposition'));
    triggerBrowserDownload(blobUrl, filename);
    const opened = openDownloadedChatArchive(previewWindow, blobUrl);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5 * 60 * 1000);
    if (!opened) {
      throw new Error('Archive downloaded. Browser blocked opening the file.');
    }
  } catch (error) {
    if (previewWindow && !previewWindow.closed) previewWindow.close();
    throw error;
  }
}

function openChatArchivePreviewWindow() {
  const previewWindow = window.open('about:blank', '_blank');
  if (!previewWindow) return null;
  try {
    previewWindow.opener = null;
    previewWindow.document.title = 'Opening chat archive';
    previewWindow.document.body.innerHTML = '<p style="font: 14px sans-serif; margin: 24px;">Preparing chat archive...</p>';
  } catch {
    // Some browsers restrict access even for newly opened windows.
  }
  return previewWindow;
}

async function chatArchiveExportResponseError(response) {
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text;
  }
  const error = new Error(payload?.error || payload || response.statusText);
  error.status = response.status;
  return error;
}

function chatArchiveFilenameFromDisposition(disposition) {
  if (!disposition) return 'chat-archive';
  const encoded = disposition.match(/filename\*\s*=\s*([^;]+)/i);
  if (encoded) {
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

function triggerBrowserDownload(blobUrl, filename) {
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

function openDownloadedChatArchive(previewWindow, blobUrl) {
  if (previewWindow && !previewWindow.closed) {
    previewWindow.location.href = blobUrl;
    return true;
  }
  const opened = window.open(blobUrl, '_blank');
  if (!opened) return false;
  try {
    opened.opener = null;
  } catch {
    // Best effort; the blob URL is generated from this operator session.
  }
  return true;
}

function chatArchiveExportUrl(input) {
  const params = new URLSearchParams();
  params.set('chatId', input.chatId);
  params.set('format', input.format || 'html');
  if (input.since) params.set('since', input.since);
  if (input.until) params.set('until', input.until);
  return `/api/v1/chat/archive-export?${params.toString()}`;
}

function chatArchiveTitle(chat) {
  return chat.chatDisplayName || chat.groupDisplayName || chat.chatId;
}

async function submitChatArchiveReplay(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const chatIds = [...form.querySelectorAll('input[name="chatIds"]:checked')]
    .map((input) => input.value)
    .filter(Boolean);
  if (!chatIds.length) {
    toast('Choose at least one managed group.');
    return;
  }
  if (!confirm(`Archive recent chat history from ${chatIds.length} managed group(s)? Eligible messages will be stored in Chat Archive.`)) {
    return;
  }
  const data = new FormData(form);
  const limit = Number(data.get('limit'));
  const body = {
    chatIds,
    confirm: true,
    ...(Number.isInteger(limit) && limit > 0 ? { limit } : {})
  };
  setControlValidation(form, '');
  setControlStatus(form, 'Archiving...');
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    const response = await api('/api/v1/chat/archive-replay', { method: 'POST', body });
    state.lastChatArchiveReplay = response.result || null;
    const summary = state.lastChatArchiveReplay?.summary || {};
    toast(`Archived ${summary.archived || 0} messages from ${summary.chatCount || chatIds.length} group(s).`);
    await renderChatArchive();
  } catch (error) {
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

function syncChatArchiveReplaySelection(form) {
  if (!form) return;
  const selectAll = form.querySelector('[data-chat-archive-select-all]');
  const inputs = [...form.querySelectorAll('[data-chat-archive-managed-group]')];
  const selected = inputs.filter((input) => input.checked).length;
  if (selectAll) {
    selectAll.checked = inputs.length > 0 && selected === inputs.length;
    selectAll.indeterminate = selected > 0 && selected < inputs.length;
  }
  const submit = form.querySelector('button[type="submit"]');
  if (submit) submit.disabled = selected === 0;
}

function platformControlPageBody(title, rows) {
  return `${restartBanner(rows)}${panel(title, controlSection(rows))}`;
}

function platformRemoteAccessBody(remoteData, tailscaleData) {
  const remote = remoteData && !remoteData.error
    ? `
      ${remoteData.restartRequired ? panel('Restart Required', '<p class="muted">Saved remote access settings differ from the running operator-console container. Restart the operator-console service to apply host, port, origin, or auth changes.</p>') : ''}
      <div class="grid cols-2">
        ${panel('Running Access', remoteAccessSummary(remoteData.effective))}
        ${panel('Bootstrap', remoteAccessForm(remoteData.saved))}
      </div>
      ${panel('Effective Allowed Origins', simpleTable((remoteData.saved.effectiveAllowedOrigins || []).map((origin) => ({ origin })), ['origin']))}
    `
    : actionErrorBlock(remoteData || { error: 'Remote access settings are unavailable.' });
  return `${remote}${tailscaleAccessBody(tailscaleData)}`;
}

function isPlatformSettingsControl(entry) {
  const descriptor = entry.descriptor || {};
  const key = descriptor.storage?.key || descriptor.id || '';
  if (descriptor.domain === 'bootstrap') {
    return [
      'NODE_ENV',
      'DATABASE_URL',
      'REDIS_URL',
      'BOT_INTERNAL_ADMIN_TOKEN',
      'SECRET_PROVIDER',
      'SECRET_ENCRYPTION_KEY',
      'VAULT_ADDR',
      'VAULT_TOKEN',
      'VAULT_TRANSIT_KEY',
      'OPERATOR_CONSOLE_HOST',
      'OPERATOR_CONSOLE_PORT',
      'OPERATOR_CONSOLE_ADMIN_TOKEN',
      'OPERATOR_CONSOLE_SESSION_SECRET',
      'operatorConsole.startOnBoot'
    ].includes(key) || descriptor.id === 'botSetting.operatorConsole.startOnBoot';
  }
  return descriptor.id === 'botSetting.operatorConsole.startOnBoot';
}

function platformSettingsSection(entry) {
  const descriptor = entry.descriptor || {};
  const key = descriptor.storage?.key || descriptor.id || '';
  if (descriptor.id === 'botSetting.operatorConsole.startOnBoot' || key.startsWith('OPERATOR_CONSOLE_')) return 'Operator Console Settings';
  if (key.startsWith('VAULT_') || key.startsWith('SECRET_')) return 'Secret Resolution';
  if (key === 'DATABASE_URL' || key === 'REDIS_URL') return 'Database Settings';
  return 'App Bootstrap';
}

async function renderWaAccountsBotProfiles() {
  clearWhatsAppConnectionRefresh();
  const [profiles, _catalog] = await Promise.all([
    api('/api/v1/profiles'),
    loadCatalog()
  ]);
  state.lastProfiles = profiles;
  if (!state.activeEnvFile) {
    state.activeEnvFile = profiles.selectedEnvFile || profiles.profiles[0]?.envFile || '.env';
  }
  const active = profiles.profiles.find((profile) => profile.envFile === state.activeEnvFile) || profiles.profiles[0];
  if (active) {
    state.activeEnvFile = active.envFile;
  }
  const connectionEntries = await Promise.all((profiles.profiles || []).map(async (profile) => [
    profile.envFile,
    await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}/wa-account-connection`).catch((error) => ({ error: error.message }))
  ]));
  const connections = Object.fromEntries(connectionEntries);
  nodes.remoteMode.textContent = profiles.launcher.remoteEnabled ? 'Private remote' : 'Local only';
  nodes.content.innerHTML = `
    ${panel('WhatsApp Accounts', renderWhatsAppAccountCards(profiles.profiles, connections))}
    ${panel('Bot Profiles', renderBotProfileManager(profiles.profiles))}
    ${panel('Create Bot Profile', createBotProfileForm(profiles))}
  `;
  wireWaAccountProfileManager(nodes.content);
  renderQrCanvases();
  wireWhatsAppConnectionActions();
  scheduleWhatsAppConnectionRefresh(Object.values(connections));
}

function clearWhatsAppConnectionRefresh() {
  if (!state.whatsappConnectionRefreshTimer) return;
  clearTimeout(state.whatsappConnectionRefreshTimer);
  state.whatsappConnectionRefreshTimer = null;
}

function clearPageAutoRefresh() {
  if (!state.pageRefreshTimer) return;
  clearTimeout(state.pageRefreshTimer);
  state.pageRefreshTimer = null;
}

function schedulePageAutoRefresh(page) {
  clearPageAutoRefresh();
  const interval = PAGE_REFRESH_INTERVALS_MS[page];
  if (!interval) return;
  state.pageRefreshTimer = setTimeout(() => {
    if (state.page !== page) return;
    if (shouldDeferPageAutoRefresh()) {
      schedulePageAutoRefresh(page);
      return;
    }
    void loadPage();
  }, interval);
}

function shouldDeferPageAutoRefresh() {
  const active = document.activeElement;
  if (active && nodes.content.contains(active) && active.matches('input, select, textarea, button')) {
    return true;
  }
  for (const form of nodes.content.querySelectorAll('.control-field')) {
    const descriptor = catalogControlDescriptorFromForm(form);
    if (descriptor && controlFormSignature(descriptor, form) !== form.dataset.lastSavedValue) {
      return true;
    }
  }
  return false;
}

function scheduleWhatsAppConnectionRefresh(connection) {
  clearWhatsAppConnectionRefresh();
  const connections = Array.isArray(connection) ? connection : [connection];
  const shouldRefresh = state.page === 'wa-accounts-bot-profiles' &&
    connections.some((entry) => {
      const runtimeEnabled = Boolean(
        entry?.runtimeStatus?.whatsappEnabled || entry?.settings?.enableWhatsappRuntime
      );
      return entry && !entry.error && runtimeEnabled && !entry.runtimeStatus?.whatsappReady;
    });
  if (!shouldRefresh) return;
  state.whatsappConnectionRefreshTimer = setTimeout(() => {
    if (shouldDeferWaAccountRefresh()) {
      scheduleWhatsAppConnectionRefresh(connections);
      return;
    }
    void refreshWhatsAppConnectionStatus();
  }, WHATSAPP_CONNECTION_REFRESH_MS);
}

function shouldDeferWaAccountRefresh() {
  const active = document.activeElement;
  return Boolean(active && nodes.content.contains(active) && active.matches('input, select, textarea'));
}

async function refreshWhatsAppConnectionStatus() {
  if (state.page !== 'wa-accounts-bot-profiles') return;
  const host = document.getElementById('whatsappConnectionStatusHost');
  if (!host) {
    await renderWaAccountsBotProfiles();
    return;
  }
  const envFile = state.activeEnvFile || state.lastProfiles?.selectedEnvFile || '.env';
  const connection = await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/wa-account-connection`).catch((error) => ({ error: error.message }));
  host.innerHTML = whatsappConnectionStatusPanel(connection);
  renderQrCanvases(host);
  wireWhatsAppConnectionActions(host);
  scheduleWhatsAppConnectionRefresh(connection);
}

async function renderRuntimePolicy() {
  const settings = await api('/api/v1/settings');
  nodes.content.innerHTML = `
    ${panel('BotSetting Rows', simpleTable(settings, ['key', 'valueJson', 'description', 'updatedAt']))}
    ${panel('Advanced DB Setting View', '<p class="muted">Raw DB values are shown for inspection only. Use catalog controls for supported edits.</p>' + simpleTable(settings, ['key', 'valueJson']))}
  `;
}

async function renderOfficialPluginSettings() {
  await renderPluginManagement();
}

async function renderAdvancedCatalog() {
  const catalog = await loadCatalog();
  nodes.content.innerHTML = `
    ${panel('Catalog Search', `
      <form id="catalogSearchForm" class="form-grid">
        <label class="span-2">Search<input name="q" placeholder="control, action, domain, section"></label>
        <div class="actions span-2"><button type="submit" class="primary">Search</button></div>
      </form>
      <div id="catalogSearchResults"></div>
    `)}
    ${panel('Controls', simpleTable(catalog.controls, ['id', 'plane', 'domain', 'section', 'visibility', 'configurable', 'restartRequirement', 'dangerous']))}
    ${panel('Actions', simpleTable(catalog.actions, ['id', 'plane', 'domain', 'section', 'dangerous', 'runtimeBridgeRequired', 'composeCommand']))}
  `;
  document.getElementById('catalogSearchForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const params = new URLSearchParams(new FormData(event.currentTarget));
    const result = await api(`/api/v1/operator-console/catalog/search?${params.toString()}`);
    document.getElementById('catalogSearchResults').innerHTML = `
      ${simpleTable(result.controls, ['id', 'label', 'plane', 'domain', 'section'])}
      ${simpleTable(result.actions, ['id', 'label', 'plane', 'domain', 'section'])}
    `;
  });
}

async function renderControlDomain(domain, options = {}) {
  const [data] = await Promise.all([
    api('/api/v1/operator-console/controls'),
    loadCatalog()
  ]);
  const rows = data.controls.filter((entry) => entry.descriptor.domain === domain);
  const sections = unique(rows.map((row) => row.descriptor.section));
  nodes.content.innerHTML = `
    ${options.intro ? panel('Scope', `<p class="muted">${escapeHtml(options.intro)}</p>`) : ''}
    ${restartBanner(rows)}
    ${sections.map((section) => panel(section, controlSection(rows.filter((row) => row.descriptor.section === section)))).join('')}
    ${options.includeRawWarning ? panel('Advanced Raw Env Editor', '<p class="warning">Raw env editing is for break-glass recovery only. Review diff, keep a backup, redact secrets, and restart affected Compose services.</p>') : ''}
  `;
  wireControlForms();
}

function whatsappConnectionStatusPanel(connection) {
  if (!connection || connection.error) {
    return panel('Connection Status', `
      <p>${statusPill('Unavailable', 'danger')}</p>
      <p class="muted">${escapeHtml(connection?.error || 'Unable to load WhatsApp connection status.')}</p>
      <div class="actions">
        <button type="button" data-whatsapp-action="refresh">Refresh</button>
      </div>
    `);
  }
  const runtime = connection.runtimeStatus;
  const bridge = connection.bridge || {};
  const settings = connection.settings || {};
  const bot = connection.bot || {};
  const botState = bot.running ? 'Running' : 'Stopped';
  const whatsappState = runtime?.whatsappReady
    ? 'Ready'
    : runtime?.state ? titleCase(runtime.state) : 'Unknown';
  const activePairingCode = hasActivePairingCode(runtime);
  return panel('Connection Status', `
    <div class="grid cols-3">
      ${metric('Bot service', botState, connection.envFile || 'selected config')}
      ${metric('Runtime', runtime?.runtime || (settings.enableWhatsappRuntime ? 'whatsapp-web.js' : 'mock'), bridge.appBaseUrl || connection.appBaseUrl || '')}
      ${metric('WhatsApp', whatsappState, runtime?.botWid || runtime?.lastError || 'not bound')}
    </div>
    <div class="grid cols-2 connection-grid">
      <div class="mini-card">
        <h3>Pairing</h3>
        <div class="meta-row">
          ${statusPill(settings.waLinkMethod === 'qr' ? 'QR' : 'Pairing code', settings.waLinkMethod === 'pairing_code' ? 'ok' : '')}
          ${statusPill(settings.enableWhatsappRuntime ? 'Runtime enabled' : 'Runtime disabled', settings.enableWhatsappRuntime ? 'ok' : 'warn')}
          ${statusPill(bridge.healthReachable ? 'HTTP reachable' : 'HTTP unavailable', bridge.healthReachable ? 'ok' : 'danger')}
        </div>
        ${pairingCodeBlock(runtime)}
        ${qrCodeBlock(runtime)}
        ${runtime?.lastError ? `<p class="warning">${escapeHtml(runtime.lastError)}</p>` : ''}
        <dl class="detail-list">
          <div><dt>Phone</dt><dd>${escapeHtml(settings.waPairingPhoneNumber || 'not configured')}</dd></div>
          <div><dt>Received</dt><dd>${escapeHtml(formatDateTime(runtime?.pairingCode?.receivedAt))}</dd></div>
          <div><dt>Expires</dt><dd>${escapeHtml(formatDateTime(runtime?.pairingCode?.expiresAt))}</dd></div>
        </dl>
      </div>
      <div class="mini-card">
        <h3>Runtime</h3>
        <div class="meta-row">
          ${statusPill(runtime?.state || 'unknown', runtime?.whatsappReady ? 'ok' : runtime?.state === 'failed' ? 'danger' : 'warn')}
          ${statusPill(bridge.internalAdminToken === 'configured' ? 'Internal token configured' : 'Internal token missing', bridge.internalAdminToken === 'configured' ? 'ok' : 'warn')}
        </div>
        ${connection.runtimeStatusError ? `<pre class="compact-pre">${escapeHtml(connection.runtimeStatusError.message)}</pre>` : ''}
        <div class="actions">
          <button type="button" data-whatsapp-action="refresh">Refresh</button>
          <button type="button" data-whatsapp-action="start-pairing" data-env-file="${escapeAttr(connection.envFile || '')}" data-bot-running="${bot.running ? 'true' : 'false'}" data-runtime-state="${escapeAttr(runtime?.state || '')}" class="primary" ${activePairingCode ? 'disabled' : ''}>${activePairingCode ? 'Pairing code active' : 'Request pairing code'}</button>
          <button type="button" data-whatsapp-action="whatsapp.session.unpair" data-env-file="${escapeAttr(connection.envFile || '')}" data-bot-running="${bot.running ? 'true' : 'false'}" data-bridge-reachable="${bridge.healthReachable ? 'true' : 'false'}" class="danger">Unpair</button>
          <button type="button" data-whatsapp-action="compose.bot.start" data-env-file="${escapeAttr(connection.envFile || '')}">Start bot</button>
          <button type="button" data-whatsapp-action="compose.bot.restart" data-env-file="${escapeAttr(connection.envFile || '')}">Restart bot</button>
        </div>
      </div>
    </div>
  `);
}

function pairingCodeBlock(runtime) {
  const code = runtime?.pairingCode?.code;
  if (!code) {
    return `<div class="pairing-code empty">
      <span>${escapeHtml(runtime?.whatsappReady ? 'Linked' : 'No current code')}</span>
      <strong>${escapeHtml(runtime?.whatsappReady ? 'Ready' : '---- ----')}</strong>
    </div>`;
  }
  return `<div class="pairing-code">
    <span>One-time pairing code</span>
    <strong>${escapeHtml(formatPairingCode(code))}</strong>
  </div>`;
}

function qrCodeBlock(runtime) {
  const matrix = runtime?.qrCode?.matrix;
  if (!Array.isArray(matrix) || matrix.length === 0) {
    return '';
  }
  return `<div class="qr-code">
    <span>QR pairing</span>
    <canvas data-qr-matrix="${escapeAttr(matrix.join('|'))}" aria-label="WhatsApp QR pairing code"></canvas>
    <small>${escapeHtml(formatDateTime(runtime?.qrCode?.receivedAt))}</small>
  </div>`;
}

function renderQrCanvases(root = nodes.content) {
  for (const canvas of root.querySelectorAll('canvas[data-qr-matrix]')) {
    const rows = String(canvas.dataset.qrMatrix || '').split('|').filter(Boolean);
    if (!rows.length) continue;
    const quietZone = 4;
    const cellSize = 8;
    const moduleCount = rows.length + quietZone * 2;
    canvas.width = moduleCount * cellSize;
    canvas.height = moduleCount * cellSize;
    const context = canvas.getContext('2d');
    if (!context) continue;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000000';
    rows.forEach((row, rowIndex) => {
      for (let colIndex = 0; colIndex < row.length; colIndex += 1) {
        if (row[colIndex] === '1') {
          context.fillRect(
            (colIndex + quietZone) * cellSize,
            (rowIndex + quietZone) * cellSize,
            cellSize,
            cellSize
          );
        }
      }
    });
  }
}

function wireWhatsAppConnectionActions(root = nodes.content) {
  for (const button of root.querySelectorAll('[data-whatsapp-action]')) {
    button.addEventListener('click', async () => {
      const actionId = button.dataset.whatsappAction;
      if (actionId === 'refresh') {
        await renderAccountProfilePage();
        return;
      }
      if (actionId === 'start-pairing') {
        const runtimeState = button.dataset.runtimeState || '';
        const linkMethod = button.dataset.linkMethod || 'pairing_code';
        const lifecycleAction = button.dataset.botRunning !== 'true'
          ? 'compose.bot.start'
          : ['disconnected', 'failed'].includes(runtimeState)
            ? 'compose.bot.restart'
            : linkMethod === 'pairing_code'
              ? 'whatsapp.pairing.request'
              : 'compose.bot.restart';
        await runWhatsAppConnectionAction(button, lifecycleAction, {
          toastLabel: button.dataset.pairLabel || 'Request pairing code',
          requestPairingAfterBridge: linkMethod === 'pairing_code' && lifecycleAction !== 'whatsapp.pairing.request'
        });
        return;
      }
      const bridgeReachable = button.dataset.bridgeReachable;
      const shouldPrepareRuntimeBridge =
        actionId === 'whatsapp.session.unpair' &&
        (bridgeReachable === 'false' || (bridgeReachable === undefined && button.dataset.botRunning !== 'true'));
      if (shouldPrepareRuntimeBridge) {
        const lifecycleAction = button.dataset.botRunning === 'true' ? 'compose.bot.restart' : 'compose.bot.start';
        await runWhatsAppConnectionAction(button, lifecycleAction, {
          toastLabel: 'Unpair WhatsApp',
          confirmDangerous: true,
          unpairAfterBridge: true
        });
        return;
      }
      await runWhatsAppConnectionAction(button, actionId);
    });
  }
}

async function runWhatsAppConnectionAction(button, actionId, options = {}) {
  const action = catalogCache?.actions?.find((candidate) => candidate.id === actionId);
  if (!action) return;
  const label = options.toastLabel || action.label;
  if ((action.dangerous || options.confirmDangerous) && !confirm(`Run ${label}?`)) return;
  button.disabled = true;
  try {
    await ensureActionReauthentication(action);
    const envFile = button.dataset.envFile || state.activeEnvFile || state.lastProfiles?.selectedEnvFile;
    const body = {
      ...(action.dangerous ? { confirm: true } : {}),
      ...(envFile ? { envFile } : {})
    };
    await operatorActionApi(`/api/v1/operator-console/actions/${encodeURIComponent(actionId)}`, { method: 'POST', body });
    toast(`${label} requested.`);
    if (actionId === 'compose.bot.start' || actionId === 'compose.bot.restart') {
      toast(`${label} requested. Waiting for bot health...`);
      const status = await waitForWhatsAppBridge(envFile);
      if (status?.bridge?.healthReachable) {
        if (
          options.requestPairingAfterBridge &&
          status.settings?.waLinkMethod === 'pairing_code' &&
          !hasActivePairingCode(status.runtimeStatus)
        ) {
          await operatorActionApi('/api/v1/operator-console/actions/whatsapp.pairing.request', {
            method: 'POST',
            body: envFile ? { envFile } : {}
          });
          toast('Pairing code requested.');
          await delay(1200);
        }
        if (options.unpairAfterBridge) {
          await operatorActionApi('/api/v1/operator-console/actions/whatsapp.session.unpair', {
            method: 'POST',
            body: {
              ...(envFile ? { envFile } : {}),
              confirm: true
            }
          });
          toast('Unpair requested.');
          await delay(1200);
        }
        await renderAccountProfilePage();
        return;
      }
      if (options.unpairAfterBridge) {
        throw new Error(status?.bridge?.lastBridgeError?.message || status?.error || 'Bot runtime bridge did not become reachable. Start or restart the bot profile and try again.');
      }
    } else {
      await delay(1200);
    }
    await renderAccountProfilePage();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function formatPairingCode(code) {
  return String(code).replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim();
}

function hasActivePairingCode(runtime) {
  if (!runtime?.pairingCode?.code) return false;
  if (!runtime.pairingCode.expiresAt) return true;
  return Date.parse(runtime.pairingCode.expiresAt) > Date.now();
}

function formatDateTime(value) {
  if (!value) return 'n/a';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function titleCase(value) {
  return String(value || '').replace(/[_-]/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function controlSection(rows, options = {}) {
  if (!rows.length) return '<p class="muted">No catalog controls in this section.</p>';
  return `<div class="control-list">${rows.map((row) => controlField(row, options)).join('')}</div>`;
}

function controlField(entry, options = {}) {
  const descriptor = entry.descriptor;
  const input = controlInput(entry);
  const source = `${entry.source}${entry.redacted ? ' / redacted' : ''}`;
  const manualSave = controlRequiresManualSave(descriptor);
  const warnings = controlValidationMessages(entry);
  return `
    <form class="control-field" data-control-id="${escapeAttr(descriptor.id)}"${options.scopeId ? ` data-scope-id="${escapeAttr(options.scopeId)}"` : ''}>
      <div>
        <h3>${escapeHtml(descriptor.label)}</h3>
        <p class="muted">${escapeHtml(descriptor.description)}</p>
        <div class="meta-row">
          ${statusPill(descriptor.plane)}
          ${statusPill(source, entry.source === 'db' ? 'ok' : '')}
          ${statusPill(String(entry.restartRequirement).toLowerCase().replace(/_/g, ' '), entry.restartRequirement === 'NO_RESTART' ? 'ok' : 'warn')}
          ${descriptor.ui?.affectedService ? statusPill(`service: ${descriptor.ui.affectedService}`) : ''}
          ${descriptor.dangerous ? statusPill('dangerous', 'danger') : ''}
        </div>
      </div>
      <div class="control-editor">${input}</div>
      <div class="actions">
        ${manualSave ? `<button type="submit" class="primary" ${descriptor.configurable ? '' : 'disabled'}>Apply</button>` : ''}
        <span class="control-save-status muted" aria-live="polite">${descriptor.configurable ? 'Auto-save' : 'Read only'}</span>
      </div>
      <div class="control-validation danger-text span-all" aria-live="polite">${warnings.map((warning) => `<p>${escapeHtml(warning)}</p>`).join('')}</div>
    </form>
  `;
}

function controlInput(entry) {
  const descriptor = entry.descriptor;
  const value = entry.effectiveValue;
  const name = 'value';
  const widget = descriptor.ui?.widget;
  if (descriptor.sensitivity?.sensitive || widget === 'secret') {
    const configured = Boolean(value?.configured);
    return `
      <div class="control-current">
        <span>Current value</span>
        <input type="password" readonly aria-label="Current ${escapeAttr(descriptor.label)}" value="${configured ? 'configured secret' : ''}" placeholder="${configured ? 'Configured' : 'Not configured'}">
        <small>${escapeHtml(configured ? 'Stored secrets are intentionally not revealable. Enter a replacement below.' : 'No value is configured.')}</small>
      </div>
      <label>New value
        <div class="secret-input-row">
          <input name="${name}" type="password" autocomplete="new-password" placeholder="${configured ? 'Replace value' : 'Set value'}" data-secret-input>
          <button type="button" class="compact-button" data-secret-toggle aria-label="Show new value" title="Show new value">${secretToggleIcon(false)}</button>
        </div>
      </label>
      <label class="check"><input name="clear" type="checkbox">Clear saved value</label>
    `;
  }
  if (descriptor.schema.type === 'boolean' || widget === 'toggle') {
    return `
      <div class="control-current">
        <span>Current value</span>
        <label class="check readonly-check"><input type="checkbox" disabled ${value ? 'checked' : ''}>${value ? 'Enabled' : 'Disabled'}</label>
      </div>
      <label class="check"><input name="${name}" type="checkbox" ${value ? 'checked' : ''}>New value</label>
    `;
  }
  if (descriptor.schema.type === 'enum') {
    return `
      ${currentValueField(descriptor, value)}
      <label>New value<select name="${name}">${(descriptor.schema.enum || []).map((option) => `<option value="${escapeAttr(option.value)}" ${option.value === value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}</select></label>
    `;
  }
  if (descriptor.schema.type === 'number') {
    return `
      ${currentValueField(descriptor, value)}
      <label>New value<input name="${name}" type="number" min="${escapeAttr(descriptor.schema.min ?? '')}" max="${escapeAttr(descriptor.schema.max ?? '')}" value="${escapeAttr(value ?? '')}"></label>
    `;
  }
  if (descriptor.schema.type === 'object' || widget === 'json') {
    const text = formatControlValue(value);
    return `
      ${currentValueField(descriptor, text, true)}
      <label>New value<textarea name="${name}" rows="6">${escapeHtml(text)}</textarea></label>
    `;
  }
  if (descriptor.schema.type === 'array') {
    const text = Array.isArray(value) ? value.join(', ') : '';
    return `
      ${currentValueField(descriptor, text)}
      <label>New value<input name="${name}" value="${escapeAttr(text)}" placeholder="comma-separated values"></label>
    `;
  }
  return `
    ${currentValueField(descriptor, value)}
    <label>New value<input name="${name}" value="${escapeAttr(value ?? '')}"></label>
  `;
}

function currentValueField(descriptor, value, multiline = false) {
  const text = formatControlValue(value);
  const field = multiline
    ? `<textarea readonly rows="4" aria-label="Current ${escapeAttr(descriptor.label)}">${escapeHtml(text)}</textarea>`
    : `<input readonly aria-label="Current ${escapeAttr(descriptor.label)}" value="${escapeAttr(text)}">`;
  return `<div class="control-current"><span>Current value</span>${field}</div>`;
}

function formatControlValue(value) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  return String(value);
}

function controlValidationMessages(entry) {
  return (entry.validationWarnings || []).filter(Boolean);
}

function wireControlForms() {
  for (const form of nodes.content.querySelectorAll('.control-field')) {
    const descriptor = catalogControlDescriptorFromForm(form);
    form.dataset.lastSavedValue = controlFormSignature(descriptor, form);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      await saveControlForm(form, { confirmDangerous: true, force: true });
    });
    if (!descriptor?.configurable) {
      continue;
    }
    wireControlFormInputs(form, descriptor);
  }
}

function wireControlFormInputs(form, descriptor) {
  for (const toggle of form.querySelectorAll('[data-secret-toggle]')) {
    if (toggle.dataset.wired === 'true') continue;
    toggle.dataset.wired = 'true';
    toggle.addEventListener('click', () => {
      const input = form.querySelector('[data-secret-input]');
      if (!input) return;
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      toggle.innerHTML = secretToggleIcon(!showing);
      toggle.setAttribute('aria-label', showing ? 'Show new value' : 'Hide new value');
      toggle.setAttribute('title', showing ? 'Show new value' : 'Hide new value');
    });
  }
  for (const input of form.querySelectorAll('input, select, textarea')) {
    if (input.readOnly || input.disabled || input.dataset.wired === 'true') {
      continue;
    }
    input.dataset.wired = 'true';
    const eventName = input.matches('input[type="text"], input[type="password"], input[type="number"], input:not([type]), textarea')
      ? 'blur'
      : 'change';
    input.addEventListener(eventName, () => {
      if (descriptor.dangerous) {
        void saveControlForm(form, { confirmDangerous: true });
        return;
      }
      if (!controlRequiresManualSave(descriptor)) {
        void saveControlForm(form);
      }
    });
    input.addEventListener('input', () => {
      setControlValidation(form, '');
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !input.matches('textarea')) {
        event.preventDefault();
        input.blur();
      }
    });
  }
}

function catalogControlDescriptorFromForm(form) {
  const id = form.dataset.controlId;
  return catalogCache?.controls?.find((control) => control.id === id) ||
    null;
}

async function saveControlForm(form, options = {}) {
  const descriptor = catalogControlDescriptorFromForm(form);
  if (!descriptor?.configurable) return;
  if (descriptor.dangerous && options.confirmDangerous && !confirm(`Apply ${descriptor.label}?`)) return;
  const signature = controlFormSignature(descriptor, form);
  if (!options.force && signature === form.dataset.lastSavedValue) {
    return;
  }
  const body = JSON.parse(signature);
  const validationError = validateControlPatch(descriptor, body);
  if (validationError) {
    setControlValidation(form, validationError);
    setControlStatus(form, 'Invalid value', 'danger');
    return;
  }
  const requestBody = prepareControlPatchBody(descriptor, body);
  setControlStatus(form, 'Saving...');
  try {
    const controlId = form.dataset.controlId;
    const result = await api(`/api/v1/operator-console/controls/${encodeURIComponent(controlId)}`, { method: 'PATCH', body: requestBody });
    applyControlSaveResult(form, result);
    setControlStatus(form, 'Saved');
    toast('Control saved.');
  } catch (error) {
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

function controlFormSignature(descriptor, form) {
  const data = new FormData(form);
  return JSON.stringify({
    value: readControlInputValue(descriptor, form, data),
    clear: data.get('clear') === 'on',
    ...(form.dataset.scopeId ? { scopeId: form.dataset.scopeId } : {})
  });
}

function controlRequiresManualSave(descriptor) {
  return Boolean(descriptor?.dangerous);
}

function setControlStatus(form, message, kind = '') {
  const status = form.querySelector('.control-save-status');
  if (!status) return;
  status.textContent = message;
  status.classList.toggle('danger-text', kind === 'danger');
}

function setControlValidation(form, message) {
  const validation = form.querySelector('.control-validation');
  if (!validation) return;
  validation.innerHTML = message ? `<p>${escapeHtml(message)}</p>` : '';
}

function applyControlSaveResult(form, result) {
  const descriptor = result?.descriptor || catalogControlDescriptorFromForm(form);
  if (!descriptor) return;
  const editor = form.querySelector('.control-editor');
  if (editor && result?.descriptor) {
    editor.innerHTML = controlInput(result);
    wireControlFormInputs(form, descriptor);
  }
  const messages = controlValidationMessages(result || {});
  setControlValidation(form, messages.join(' '));
  form.dataset.lastSavedValue = controlFormSignature(descriptor, form);
}

function validateControlPatch(descriptor, body) {
  if (!descriptor) return null;
  const schema = descriptor.schema || {};
  const sensitive = descriptor.sensitivity?.sensitive || schema.type === 'secret' || descriptor.ui?.widget === 'secret';
  if (sensitive) {
    if (body.clear) return null;
    const value = String(body.value || '');
    if (!value) return 'Enter a new value or choose Clear saved value.';
    if (schema.min !== undefined && value.length < schema.min) {
      return `${descriptor.label} must be at least ${schema.min} characters.`;
    }
    if (schema.format === 'url' && !validUrl(value)) return `${descriptor.label} must be a valid URL.`;
    if (schema.format === 'json' && !validJson(value)) return `${descriptor.label} must be valid JSON.`;
    return null;
  }
  if (schema.required && (body.value === undefined || body.value === null || body.value === '')) {
    return `${descriptor.label} is required.`;
  }
  if (schema.type === 'number') {
    const value = Number(body.value);
    if (!Number.isInteger(value)) return `${descriptor.label} must be a whole number.`;
    if (schema.min !== undefined && value < schema.min) return `${descriptor.label} must be at least ${schema.min}.`;
    if (schema.max !== undefined && value > schema.max) return `${descriptor.label} must be at most ${schema.max}.`;
  }
  if (schema.type === 'enum' && !schema.enum?.some((option) => option.value === body.value)) {
    return `${descriptor.label} must be one of: ${(schema.enum || []).map((option) => option.value).join(', ')}.`;
  }
  if (schema.type === 'string' && schema.format === 'url' && body.value && !validUrl(String(body.value))) {
    return `${descriptor.label} must be a valid URL.`;
  }
  if ((schema.type === 'object' || descriptor.ui?.widget === 'json') && body.value && !validJson(String(body.value))) {
    return `${descriptor.label} must be valid JSON.`;
  }
  if (schema.type === 'array' && schema.items?.format === 'url') {
    const invalid = (body.value || []).find((value) => !validUrl(String(value)));
    if (invalid) return `${descriptor.label} contains an invalid URL: ${invalid}.`;
  }
  return null;
}

function prepareControlPatchBody(descriptor, body) {
  if (!body.clear && (descriptor.schema?.type === 'object' || descriptor.ui?.widget === 'json')) {
    return {
      ...body,
      value: body.value ? JSON.parse(String(body.value)) : {}
    };
  }
  return body;
}

function validUrl(value) {
  try {
    const url = new URL(value);
    return Boolean(url.protocol && (url.host || url.protocol === 'file:'));
  } catch {
    return false;
  }
}

function secretToggleIcon(showing) {
  if (showing) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20C7 20 2.73 16.89 1 12c.73-2.06 2.03-3.84 3.68-5.18M9.9 4.24A10.8 10.8 0 0 1 12 4c5 0 9.27 3.11 11 8a11.46 11.46 0 0 1-2.16 3.64M14.12 14.12A3 3 0 0 1 9.88 9.88M1 1l22 22"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
}

function validJson(value) {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function readControlInputValue(descriptor, form, data) {
  const input = form.elements.value;
  if (descriptor?.schema?.type === 'boolean') return Boolean(input?.checked);
  if (descriptor?.schema?.type === 'number') return Number(data.get('value'));
  if (descriptor?.schema?.type === 'object' || descriptor?.ui?.widget === 'json') {
    return String(data.get('value') || '');
  }
  if (descriptor?.schema?.type === 'array') {
    return String(data.get('value') || '').split(',').map((entry) => entry.trim()).filter(Boolean);
  }
  return data.get('value') || '';
}

function restartBanner(rows) {
  const restart = rows.filter((row) => row.restartRequirement && row.restartRequirement !== 'NO_RESTART');
  if (!restart.length) return '';
  return panel('Restart Required', `<p class="muted">Some controls require a Compose service restart after saving: ${escapeHtml(unique(restart.map((row) => row.descriptor.ui?.affectedService || 'service')).join(', '))}.</p>`);
}

async function renderDatabase() {
  const status = await api('/api/v1/database');
  nodes.content.innerHTML = panel('Database Status', databaseStatusCard(status));
}

async function renderContainerRuntime() {
  const [runtime, catalog] = await Promise.all([
    api('/api/v1/container-runtime'),
    loadCatalog()
  ]);
  const dockerActions = catalog.actions.filter((action) => action.plane === 'docker-lifecycle-action');
  nodes.content.innerHTML = `
    ${panel('Host-Level Access', `<p class="warning">${escapeHtml(runtime.adminWarning)}</p>`)}
    ${panel('Ordered Start Sequence', `<ol>${runtime.startSequence.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}</ol>`)}
    ${panel('Lifecycle Actions', `<div class="actions action-grid">${dockerActions.map((action) => `
      <button type="button" data-compose-action="${escapeAttr(action.id)}" class="${action.dangerous ? 'danger' : ''}">${escapeHtml(action.label)}</button>
    `).join('')}</div><pre id="composeActionResult">{}</pre>`)}
    ${panel('Services', serviceCards(runtime.services || []))}
    ${panel('Named Volumes & Persistence', volumeCards(runtime.volumes || []))}
  `;
  for (const button of nodes.content.querySelectorAll('[data-compose-action]')) {
    button.addEventListener('click', () => runComposeAction(button.dataset.composeAction, dockerActions.find((action) => action.id === button.dataset.composeAction)));
  }
}

function serviceCards(services) {
  return `<div class="grid cols-3">${services.map((service) => `
    <div class="mini-card">
      <h3>${escapeHtml(service.service)}</h3>
      <p>${statusPill(service.composeStatus || 'unknown')} ${statusPill(service.health || 'health unknown')}</p>
      <p class="muted">${escapeHtml(service.image || '')}</p>
      <p class="muted">${escapeHtml((service.publishedPorts || []).join(', '))}</p>
      ${service.pendingRestart?.length ? `<p class="warning">${escapeHtml(service.pendingRestart.join('; '))}</p>` : ''}
      ${service.recentLogs ? `<pre class="compact-pre">${escapeHtml(service.recentLogs)}</pre>` : ''}
    </div>
  `).join('')}</div>`;
}

function volumeCards(volumes) {
  return `<div class="grid cols-2">${volumes.map((volume) => `
    <div class="mini-card">
      <h3>${escapeHtml(volume.name)}</h3>
      <p class="muted">${escapeHtml(volume.warning)}</p>
    </div>
  `).join('')}</div>`;
}

async function runComposeAction(actionId, action) {
  if (action?.dangerous && !confirm(`Run ${action.label}?`)) return;
  await ensureActionReauthentication(action);
  const body = action?.dangerous ? { confirm: true } : {};
  const result = await operatorActionApi(`/api/v1/operator-console/actions/${encodeURIComponent(actionId)}`, { method: 'POST', body });
  const finalResult = await waitForBotLifecycleAction(actionId, result);
  if (finalResult) {
    await renderContainerRuntime();
  }
  document.getElementById('composeActionResult').textContent = JSON.stringify(finalResult || result, null, 2);
  toast('Compose action requested.');
}

async function waitForBotLifecycleAction(actionId, initialResult) {
  const expectedRunning = actionId === 'compose.bot.start' ? true : actionId === 'compose.bot.stop' ? false : null;
  if (expectedRunning === null) return null;
  const envFile = initialResult?.envFile || state.lastProfiles?.selectedEnvFile || state.lastProfiles?.profiles?.[0]?.envFile;
  if (!envFile) return initialResult;
  return waitForProfileState(envFile, expectedRunning);
}

async function waitForProfileState(envFile, expectedRunning) {
  let latest = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await delay(1000);
    latest = await api(`/api/v1/profiles/${encodeURIComponent(envFile)}`);
    if (!latest.bot?.managed && latest.bot?.running === expectedRunning) {
      return latest;
    }
  }
  return latest;
}

async function waitForWhatsAppBridge(envFileOverride) {
  const envFile = envFileOverride || state.activeEnvFile || state.lastProfiles?.selectedEnvFile || '.env';
  let latest = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await delay(1000);
    latest = await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/wa-account-connection`).catch((error) => ({ error: error.message }));
    if (latest?.bridge?.healthReachable) {
      return latest;
    }
  }
  return latest;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renderRuntimeBridge() {
  const bridge = await api('/api/v1/runtime-bridge');
  nodes.content.innerHTML = `
    <div class="grid cols-3">
      ${metric('APP_BASE_URL', bridge.appBaseUrl, 'runtime bridge target')}
      ${metric('Bot Health', bridge.healthReachable ? 'Reachable' : 'Unavailable', '/health')}
      ${metric('Admin Token', bridge.internalAdminToken, 'internal bridge auth')}
    </div>
    ${panel('Bridge Availability', `
      <p>${statusPill(bridge.bridgeActionAvailability, bridge.liveWhatsappActionsAvailable ? 'ok' : 'warn')}</p>
      ${bridge.lastBridgeError ? `<pre>${escapeHtml(JSON.stringify(bridge.lastBridgeError, null, 2))}</pre>` : '<p class="muted">Live WhatsApp runtime actions are available.</p>'}
    `)}
  `;
}

function databaseStatusCard(status) {
  if (status.ok) {
    return '<p><span class="pill ok">Ready</span></p><p class="muted">Database is connected and required operator-console tables are present.</p>';
  }
  const missing = status.missingTables?.length ? `<p><b>Missing tables:</b> ${escapeHtml(status.missingTables.join(', '))}</p>` : '';
  return `
    <p><span class="pill danger">${escapeHtml(status.reason || 'not ready')}</span></p>
    <p>${escapeHtml(status.message || 'Database is not ready.')}</p>
    ${missing}
    <pre>npm run prisma:migrate</pre>
  `;
}

async function renderProfiles() {
  const data = await api('/api/v1/profiles');
  state.lastProfiles = data;
  if (!state.activeEnvFile) {
    state.activeEnvFile = data.selectedEnvFile || data.profiles[0]?.envFile || '.env.docker';
  }
  const active = data.profiles.find((profile) => profile.envFile === state.activeEnvFile) || data.profiles[0];
  nodes.remoteMode.textContent = data.launcher.remoteEnabled ? 'Private remote' : 'Local only';
  nodes.content.innerHTML = `
    <div class="grid cols-2">
      ${panel('Bot Profiles', `<div class="instance-list">${data.profiles.map(profileButton).join('')}</div>`)}
      ${panel('Create Bot Runtime Config', createProfileForm())}
    </div>
    ${active ? panel(`Manage ${escapeHtml(profileDisplayLabel(active))}`, profileNameForm(active) + instanceForm(active)) : ''}
    ${active ? panel('Logs', `<pre>${escapeHtml(active.logs || 'No logs for this session.')}</pre>`) : ''}
  `;
  for (const row of nodes.content.querySelectorAll('[data-env-file]')) {
    row.addEventListener('click', () => {
      state.activeEnvFile = row.dataset.envFile;
      renderProfiles();
    });
  }
  const namesForm = document.getElementById('profileNameForm');
  if (namesForm) {
    namesForm.addEventListener('submit', saveProfileName);
  }
  const form = document.getElementById('settingsForm');
  if (form) {
    form.addEventListener('submit', saveActiveSettings);
  }
  const start = document.getElementById('startBot');
  const stop = document.getElementById('stopBot');
  if (start) start.addEventListener('click', startActiveBot);
  if (stop) stop.addEventListener('click', stopActiveBot);
  const create = document.getElementById('createProfileForm');
  if (create) create.addEventListener('submit', createProfile);
}

async function renderRemoteAccess() {
  const data = await api('/api/v1/platform-settings/remote-access');
  nodes.remoteMode.textContent = data.effective.remoteEnabled ? 'Private remote' : 'Local only';
  const restart = data.restartRequired
    ? panel('Restart Required', '<p class="muted">Saved Bootstrap & Recovery settings differ from the running container. Restart the operator-console service to apply host, port, origin, or auth changes.</p>')
    : '';
  nodes.content.innerHTML = `
    ${restart}
    <div class="grid cols-2">
      ${panel('Running Access', remoteAccessSummary(data.effective))}
      ${panel('Recovery Console Bootstrap', remoteAccessForm(data.saved))}
    </div>
    ${panel('Effective Allowed Origins', simpleTable(data.saved.effectiveAllowedOrigins.map((origin) => ({ origin })), ['origin']))}
  `;
  document.getElementById('remoteAccessForm').addEventListener('submit', saveRemoteAccess);
}

async function renderTailscaleAccess() {
  const data = await api('/api/v1/platform-settings/tailscale-access');
  if (data.publicOrigin || data.url) {
    nodes.remoteMode.textContent = 'Private remote';
  }
  nodes.content.innerHTML = tailscaleAccessBody(data);
  wireTailscaleAccessControls();
}

function tailscaleAccessBody(data) {
  if (data?.error) {
    return `<p class="warning">${escapeHtml(data.error)}</p>`;
  }
  const url = data.url || data.publicOrigin || '';
  const loginUrl = data.loginUrl || '';
  return `
    <div class="grid cols-3">
      ${metric('Sidecar', data.running ? 'Running' : 'Stopped', data.available ? data.serviceName : 'not available')}
      ${metric('Tailscale', data.loggedIn ? 'Logged in' : 'Needs login', data.tailscaleIp || data.dnsName || 'no node')}
      ${metric('Serve', data.serving ? 'Active' : 'Inactive', url || 'no URL')}
    </div>
    ${panel('Connection', `
      <p>
        ${statusPill(data.available ? 'compose service present' : 'compose service missing', data.available ? 'ok' : 'danger')}
        ${statusPill(data.running ? 'sidecar running' : 'sidecar stopped', data.running ? 'ok' : 'warn')}
        ${statusPill(data.loggedIn ? 'tailnet approved' : 'login required', data.loggedIn ? 'ok' : 'warn')}
        ${statusPill(data.serving ? 'serve active' : 'serve inactive', data.serving ? 'ok' : 'warn')}
      </p>
      ${data.message ? `<p class="muted">${escapeHtml(data.message)}</p>` : ''}
      ${data.lastError ? `<p class="warning">${escapeHtml(data.lastError)}</p>` : ''}
      ${url ? `<p><a class="button-link primary" href="${escapeAttr(url)}" target="_blank" rel="noreferrer">Open Tailnet URL</a></p>` : ''}
      ${loginUrl ? `<p><a class="button-link" href="${escapeAttr(loginUrl)}" target="_blank" rel="noreferrer">Open Tailscale Login</a></p>` : ''}
      <label class="check span-2"><input id="tailscaleStartOnBoot" type="checkbox" ${data.startOnBoot ? 'checked' : ''} ${data.available ? '' : 'disabled'}>Start Tailscale when operator console starts</label>
      <div class="actions">
        <button id="tailscaleConnect" type="button" class="primary" ${data.available ? '' : 'disabled'}>Connect with Tailscale</button>
        <button id="tailscaleDisconnect" type="button" class="danger" ${data.running ? '' : 'disabled'}>Disconnect</button>
        ${url ? `<button id="tailscaleCopyUrl" type="button" data-url="${escapeAttr(url)}">Copy URL</button>` : ''}
      </div>
    `)}
    ${panel('Details', simpleTable([
      { field: 'Service', value: data.serviceName },
      { field: 'Mode', value: data.mode },
      { field: 'DNS name', value: data.dnsName || '' },
      { field: 'Tailscale IP', value: data.tailscaleIp || '' },
      { field: 'Start on boot', value: data.startOnBoot ? 'enabled' : 'disabled' },
      { field: 'Public origin', value: data.publicOrigin || '' }
    ], ['field', 'value']))}
    ${panel('Sidecar Logs', `<pre class="compact-pre">${escapeHtml(data.logs || 'No Tailscale sidecar logs yet.')}</pre>`)}
  `;
}

function wireTailscaleAccessControls() {
  document.getElementById('tailscaleConnect')?.addEventListener('click', connectTailscaleAccess);
  document.getElementById('tailscaleDisconnect')?.addEventListener('click', disconnectTailscaleAccess);
  document.getElementById('tailscaleCopyUrl')?.addEventListener('click', copyTailscaleUrl);
  document.getElementById('tailscaleStartOnBoot')?.addEventListener('change', saveTailscaleStartOnBoot);
}

async function renderGroupsScopes() {
  const [groups, scopes, tree, permissions, archivePolicyState, pluginStore, languageData] = await Promise.all([
    api('/api/v1/groups'),
    api('/api/v1/scopes'),
    api('/api/v1/scopes/tree'),
    api('/api/v1/permissions').catch(() => ({ roles: [] })),
    api('/api/v1/chat/archive-policy').catch(() => ({ policy: null })),
    api('/api/v1/plugin-store').catch(() => ({ plugins: [] })),
    api('/api/v1/language-packs/control-panel').catch((error) => ({ error: error.message }))
  ]);
  state.lastScopes = scopes || [];
  state.lastGroups = groups.groups || [];
  state.lastChatArchivePolicy = archivePolicyState.policy || null;
  const currentScopeId = selectCurrentGroupsScope(scopes || []);
  nodes.content.innerHTML = `
    ${panel('Groups', renderCurrentScopeGroupInventory(groups, scopes || [], currentScopeId))}
    ${panel('Scope Inventory', scopeInventory(scopes))}
    ${panel('Scope Lifecycle', `${scopeCreateForm()}${scopeDeleteForm(scopes)}`)}
    ${panel('Scope Cards', renderScopeCards(scopes, permissions.roles || [], state.lastChatArchivePolicy, pluginStore, languageData))}
    ${panel('Scope Tree', renderScopeTree(tree?.roots || []))}
  `;
  wireCurrentScopeGroupInventory();
  document.getElementById('scopeCreateForm')?.addEventListener('submit', createScope);
  document.getElementById('scopeDeleteForm')?.addEventListener('submit', deleteScope);
  wireScopeCardControls();
}

async function renderScopes() {
  const [scopes, tree] = await Promise.all([api('/api/v1/scopes'), api('/api/v1/scopes/tree')]);
  nodes.content.innerHTML = `
    ${panel('Scope Inventory', scopeInventory(scopes))}
    ${panel('Scope Tree', renderScopeTree(tree?.roots || []))}
    ${panel('Scope Details', renderScopeDumpDetails(scopes))}
    ${panel('Delete Scope', scopeDeleteForm(scopes))}
  `;
  document.getElementById('scopeDeleteForm')?.addEventListener('submit', deleteScope);
}

async function renderPlugins() {
  await renderPluginManagement();
}

async function renderPluginCatalog() {
  const data = await api('/api/v1/plugin-store');
  await refreshPluginNavPages(data);
  nodes.content.innerHTML = `
    ${pluginStoreHeader(data, 'WABS')}
    ${renderPluginRegistries(data)}
    ${renderPluginDiscover(data)}
    ${renderPluginAdvanced(data)}
  `;
  wirePluginStore(data, []);
}

async function renderPluginManagement() {
  const [data, scopes] = await Promise.all([
    api('/api/v1/plugin-store'),
    api('/api/v1/scopes').catch(() => [])
  ]);
  await refreshPluginNavPages(data);
  const pluginId = activePluginManagementId();
  if (pluginId) {
    await renderPluginManagementDetail(data, scopes, pluginId);
    return;
  }
  nodes.content.innerHTML = `
    ${pluginStoreHeader(data, 'Downloaded Plugins')}
    ${renderInstalledPlugins(data)}
  `;
  wirePluginStore(data, scopes);
}

async function renderPluginSettings() {
  await renderPluginManagement();
}

function pluginStoreHeader(data, title = 'Plugin Catalog') {
  const failed = (data.registries || []).filter((registry) => registry.enabled && !registry.ok);
  const skipped = data.skippedRuntimePlugins?.length
    ? `<p class="muted">Skipped runtime plugins: ${escapeHtml(data.skippedRuntimePlugins.map((entry) => `${entry.pluginId}: ${entry.reason}`).join('; '))}</p>`
    : '';
  return panel(title, `
    <div class="plugin-policy">
      <span class="pill ${data.policy.allowLocalDev ? 'warn' : ''}">Local dev ${data.policy.allowLocalDev ? 'allowed' : 'off'}</span>
      <span class="pill warn">Unverified warns before proceed</span>
      <span class="pill">${escapeHtml(data.policy.trustedKeyCount)} trusted keys</span>
    </div>
    ${failed.length ? `<p class="warning">Some registries failed: ${escapeHtml(failed.map((registry) => registry.name || registry.url).join(', '))}</p>` : ''}
    ${skipped}
  `);
}

function pluginTabButton(id, label) {
  return `<button type="button" class="tab-button ${state.pluginTab === id ? 'active' : ''}" data-plugin-tab="${id}">${escapeHtml(label)}</button>`;
}

function renderPluginStorePane(data, scopes) {
  if (state.pluginTab === 'installed') return renderInstalledPlugins(data);
  if (state.pluginTab === 'scopes') return renderPluginScopes(data, scopes);
  if (state.pluginTab === 'registries') return renderPluginRegistries(data);
  if (state.pluginTab === 'advanced') return renderPluginAdvanced(data);
  return renderPluginDiscover(data);
}

async function renderPluginManagementDetail(data, scopes, pluginId) {
  const plugin = (data.plugins || []).find((candidate) => candidate.pluginId === pluginId);
  const detail = await api(`/api/v1/plugin-store/${encodeURIComponent(pluginId)}`).catch(() => null);
  const selectedScopeId = selectPluginSettingsScope(scopes);
  const controls = selectedScopeId
    ? await api(`/api/v1/operator-console/controls?scopeId=${encodeURIComponent(selectedScopeId)}`).catch(() => ({ controls: [] }))
    : { controls: [] };
  const scopedControls = (controls.controls || []).filter((entry) =>
    entry.descriptor?.storage?.kind === 'plugin-scope-config' &&
    entry.descriptor.storage.pluginId === pluginId
  );
  const instance = (data.instances || []).find((candidate) =>
    candidate.pluginId === pluginId && candidate.scopeId === selectedScopeId
  );
  const eventsCalendar = pluginId === 'official.events' && selectedScopeId
    ? await api(`/api/v1/plugins/official.events/calendar/${encodeURIComponent(selectedScopeId)}`).catch((error) => ({ error: error.message }))
    : null;
  const name = pluginDisplayName(plugin || detail?.plugin);
  nodes.title.textContent = name;
  nodes.subtitle.textContent = plugin ? `Installed plugin management for ${plugin.pluginId}.` : `Plugin ${pluginId} is not installed.`;
  nodes.content.innerHTML = `
    ${panel('Package', plugin ? pluginPackageManagement(plugin) : `<p class="warning">Plugin ${escapeHtml(pluginId)} is not installed.</p>`)}
    ${panel('Scopes', pluginScopeManagement(plugin, data, scopes, detail))}
    ${panel('Settings', `
      ${pluginSettingsScopePicker(scopes, selectedScopeId)}
      ${renderOfficialEventsSettings(pluginId, selectedScopeId, instance?.configJson, eventsCalendar)}
      ${scopedControls.length
        ? controlSection(scopedControls, { scopeId: selectedScopeId })
        : pluginSettingsJsonForm(pluginId, selectedScopeId, instance?.configJson)}
    `)}
    ${panel('Safety', pluginSafetySummary(plugin, detail))}
    ${panel('Health', pluginHealthSummary(plugin, detail))}
  `;
  document.getElementById('pluginSettingsScope')?.addEventListener('change', (event) => {
    state.pluginSettingsScopeId = event.currentTarget.value;
    void renderPluginManagement();
  });
  wirePluginStore(data, scopes);
  wireOfficialEventsSettings();
  wireControlForms();
  wirePluginSettingsJsonForm();
}

function renderOfficialEventsSettings(pluginId, scopeId, configJson, calendar) {
  if (pluginId !== 'official.events' || !scopeId) return '';
  const config = normalizeRecord(configJson);
  const profiles = Array.isArray(config.eventProfiles) ? config.eventProfiles : [];
  return `
    <section class="events-settings-surface" data-events-settings data-scope-id="${escapeAttr(scopeId)}">
      <div class="events-calendar-tools">
        <div>
          <h3>Calendar Subscription</h3>
          <p class="muted">Tokenized scoped .ics feed for closed events.</p>
        </div>
        <label class="span-2">Subscription URL
          <input readonly data-events-calendar-url value="${escapeAttr(calendar?.url || '')}" placeholder="${calendar?.error ? escapeAttr(calendar.error) : 'Generate a token to create a subscription URL'}">
        </label>
        <div class="actions">
          <button type="button" data-events-calendar-rotate>${calendar?.tokenConfigured ? 'Rotate Token' : 'Generate Token'}</button>
        </div>
      </div>
      <div class="events-profile-toolbar">
        <div>
          <h3>Event Profiles</h3>
          <p class="muted">Profiles define prompts, poll text, attendee options, calendar data, and lifecycle offsets.</p>
        </div>
        <button type="button" data-events-profile-add>Add Profile</button>
      </div>
      <div class="events-profile-list">
        ${profiles.length ? profiles.map((profile, index) => renderEventsProfile(profile, index)).join('') : '<p class="muted">No profiles configured.</p>'}
      </div>
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <span class="control-save-status muted span-all" aria-live="polite">Auto-save on blur/change</span>
    </section>
  `;
}

function renderEventsProfile(profile, index) {
  const normalized = normalizeEventsProfile(profile);
  return `
    <section class="events-profile" data-events-profile data-profile-index="${index}">
      <div class="events-profile-header">
        <div>
          <h4>${escapeHtml(normalized.label || normalized.id || `Profile ${index + 1}`)}</h4>
          <p class="muted">${escapeHtml(normalized.id || 'new-profile')}</p>
        </div>
        <button type="button" class="danger" data-events-profile-remove>Remove</button>
      </div>
      <div class="events-profile-grid">
        <label>ID<input data-events-profile-field="id" value="${escapeAttr(normalized.id)}"></label>
        <label>Label<input data-events-profile-field="label" value="${escapeAttr(normalized.label)}"></label>
        <label>Permission<input data-events-profile-field="permission" value="${escapeAttr(normalized.permission || '')}" placeholder="events.create.profile"></label>
        ${renderEventsQuestionSelect(normalized, 'startsAtQuestionKey', 'Start time question', normalized.startsAtQuestionKey, { type: 'datetime' })}
        ${renderEventsTemplateBuilder(normalized, 'poll.titleTemplate', 'Poll title template', normalized.poll.titleTemplate)}
        <label class="check"><input type="checkbox" data-events-profile-field="poll.allowMultipleAnswers" ${normalized.poll.allowMultipleAnswers ? 'checked' : ''}>Multiple answers</label>
        <label>Close hours before<input type="number" min="0" data-events-profile-field="poll.closeOffsetHoursBeforeStart" value="${escapeAttr(normalized.poll.closeOffsetHoursBeforeStart)}"></label>
        ${renderEventsTemplateBuilder(normalized, 'group.titleTemplate', 'Group title template', normalized.group.titleTemplate)}
        <label>Cleanup hours after<input type="number" min="0" data-events-profile-field="group.cleanupOffsetHoursAfterStart" value="${escapeAttr(normalized.group.cleanupOffsetHoursAfterStart)}"></label>
        <label>Calendar duration minutes<input type="number" min="1" data-events-profile-field="calendar.durationMinutes" value="${escapeAttr(normalized.calendar.durationMinutes)}"></label>
        ${renderEventsQuestionSelect(normalized, 'calendar.locationQuestionKey', 'Calendar location question', normalized.calendar.locationQuestionKey, { allowEmpty: true, emptyLabel: 'No calendar location' })}
        ${renderEventsTemplateBuilder(normalized, 'calendar.descriptionTemplate', 'Calendar description template', normalized.calendar.descriptionTemplate || '', { optional: true })}
      </div>
      <div class="events-subtable" data-events-questions>
        <div class="events-subtable-head">
          <b>Questions</b>
          <button type="button" data-events-question-add>Add Question</button>
        </div>
        ${normalized.questions.map((question, questionIndex) => renderEventsQuestion(question, questionIndex)).join('')}
      </div>
      <div class="events-subtable" data-events-options>
        <div class="events-subtable-head">
          <b>Poll Options</b>
          <button type="button" data-events-option-add>Add Option</button>
        </div>
        ${normalized.poll.options.map((option, optionIndex) => renderEventsOption(option, optionIndex)).join('')}
      </div>
    </section>
  `;
}

function renderEventsQuestion(question, index) {
  const key = eventVariableKey(question.key || `question${index + 1}`);
  const prompt = question.prompt || key;
  return `
    <div class="events-subrow events-question-card" data-events-question data-question-index="${index}">
      <div class="events-question-variable">
        <span class="muted">Variable</span>
        ${renderEventsVariableBadge({ token: key, label: prompt }, 'events-question-token')}
        <input type="hidden" data-events-question-field="key" data-events-question-key value="${escapeAttr(key)}">
      </div>
      <label>Prompt<input data-events-question-field="prompt" value="${escapeAttr(question.prompt || '')}"></label>
      <label>Type<select data-events-question-field="type">
        <option value="text" ${question.type !== 'datetime' ? 'selected' : ''}>Text</option>
        <option value="datetime" ${question.type === 'datetime' ? 'selected' : ''}>Date/time</option>
      </select></label>
      <label class="check"><input type="checkbox" data-events-question-field="required" ${question.required !== false ? 'checked' : ''}>Required</label>
      <button type="button" class="danger" data-events-question-remove>Remove</button>
    </div>
  `;
}

const EVENTS_TEMPLATE_PROFILE_VARIABLES = [
  { token: 'profileId', label: 'Profile ID' },
  { token: 'profileLabel', label: 'Profile label' },
  { token: 'creatorDisplayName', label: 'Creator display name' }
];

const EVENTS_TEMPLATE_DATE_VARIABLES = [
  { token: 'weekday', label: 'Weekday' },
  { token: 'dd', label: 'Day' },
  { token: 'mm', label: 'Month' },
  { token: 'yy', label: '2-digit year' },
  { token: 'yyyy', label: '4-digit year' },
  { token: 'hour', label: 'Hour' },
  { token: 'minute', label: 'Minute' }
];

function renderEventsQuestionSelect(profile, path, label, selected, options = {}) {
  const questions = profile.questions.filter((question) => !options.type || question.type === options.type);
  const selectedValue = questions.some((question) => question.key === selected) ? selected : (options.allowEmpty ? '' : questions[0]?.key || '');
  return `
    <label>${escapeHtml(label)}<select data-events-profile-field="${escapeAttr(path)}" data-events-question-select="${escapeAttr(path)}" data-events-question-select-type="${escapeAttr(options.type || '')}" data-events-question-select-empty="${options.allowEmpty ? 'true' : 'false'}" data-events-question-select-empty-label="${escapeAttr(options.emptyLabel || 'None')}">
      ${options.allowEmpty ? `<option value="" ${selectedValue ? '' : 'selected'}>${escapeHtml(options.emptyLabel || 'None')}</option>` : ''}
      ${questions.length
        ? questions.map((question) => `<option value="${escapeAttr(question.key)}" ${question.key === selectedValue ? 'selected' : ''}>${escapeHtml(question.prompt || question.key)} (${escapeHtml(question.key)})</option>`).join('')
        : `<option value="" selected>${options.type === 'datetime' ? 'Add a date/time question' : 'No questions available'}</option>`}
    </select></label>
  `;
}

function renderEventsTemplateBuilder(profile, path, label, template, options = {}) {
  const variableMap = eventsTemplateVariableMap(profile);
  const segments = parseEventsTemplateSegments(template);
  return `
    <div class="events-template-builder span-2" data-events-template-builder data-events-template-field="${escapeAttr(path)}" data-events-template-optional="${options.optional ? 'true' : 'false'}">
      <div class="events-template-head">
        <b>${escapeHtml(label)}</b>
        <button type="button" data-events-template-text-add>Add Text</button>
      </div>
      <div class="events-template-palette" data-events-template-palette>
        ${renderEventsTemplatePalette(profile)}
      </div>
      <div class="events-template-segments" data-events-template-segments>
        ${segments.length ? segments.map((segment) => renderEventsTemplateSegment(segment, variableMap)).join('') : '<span class="muted" data-events-template-empty>No template parts.</span>'}
      </div>
      <input type="hidden" data-events-profile-field="${escapeAttr(path)}" value="${escapeAttr(template)}">
    </div>
  `;
}

function renderEventsTemplatePalette(profile) {
  const variables = eventsTemplateVariables(profile);
  return variables.map((variable) => renderEventsVariableBadge(variable)).join('');
}

function renderEventsTemplateSegment(segment, variableMap) {
  if (segment.type === 'token') {
    const variable = variableMap.get(segment.token);
    return `
      <div class="events-template-segment token ${variable ? '' : 'invalid'}" draggable="true" data-events-template-segment data-segment-type="token" data-events-template-token="${escapeAttr(segment.token)}">
        <span class="events-template-token">${escapeHtml(`{${segment.token}}`)}</span>
        <span class="muted">${escapeHtml(variable?.label || 'Unknown variable')}</span>
        <button type="button" class="danger" data-events-template-segment-remove>Remove</button>
      </div>
    `;
  }
  return `
    <div class="events-template-segment text" draggable="true" data-events-template-segment data-segment-type="text">
      <input data-events-template-text aria-label="Template text" value="${escapeAttr(sanitizeEventsTemplateText(segment.text))}">
      <button type="button" class="danger" data-events-template-segment-remove>Remove</button>
    </div>
  `;
}

function renderEventsVariableBadge(variable, extraClass = '') {
  return `
    <button type="button" class="events-template-token-source ${escapeAttr(extraClass)}" draggable="true" data-events-template-token-source data-events-template-token="${escapeAttr(variable.token)}" title="${escapeAttr(variable.label)}">
      <span>${escapeHtml(`{${variable.token}}`)}</span>
      <small>${escapeHtml(variable.label)}</small>
    </button>
  `;
}

function eventsTemplateVariables(profile) {
  const questionVariables = profile.questions
    .filter((question) => question.key)
    .map((question) => ({ token: question.key, label: question.prompt || question.key }));
  return [
    ...questionVariables,
    ...EVENTS_TEMPLATE_PROFILE_VARIABLES,
    ...EVENTS_TEMPLATE_DATE_VARIABLES
  ];
}

function eventsTemplateVariableMap(profile) {
  return new Map(eventsTemplateVariables(profile).map((variable) => [variable.token, variable]));
}

function parseEventsTemplateSegments(template) {
  const value = String(template || '');
  const segments = [];
  const pattern = /\{([A-Za-z][A-Za-z0-9_-]*)\}/g;
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > cursor) {
      segments.push({ type: 'text', text: value.slice(cursor, match.index) });
    }
    segments.push({ type: 'token', token: match[1] });
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) {
    segments.push({ type: 'text', text: value.slice(cursor) });
  }
  return segments.filter((segment) => segment.type === 'token' || segment.text.length > 0);
}

function sanitizeEventsTemplateText(value) {
  return String(value || '').replace(/[{}]/g, '');
}

function renderEventsOption(option, index) {
  return `
    <div class="events-subrow" data-events-option data-option-index="${index}">
      <label>ID<input data-events-option-field="id" value="${escapeAttr(option.id || '')}"></label>
      <label class="span-2">Label<input data-events-option-field="label" value="${escapeAttr(option.label || '')}"></label>
      <label class="check"><input type="checkbox" data-events-option-field="countsAsAttendee" ${option.countsAsAttendee ? 'checked' : ''}>Attendee</label>
      <button type="button" class="danger" data-events-option-remove>Remove</button>
    </div>
  `;
}

function normalizeEventsProfile(profile) {
  const value = normalizeRecord(profile);
  const poll = normalizeRecord(value.poll);
  const group = normalizeRecord(value.group);
  const calendar = normalizeRecord(value.calendar);
  const questions = Array.isArray(value.questions) && value.questions.length
    ? normalizeEventsQuestions(value.questions)
    : [defaultEventsQuestion()];
  const configuredStartsAt = eventVariableKey(value.startsAtQuestionKey || 'startsAt');
  const startsAtQuestionKey = questions.some((question) => question.key === configuredStartsAt && question.type === 'datetime')
    ? configuredStartsAt
    : questions.find((question) => question.type === 'datetime')?.key || configuredStartsAt;
  const configuredLocationKey = calendar.locationQuestionKey ? eventVariableKey(calendar.locationQuestionKey) : '';
  const locationQuestionKey = questions.some((question) => question.key === configuredLocationKey) ? configuredLocationKey : '';
  return {
    id: String(value.id || ''),
    label: String(value.label || ''),
    permission: value.permission ? String(value.permission) : '',
    startsAtQuestionKey,
    questions,
    poll: {
      titleTemplate: String(poll.titleTemplate || ''),
      allowMultipleAnswers: Boolean(poll.allowMultipleAnswers),
      closeOffsetHoursBeforeStart: Number.isFinite(Number(poll.closeOffsetHoursBeforeStart)) ? Number(poll.closeOffsetHoursBeforeStart) : 8,
      options: Array.isArray(poll.options) && poll.options.length ? poll.options.map((option) => ({
        id: String(normalizeRecord(option).id || ''),
        label: String(normalizeRecord(option).label || ''),
        countsAsAttendee: Boolean(normalizeRecord(option).countsAsAttendee)
      })) : [defaultEventsOption()]
    },
    group: {
      titleTemplate: String(group.titleTemplate || ''),
      cleanupOffsetHoursAfterStart: Number.isFinite(Number(group.cleanupOffsetHoursAfterStart)) ? Number(group.cleanupOffsetHoursAfterStart) : 48
    },
    calendar: {
      durationMinutes: Number.isFinite(Number(calendar.durationMinutes)) ? Number(calendar.durationMinutes) : 240,
      locationQuestionKey,
      descriptionTemplate: calendar.descriptionTemplate ? String(calendar.descriptionTemplate) : ''
    }
  };
}

function normalizeEventsQuestions(questions) {
  const used = new Set();
  return questions.map((question, index) => {
    const record = normalizeRecord(question);
    const key = uniqueEventVariableKey(eventVariableKey(record.key || record.prompt || `question${index + 1}`), used);
    return {
      key,
      prompt: String(record.prompt || ''),
      type: record.type === 'datetime' ? 'datetime' : 'text',
      required: record.required !== false
    };
  });
}

function eventVariableKey(value) {
  const normalized = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^[^A-Za-z]+/, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!normalized) return 'question';
  return /^[A-Za-z]/.test(normalized) ? normalized : `q${normalized}`;
}

function uniqueEventVariableKey(base, used) {
  let candidate = base || 'question';
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function wireOfficialEventsSettings() {
  const root = nodes.content.querySelector('[data-events-settings]');
  if (!root) return;
  if (root.dataset.eventsWired === 'true') return;
  root.dataset.eventsWired = 'true';
  root.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.matches('[data-events-calendar-rotate]')) {
      if (root.querySelector('[data-events-calendar-url]')?.value && !confirm('Rotate the calendar token? Existing calendar subscriptions will stop working.')) return;
      await rotateOfficialEventsCalendarToken(root);
      return;
    }
    if (button.matches('[data-events-profile-add]')) {
      addOfficialEventsProfile(root);
      await saveOfficialEventsProfiles(root);
      return;
    }
    if (button.matches('[data-events-template-text-add]')) {
      const builder = button.closest('[data-events-template-builder]');
      builder?.querySelector('[data-events-template-segments]')?.insertAdjacentHTML('beforeend', renderEventsTemplateSegment({ type: 'text', text: '' }, new Map()));
      refreshEventsTemplateBuilder(builder);
      return;
    }
    if (button.matches('[data-events-template-segment-remove]')) {
      const builder = button.closest('[data-events-template-builder]');
      button.closest('[data-events-template-segment]')?.remove();
      refreshEventsTemplateBuilder(builder);
      await saveOfficialEventsProfiles(root);
      return;
    }
    if (button.matches('[data-events-profile-remove], [data-events-option-remove]')) {
      button.closest('[data-events-profile], [data-events-question], [data-events-option]')?.remove();
      await saveOfficialEventsProfiles(root);
      return;
    }
    if (button.matches('[data-events-question-remove]')) {
      const profile = button.closest('[data-events-profile]');
      button.closest('[data-events-question]')?.remove();
      refreshEventsProfileReferences(profile);
      await saveOfficialEventsProfiles(root);
      return;
    }
    if (button.matches('[data-events-question-add]')) {
      const profile = button.closest('[data-events-profile]');
      profile?.querySelector('[data-events-questions]')?.insertAdjacentHTML('beforeend', renderEventsQuestion(defaultEventsQuestion(profile), profile.querySelectorAll('[data-events-question]').length));
      refreshEventsProfileReferences(profile);
      await saveOfficialEventsProfiles(root);
      return;
    }
    if (button.matches('[data-events-option-add]')) {
      const profile = button.closest('[data-events-profile]');
      profile?.querySelector('[data-events-options]')?.insertAdjacentHTML('beforeend', renderEventsOption(defaultEventsOption(), profile.querySelectorAll('[data-events-option]').length));
      await saveOfficialEventsProfiles(root);
    }
  });
  root.addEventListener('input', (event) => {
    if (event.target.matches('[data-events-template-text]')) {
      const sanitized = sanitizeEventsTemplateText(event.target.value);
      if (sanitized !== event.target.value) {
        event.target.value = sanitized;
      }
      refreshEventsTemplateBuilder(event.target.closest('[data-events-template-builder]'));
    }
  });
  root.addEventListener('change', (event) => {
    if (event.target.closest('[data-events-profile]') && event.target.matches('input[type="checkbox"], select')) {
      if (event.target.matches('[data-events-question-field="type"]')) {
        refreshEventsProfileReferences(event.target.closest('[data-events-profile]'));
      }
      void saveOfficialEventsProfiles(root);
    }
  });
  root.addEventListener('focusout', (event) => {
    if (event.target.closest('[data-events-profile]') && event.target.matches('input:not([type="checkbox"])')) {
      if (event.target.matches('[data-events-question-field="prompt"]')) {
        refreshEventsProfileReferences(event.target.closest('[data-events-profile]'));
      }
      if (event.target.matches('[data-events-template-text]')) {
        refreshEventsTemplateBuilder(event.target.closest('[data-events-template-builder]'));
      }
      void saveOfficialEventsProfiles(root);
    }
  });
  root.addEventListener('dragstart', (event) => {
    const sourceToken = event.target.closest('[data-events-template-token-source]');
    if (sourceToken) {
      if (!event.dataTransfer) return;
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData('application/x-events-token', sourceToken.dataset.eventsTemplateToken || '');
      return;
    }
    const segment = event.target.closest('[data-events-template-segment]');
    if (segment) {
      if (!event.dataTransfer) return;
      root._eventsDraggedTemplateSegment = segment;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-events-segment', 'move');
    }
  });
  root.addEventListener('dragend', () => {
    delete root._eventsDraggedTemplateSegment;
    root.querySelectorAll('.drag-over').forEach((node) => node.classList.remove('drag-over'));
  });
  root.addEventListener('dragover', (event) => {
    const builder = event.target.closest('[data-events-template-builder]');
    if (!builder) return;
    const types = Array.from(event.dataTransfer?.types || []);
    if (!types.includes('application/x-events-token') && !types.includes('application/x-events-segment')) return;
    event.preventDefault();
    const target = event.target.closest('[data-events-template-segment], [data-events-template-segments]');
    root.querySelectorAll('.drag-over').forEach((node) => node.classList.remove('drag-over'));
    target?.classList.add('drag-over');
  });
  root.addEventListener('drop', (event) => {
    const builder = event.target.closest('[data-events-template-builder]');
    if (!builder) return;
    const segments = builder.querySelector('[data-events-template-segments]');
    if (!segments) return;
    event.preventDefault();
    const targetSegment = event.target.closest('[data-events-template-segment]');
    const token = event.dataTransfer?.getData('application/x-events-token') || '';
    if (token) {
      const profile = builder.closest('[data-events-profile]');
      const variableMap = eventsTemplateVariableMap(readOfficialEventsProfile(profile));
      if (!variableMap.has(token)) return;
      const html = renderEventsTemplateSegment({ type: 'token', token }, variableMap);
      targetSegment ? targetSegment.insertAdjacentHTML('beforebegin', html) : segments.insertAdjacentHTML('beforeend', html);
      refreshEventsTemplateBuilder(builder);
      void saveOfficialEventsProfiles(root);
      return;
    }
    const dragged = root._eventsDraggedTemplateSegment;
    if (dragged && dragged.closest('[data-events-template-builder]') === builder && dragged !== targetSegment) {
      targetSegment ? segments.insertBefore(dragged, targetSegment) : segments.append(dragged);
      refreshEventsTemplateBuilder(builder);
      void saveOfficialEventsProfiles(root);
    }
  });
}

function addOfficialEventsProfile(root) {
  const list = root.querySelector('.events-profile-list');
  if (!list) return;
  const placeholder = list.querySelector('p.muted');
  if (placeholder) placeholder.remove();
  list.insertAdjacentHTML('beforeend', renderEventsProfile(defaultEventsProfile(), list.querySelectorAll('[data-events-profile]').length));
}

async function rotateOfficialEventsCalendarToken(root) {
  const status = root.querySelector('.control-save-status');
  if (status) status.textContent = 'Generating token...';
  try {
    const result = await api(`/api/v1/plugins/official.events/calendar/${encodeURIComponent(root.dataset.scopeId)}/token`, { method: 'POST', body: {} });
    const input = root.querySelector('[data-events-calendar-url]');
    if (input) input.value = result.url || '';
    if (status) status.textContent = 'Token saved';
    toast('Calendar token saved.');
  } catch (error) {
    setOfficialEventsStatus(root, error.message, 'danger');
  }
}

async function saveOfficialEventsProfiles(root) {
  const profiles = readOfficialEventsProfiles(root);
  setOfficialEventsStatus(root, 'Saving...');
  try {
    await api('/api/v1/operator-console/controls/plugin.official.events.eventProfiles', {
      method: 'PATCH',
      body: {
        scopeId: root.dataset.scopeId,
        value: profiles
      }
    });
    setOfficialEventsStatus(root, 'Saved');
  } catch (error) {
    setOfficialEventsStatus(root, error.message, 'danger');
  }
}

function readOfficialEventsProfiles(root) {
  root.querySelectorAll('[data-events-template-builder]').forEach((builder) => refreshEventsTemplateBuilder(builder));
  return [...root.querySelectorAll('[data-events-profile]')].map((profile) => readOfficialEventsProfile(profile));
}

function readOfficialEventsProfile(profile) {
  if (!profile) return defaultEventsProfile();
  profile.querySelectorAll('[data-events-template-builder]').forEach((builder) => refreshEventsTemplateBuilder(builder));
  const field = (name) => profile.querySelector(`[data-events-profile-field="${name}"]`);
  const text = (name) => field(name)?.value?.trim() || '';
  const number = (name, fallback) => {
    const value = Number(field(name)?.value);
    return Number.isFinite(value) ? value : fallback;
  };
  return stripEmpty({
    id: text('id'),
    label: text('label'),
    permission: text('permission'),
    startsAtQuestionKey: text('startsAtQuestionKey') || 'startsAt',
    questions: [...profile.querySelectorAll('[data-events-question]')].map((row) => ({
      key: row.querySelector('[data-events-question-field="key"]')?.value?.trim() || '',
      prompt: row.querySelector('[data-events-question-field="prompt"]')?.value?.trim() || '',
      type: row.querySelector('[data-events-question-field="type"]')?.value || 'text',
      required: Boolean(row.querySelector('[data-events-question-field="required"]')?.checked)
    })),
    poll: {
      titleTemplate: text('poll.titleTemplate'),
      options: [...profile.querySelectorAll('[data-events-option]')].map((row) => ({
        id: row.querySelector('[data-events-option-field="id"]')?.value?.trim() || '',
        label: row.querySelector('[data-events-option-field="label"]')?.value?.trim() || '',
        countsAsAttendee: Boolean(row.querySelector('[data-events-option-field="countsAsAttendee"]')?.checked)
      })),
      allowMultipleAnswers: Boolean(field('poll.allowMultipleAnswers')?.checked),
      closeOffsetHoursBeforeStart: number('poll.closeOffsetHoursBeforeStart', 8)
    },
    group: {
      titleTemplate: text('group.titleTemplate'),
      cleanupOffsetHoursAfterStart: number('group.cleanupOffsetHoursAfterStart', 48)
    },
    calendar: stripEmpty({
      durationMinutes: number('calendar.durationMinutes', 240),
      locationQuestionKey: text('calendar.locationQuestionKey'),
      descriptionTemplate: text('calendar.descriptionTemplate')
    })
  });
}

function refreshEventsProfileReferences(profile) {
  if (!profile) return;
  const normalized = normalizeEventsProfile(readOfficialEventsProfile(profile));
  const rows = [...profile.querySelectorAll('[data-events-question]')];
  rows.forEach((row, index) => {
    const question = normalized.questions[index];
    if (!question) return;
    const holder = row.querySelector('.events-question-variable');
    if (holder) {
      holder.innerHTML = `
        <span class="muted">Variable</span>
        ${renderEventsVariableBadge({ token: question.key, label: question.prompt || question.key }, 'events-question-token')}
        <input type="hidden" data-events-question-field="key" data-events-question-key value="${escapeAttr(question.key)}">
      `;
    }
  });
  [...profile.querySelectorAll('[data-events-question-select]')].forEach((select) => {
    const path = select.dataset.eventsQuestionSelect || '';
    const label = select.closest('label');
    if (!label) return;
    if (path === 'startsAtQuestionKey') {
      label.outerHTML = renderEventsQuestionSelect(normalized, path, 'Start time question', normalized.startsAtQuestionKey, { type: 'datetime' });
    }
    if (path === 'calendar.locationQuestionKey') {
      label.outerHTML = renderEventsQuestionSelect(normalized, path, 'Calendar location question', normalized.calendar.locationQuestionKey, { allowEmpty: true, emptyLabel: 'No calendar location' });
    }
  });
  const variableMap = eventsTemplateVariableMap(normalized);
  profile.querySelectorAll('[data-events-template-builder]').forEach((builder) => {
    const palette = builder.querySelector('[data-events-template-palette]');
    if (palette) palette.innerHTML = renderEventsTemplatePalette(normalized);
    builder.querySelectorAll('[data-events-template-segment][data-segment-type="token"]').forEach((segment) => {
      const token = segment.dataset.eventsTemplateToken || '';
      const variable = variableMap.get(token);
      if (!variable) {
        segment.remove();
        return;
      }
      segment.classList.remove('invalid');
      const label = segment.querySelector('.muted');
      if (label) label.textContent = variable.label;
    });
    refreshEventsTemplateBuilder(builder);
  });
}

function refreshEventsTemplateBuilder(builder) {
  if (!builder) return;
  const segments = builder.querySelector('[data-events-template-segments]');
  const empty = segments?.querySelector('[data-events-template-empty]');
  if (empty && segments.querySelector('[data-events-template-segment]')) {
    empty.remove();
  }
  if (segments && !segments.querySelector('[data-events-template-segment]') && !segments.querySelector('[data-events-template-empty]')) {
    segments.innerHTML = '<span class="muted" data-events-template-empty>No template parts.</span>';
  }
  const field = builder.dataset.eventsTemplateField;
  const input = field ? builder.querySelector(`[data-events-profile-field="${field}"]`) : null;
  if (input) {
    input.value = serializeEventsTemplateBuilder(builder);
  }
}

function serializeEventsTemplateBuilder(builder) {
  return [...builder.querySelectorAll('[data-events-template-segment]')].map((segment) => {
    if (segment.dataset.segmentType === 'token') {
      const token = segment.dataset.eventsTemplateToken || '';
      return token ? `{${token}}` : '';
    }
    return sanitizeEventsTemplateText(segment.querySelector('[data-events-template-text]')?.value || '');
  }).join('').trim();
}

function setOfficialEventsStatus(root, message, kind = '') {
  const status = root.querySelector('.control-save-status');
  const validation = root.querySelector('.control-validation');
  if (status) {
    status.textContent = message;
    status.classList.toggle('danger-text', kind === 'danger');
  }
  if (validation) validation.innerHTML = kind === 'danger' && message ? `<p>${escapeHtml(message)}</p>` : '';
}

function defaultEventsProfile() {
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
      options: [defaultEventsOption()],
      allowMultipleAnswers: false,
      closeOffsetHoursBeforeStart: 8
    },
    group: {
      titleTemplate: '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      cleanupOffsetHoursAfterStart: 48
    },
    calendar: {
      durationMinutes: 240,
      locationQuestionKey: 'place'
    }
  };
}

function defaultEventsQuestion(profile) {
  if (profile) {
    return { key: nextEventsQuestionKey(profile), prompt: 'Question', type: 'text', required: true };
  }
  return { key: 'startsAt', prompt: 'When', type: 'datetime', required: true };
}

function defaultEventsOption() {
  return { id: 'going', label: "I'm going", countsAsAttendee: true };
}

function nextEventsQuestionKey(profile) {
  const used = new Set([...profile.querySelectorAll('[data-events-question-field="key"]')]
    .map((input) => input.value?.trim())
    .filter(Boolean));
  return uniqueEventVariableKey(`question${used.size + 1}`, used);
}

function stripEmpty(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== ''));
}

function renderPluginDiscover(data) {
  const plugins = data.plugins || [];
  if (!plugins.length) return panel('Discover', '<p class="muted">No bundled, installed, or registry plugins were found.</p>');
  return `<div class="plugin-grid">${plugins.map(pluginCard).join('')}</div>`;
}

function pluginCard(plugin) {
  const installDisabled = plugin.installBlockedReason || plugin.installed;
  const installText = plugin.installed ? 'Installed' : 'Install';
  const version = plugin.latestCompatibleVersion || plugin.latestVersion || '';
  return `
    <article class="plugin-card">
      <div class="plugin-card-head">
        <div>
          <h3>${escapeHtml(plugin.name)}</h3>
          <p class="muted">${escapeHtml(plugin.pluginId)}</p>
        </div>
        <div class="badges">${pluginBadges(plugin)}</div>
      </div>
      <p>${escapeHtml(plugin.description || 'No description provided.')}</p>
      <div class="plugin-meta">
        <span>Version <b>${escapeHtml(version || 'unknown')}</b></span>
        <span>Source <b>${escapeHtml(plugin.sourceSummary)}</b></span>
        <span>Registry <b>${escapeHtml(plugin.registryNames?.join(', ') || 'none')}</b></span>
      </div>
      ${plugin.installBlockedReason ? `<p class="warning">${escapeHtml(plugin.installBlockedReason)}</p>` : ''}
      ${pluginDetailLists(plugin)}
      <div class="actions">
        <button type="button" class="primary" data-plugin-action="install" data-plugin-id="${escapeAttr(plugin.pluginId)}" data-version="${escapeAttr(version)}" ${installDisabled ? 'disabled' : ''}>${installText}</button>
        ${plugin.installed && plugin.updateAvailable ? `<button type="button" data-plugin-action="update" data-plugin-id="${escapeAttr(plugin.pluginId)}" data-version="${escapeAttr(plugin.latestCompatibleVersion || '')}">Update</button>` : ''}
      </div>
    </article>
  `;
}

function pluginSettingsCard(plugin) {
  return `
    <article class="plugin-card">
      <div class="plugin-card-head">
        <div>
          <h3>${escapeHtml(pluginDisplayName(plugin))}</h3>
          <p class="muted">${escapeHtml(plugin.pluginId)}</p>
        </div>
        <div class="badges">${pluginBadges(plugin)}</div>
      </div>
      <p>${escapeHtml(plugin.description || 'No description provided.')}</p>
      <div class="plugin-meta">
        <span>Installed <b>${plugin.installed ? 'yes' : 'no'}</b></span>
        <span>Enabled scopes <b>${escapeHtml(plugin.enabledScopeCount ?? 0)}</b></span>
        <span>Source <b>${escapeHtml(plugin.sourceSummary)}</b></span>
      </div>
      <div class="actions">
        <button type="button" class="primary" data-plugin-management-open="${escapeAttr(plugin.pluginId)}">Open</button>
      </div>
    </article>
  `;
}

function pluginManagementCard(plugin) {
  return `
    <article class="plugin-card">
      <div class="plugin-card-head">
        <div>
          <h3>${escapeHtml(pluginDisplayName(plugin))}</h3>
          <p class="muted">${escapeHtml(plugin.pluginId)} ${escapeHtml(plugin.installedVersion || '')}</p>
        </div>
        <div class="badges">${pluginBadges(plugin)}</div>
      </div>
      <p>${escapeHtml(plugin.description || 'No description provided.')}</p>
      <div class="plugin-meta">
        <span>Trust <b>${escapeHtml(plugin.installedTrustLevel || plugin.trust || 'unknown')}</b></span>
        <span>Enabled scopes <b>${escapeHtml(plugin.enabledScopeCount ?? 0)}</b></span>
        <span>Source <b>${escapeHtml(plugin.sourceSummary)}</b></span>
      </div>
      ${plugin.installBlockedReason ? `<p class="warning">${escapeHtml(plugin.installBlockedReason)}</p>` : ''}
      <div class="actions">
        <button type="button" class="primary" data-plugin-management-open="${escapeAttr(plugin.pluginId)}">Open</button>
      </div>
    </article>
  `;
}

function pluginPackageManagement(plugin) {
  const version = plugin.latestCompatibleVersion || plugin.latestVersion || plugin.installedVersion || '';
  return `
    <div class="plugin-policy">
      <span class="pill">${escapeHtml(plugin.pluginId)}</span>
      <span class="pill ok">Installed ${escapeHtml(plugin.installedVersion || 'unknown')}</span>
      ${plugin.updateAvailable ? '<span class="pill warn">Update available</span>' : ''}
      <span class="pill">${escapeHtml(plugin.installedSourceKind || plugin.sourceSummary)}</span>
    </div>
    <div class="form-grid">
      <label>Trust level<select data-trust-select="${escapeAttr(plugin.pluginId)}">
        <option value="VERIFIED" ${plugin.installedTrustLevel === 'VERIFIED' ? 'selected' : ''}>Verified</option>
        <option value="LOCAL_DEV" ${plugin.installedTrustLevel === 'LOCAL_DEV' ? 'selected' : ''}>Local dev</option>
        <option value="UNSAFE" ${plugin.installedTrustLevel === 'UNSAFE' ? 'selected' : ''}>Unsafe</option>
      </select></label>
      <label class="check"><input type="checkbox" data-force-remove="${escapeAttr(plugin.pluginId)}">Force remove enabled/dependent plugins</label>
      <div class="actions span-2">
        <button type="button" data-plugin-action="verify" data-plugin-id="${escapeAttr(plugin.pluginId)}">Verify</button>
        ${plugin.updateAvailable ? `<button type="button" data-plugin-action="update" data-plugin-id="${escapeAttr(plugin.pluginId)}" data-version="${escapeAttr(version)}">Update</button>` : ''}
        <button type="button" data-plugin-action="trust" data-plugin-id="${escapeAttr(plugin.pluginId)}">Change Trust</button>
        <button type="button" class="danger" data-plugin-action="remove" data-plugin-id="${escapeAttr(plugin.pluginId)}">Remove</button>
      </div>
    </div>
  `;
}

function pluginScopeManagement(plugin, data, scopes, detail) {
  if (!plugin) return '<p class="warning">Install this plugin before enabling scopes.</p>';
  const enabled = (data.instances || []).filter((instance) => instance.pluginId === plugin.pluginId && instance.enabled);
  const dependencies = detail?.dependencyStatus || [];
  return `
    <div class="grid cols-2">
      <div>
        <form id="pluginScopeForm" class="form-grid">
          <input type="hidden" name="pluginId" value="${escapeAttr(plugin.pluginId)}">
          <label class="span-2">Scope<select name="scopeId">${(scopes || []).map((scope) => `<option value="${escapeAttr(scope.id)}">${escapeHtml(scope.name)} (${escapeHtml(scope.kind)})</option>`).join('')}</select></label>
          <label class="span-2 hidden">Raw JSON config<textarea name="config" rows="4">{}</textarea></label>
          <div class="actions span-2">
            <button type="button" class="primary" data-plugin-scope-action="enable">Enable</button>
            <button type="button" data-plugin-scope-action="disable">Disable</button>
          </div>
        </form>
      </div>
      ${simpleTable(enabled, ['pluginId', 'scopeId', 'enabled', 'updatedAt'])}
    </div>
    ${dependencies.length ? `<h3>Dependencies</h3>${simpleTable(dependencies, Object.keys(dependencies[0] || {}))}` : '<p class="muted">No dependencies reported.</p>'}
  `;
}

function pluginSafetySummary(plugin, detail) {
  if (!plugin) return '<p class="muted">No package safety metadata is available.</p>';
  const versions = detail?.registryVersions?.length ? `<h3>Registry Versions</h3>${simpleTable(detail.registryVersions, ['registryName', 'version', 'compatible', 'coreApiRange', 'checksumSha256'])}` : '';
  return `
    ${pluginDetailLists(plugin)}
    ${detail?.safetyReview ? `<h3>Safety Review</h3><pre>${escapeHtml(JSON.stringify(detail.safetyReview, null, 2))}</pre>` : ''}
    ${versions}
  `;
}

function pluginHealthSummary(plugin, detail) {
  const skipped = detail?.skippedRuntimePlugins || [];
  return `
    <div class="plugin-policy">
      <span class="pill ${plugin?.installed ? 'ok' : 'warn'}">${plugin?.installed ? 'Installed' : 'Not installed'}</span>
      <span class="pill">${escapeHtml(plugin?.lastVerifiedAt ? `Verified ${plugin.lastVerifiedAt}` : 'Not recently verified')}</span>
      <span class="pill">${escapeHtml(skipped.length ? 'Runtime skipped' : 'Runtime load not skipped')}</span>
    </div>
    ${skipped.length ? simpleTable(skipped, ['pluginId', 'reason']) : '<p class="muted">No runtime skip reason was reported for this plugin.</p>'}
  `;
}

function pluginSettingsSummary(plugin) {
  return `
    <div class="plugin-policy">
      <span class="pill">${escapeHtml(plugin.pluginId)}</span>
      <span class="pill ${plugin.installed ? 'ok' : ''}">${plugin.installed ? 'Installed' : 'Not installed'}</span>
      <span class="pill">${escapeHtml(plugin.sourceSummary)}</span>
      <span class="pill">${escapeHtml(plugin.enabledScopeCount ?? 0)} enabled scopes</span>
    </div>
    <p class="muted">${escapeHtml(plugin.description || 'No description provided.')}</p>
    ${pluginDetailLists(plugin)}
  `;
}

function pluginSettingsScopePicker(scopes, selectedScopeId) {
  if (!scopes?.length) {
    return '<p class="warning">Create a scope before configuring plugin settings.</p>';
  }
  return `
    <label>Scope<select id="pluginSettingsScope">
      ${scopes.map((scope) => `<option value="${escapeAttr(scope.id)}" ${scope.id === selectedScopeId ? 'selected' : ''}>${escapeHtml(scope.name)} (${escapeHtml(scope.kind)})</option>`).join('')}
    </select></label>
  `;
}

function selectPluginSettingsScope(scopes) {
  if (!scopes?.length) return '';
  if (state.pluginSettingsScopeId && scopes.some((scope) => scope.id === state.pluginSettingsScopeId)) {
    return state.pluginSettingsScopeId;
  }
  state.pluginSettingsScopeId = scopes[0].id;
  return state.pluginSettingsScopeId;
}

function pluginSettingsJsonForm(pluginId, scopeId, configJson = {}) {
  if (!scopeId) return '<p class="warning">Select a scope before configuring this plugin.</p>';
  return `
    <form id="pluginSettingsJsonForm" class="form-grid" data-plugin-id="${escapeAttr(pluginId)}" data-scope-id="${escapeAttr(scopeId)}">
      <label class="span-2">Config JSON<textarea name="config" rows="12">${escapeHtml(JSON.stringify(configJson || {}, null, 2))}</textarea></label>
      <span class="control-save-status muted span-2" aria-live="polite">Auto-save on blur</span>
    </form>
  `;
}

function pluginBadges(plugin) {
  const badges = [];
  if (plugin.sourceSummary === 'bundled' || plugin.trust === 'OFFICIAL') badges.push('<span class="pill ok">Official</span>');
  if (plugin.trust === 'VERIFIED') badges.push('<span class="pill ok">Verified</span>');
  if (plugin.trust === 'LOCAL_DEV') badges.push('<span class="pill warn">Local dev</span>');
  if (plugin.trust === 'UNSAFE') badges.push('<span class="pill danger">Unsafe</span>');
  if (plugin.installed) badges.push('<span class="pill">Installed</span>');
  if (plugin.updateAvailable) badges.push('<span class="pill warn">Update available</span>');
  if (!plugin.compatible) badges.push('<span class="pill danger">Incompatible</span>');
  if (plugin.dangerousActions?.length) badges.push('<span class="pill danger">Dangerous actions</span>');
  if (!plugin.hasChecksum) badges.push('<span class="pill warn">No checksum</span>');
  if (plugin.hasSignature) badges.push('<span class="pill ok">Signed</span>');
  return badges.join('');
}

function pluginDetailLists(plugin) {
  return `
    <div class="plugin-lists">
      ${compactList('Dangerous', plugin.dangerousActions)}
      ${compactList('Permissions', plugin.requiredPermissions)}
      ${compactList('Capabilities', plugin.requiredBotCapabilities)}
      ${compactList('Commands', plugin.commands)}
      ${compactList('Events', plugin.eventSubscriptions)}
      ${compactList('Jobs', plugin.backgroundJobs)}
      ${compactList('Dependencies', (plugin.dependencies || []).map((dependency) => `${dependency.pluginId}@${dependency.versionRange}${dependency.optional ? ' optional' : ''}`))}
    </div>
  `;
}

function compactList(label, values) {
  const list = values?.length ? values.join(', ') : 'none';
  return `<div><b>${escapeHtml(label)}</b><span>${escapeHtml(list)}</span></div>`;
}

function renderInstalledPlugins(data) {
  const installed = (data.plugins || []).filter((plugin) => plugin.installed);
  if (!installed.length) return panel('Downloaded Plugins', '<p class="muted">No plugin packages are installed. Use WABS to install one.</p>');
  return panel('Downloaded Plugins', `<div class="plugin-grid">${installed.map(pluginManagementCard).join('')}</div>`);
}

function renderPluginScopes(data, scopes) {
  const installed = (data.plugins || []).filter((plugin) => plugin.installed);
  return `
    <div class="grid cols-2">
      ${panel('Scope Enablement', `
        <form id="pluginScopeForm" class="form-grid">
          <label>Plugin<select name="pluginId">${installed.map((plugin) => `<option value="${escapeAttr(plugin.pluginId)}">${escapeHtml(plugin.name)} (${escapeHtml(plugin.pluginId)})</option>`).join('')}</select></label>
          <label>Scope<select name="scopeId">${(scopes || []).map((scope) => `<option value="${escapeAttr(scope.id)}">${escapeHtml(scope.name)} (${escapeHtml(scope.kind)})</option>`).join('')}</select></label>
          <label class="span-2">Raw JSON config<textarea name="config" rows="8">{}</textarea></label>
          <div class="actions span-2">
            <button type="button" class="primary" data-plugin-scope-action="enable">Enable</button>
            <button type="button" data-plugin-scope-action="disable">Disable</button>
            <button type="button" data-plugin-scope-action="config">Save Config</button>
          </div>
        </form>
      `)}
      ${panel('Enabled Instances', simpleTable((data.instances || []).filter((instance) => instance.enabled), ['pluginId', 'scopeId', 'enabled', 'updatedAt']))}
    </div>
    ${panel('All Plugin Instances', simpleTable(data.instances || [], ['pluginId', 'scopeId', 'enabled', 'configJson', 'updatedAt']))}
  `;
}

function renderPluginRegistries(data) {
  return `
    <div class="grid cols-2">
      ${panel('Registry Sources', `
        <p class="muted">Adding a registry only reads metadata. It does not install or enable anything.</p>
        <div class="registry-list">${(data.registries || []).map(registryCard).join('') || '<p class="muted">No registries configured.</p>'}</div>
      `)}
      ${panel('Add Registry', `
        <form id="pluginRegistryForm" class="form-grid">
          <label>Name<input name="name" placeholder="Community registry"></label>
          <label>Trust label<input name="trustLabel" placeholder="curated, community, internal"></label>
          <label class="span-2">Registry URL<input name="url" required placeholder="https://owner.github.io/plugins/index.json"></label>
          <label class="check span-2"><input name="enabled" type="checkbox" checked>Enabled</label>
          <div class="actions span-2"><button type="submit" class="primary">Add Registry</button></div>
        </form>
      `)}
    </div>
  `;
}

function registryCard(registry) {
  const mutableActions = registry.mutable ? `
        <button type="button" data-registry-action="toggle" data-registry-id="${escapeAttr(registry.id)}" data-enabled="${registry.enabled ? 'true' : 'false'}">${registry.enabled ? 'Disable' : 'Enable'}</button>
        <button type="button" class="danger" data-registry-action="delete" data-registry-id="${escapeAttr(registry.id)}">Delete</button>
  ` : '<span class="muted">Configured by plugin runtime settings.</span>';
  return `
    <article class="registry-card">
      <div>
        <b>${escapeHtml(registry.name || registry.registryName || registry.url)}</b>
        <p class="muted">${escapeHtml(registry.url)}</p>
        <p>
          <span class="pill">${escapeHtml(registry.type)}</span>
          ${registry.ok ? '<span class="pill ok">OK</span>' : `<span class="pill danger">${escapeHtml(registry.lastStatus || 'error')}</span>`}
          <span class="pill">${escapeHtml(registry.pluginCount)} plugins</span>
        </p>
        ${registry.lastError ? `<p class="warning">${escapeHtml(registry.lastError)}</p>` : ''}
      </div>
      <div class="actions">
        <button type="button" data-registry-action="check" data-registry-id="${escapeAttr(registry.id)}">Check</button>
        ${mutableActions}
      </div>
    </article>
  `;
}

function renderPluginAdvanced(data) {
  return `
    <div class="grid cols-2">
      ${panel('Policy', simpleTable([
        { setting: 'Sideload', value: 'always available' },
        { setting: 'Local dev allowed', value: data.policy.allowLocalDev },
        { setting: 'Unverified packages', value: 'warn before proceed' },
        { setting: 'Trusted public keys', value: data.policy.trustedKeyCount }
      ], ['setting', 'value']))}
      ${panel('Sideload', `
        <p class="warning">Sideloading installs a local package but never enables any scope. Unverified packages show a warning before proceeding.</p>
        <form id="pluginSideloadForm" class="form-grid">
          <label>Source kind<select name="sourceKind">
            <option value="archive">archive</option>
            <option value="signed_bundle">signed_bundle</option>
            <option value="directory">directory</option>
            <option value="npm">npm</option>
            <option value="git">git</option>
          </select></label>
          <label>Trust level<select name="trustLevel">
            <option value="UNSAFE">Unsafe</option>
            <option value="VERIFIED">Verified</option>
            <option value="LOCAL_DEV">Local dev</option>
          </select></label>
          <label class="span-2">Source URI or path<input name="sourceUri" placeholder="https://example.invalid/plugin.tgz or /path/to/plugin"></label>
          <div class="actions span-2"><button type="submit" class="primary">Sideload</button></div>
        </form>
      `)}
    </div>
  `;
}

function wirePluginStore(data, scopes) {
  for (const button of nodes.content.querySelectorAll('[data-plugin-tab]')) {
    button.addEventListener('click', async () => {
      state.pluginTab = button.dataset.pluginTab;
      await renderCurrentPluginPage();
    });
  }
  for (const button of nodes.content.querySelectorAll('[data-plugin-action]')) {
    button.addEventListener('click', async () => handlePluginAction(button, data));
  }
  for (const button of nodes.content.querySelectorAll('[data-plugin-management-open]')) {
    button.addEventListener('click', () => {
      location.hash = pluginManagementPageId(button.dataset.pluginManagementOpen);
    });
  }
  const scopeForm = document.getElementById('pluginScopeForm');
  if (scopeForm) {
    for (const button of scopeForm.querySelectorAll('[data-plugin-scope-action]')) {
      button.addEventListener('click', async () => handlePluginScopeAction(button, scopeForm));
    }
  }
  const registryForm = document.getElementById('pluginRegistryForm');
  if (registryForm) registryForm.addEventListener('submit', addPluginRegistry);
  for (const button of nodes.content.querySelectorAll('[data-registry-action]')) {
    button.addEventListener('click', async () => handleRegistryAction(button));
  }
  const sideloadForm = document.getElementById('pluginSideloadForm');
  if (sideloadForm) sideloadForm.addEventListener('submit', sideloadPlugin);
}

async function handlePluginAction(button, data) {
  const pluginId = button.dataset.pluginId;
  const plugin = (data.plugins || []).find((candidate) => candidate.pluginId === pluginId);
  const action = button.dataset.pluginAction;
  const version = button.dataset.version || undefined;
  if ((action === 'install' || action === 'update') && pluginRequiresReview(plugin) && !confirm(unverifiedPluginWarning(pluginId))) return;
  if (action === 'remove') {
    const force = document.querySelector(`[data-force-remove="${cssEscape(pluginId)}"]`)?.checked || false;
    if (!confirm(`Remove ${pluginId}${force ? ' and disable affected scopes/dependents' : ''}?`)) return;
    await api('/api/v1/plugins/remove', { method: 'POST', body: { pluginId, force } });
  } else if (action === 'trust') {
    const trustLevel = document.querySelector(`[data-trust-select="${cssEscape(pluginId)}"]`)?.value;
    if (!confirm(`Set ${pluginId} trust to ${trustLevel}?`)) return;
    await api('/api/v1/plugins/trust', { method: 'POST', body: { pluginId, trustLevel } });
  } else {
    const endpoint = {
      install: '/api/v1/plugins/install',
      update: '/api/v1/plugins/update',
      verify: '/api/v1/plugins/verify'
    }[action];
    await api(endpoint, { method: 'POST', body: { pluginId, ...(version ? { version } : {}) } });
  }
  toast('Plugin action completed.');
  await renderCurrentPluginPage();
}

function pluginRequiresReview(plugin) {
  if (!plugin) return true;
  return Boolean(plugin.dangerousActions?.length || !['OFFICIAL', 'VERIFIED'].includes(plugin.trust));
}

function unverifiedPluginWarning(pluginId) {
  return `${pluginId} is not verified by the official/bundled trust path or requests extra review. Proceed only if you trust this package source. Continue?`;
}

async function handlePluginScopeAction(button, form) {
  const data = Object.fromEntries(new FormData(form));
  const action = button.dataset.pluginScopeAction;
  if (action === 'config') {
    let config = {};
    try {
      config = JSON.parse(data.config || '{}');
    } catch {
      toast('Config must be valid JSON.');
      return;
    }
    await api('/api/v1/plugins/scopes/config', { method: 'POST', body: { pluginId: data.pluginId, scopeId: data.scopeId, config } });
  } else {
    await api(`/api/v1/plugins/scopes/${action}`, { method: 'POST', body: { pluginId: data.pluginId, scopeId: data.scopeId } });
  }
  toast('Scope action completed.');
  await renderCurrentPluginPage();
}

async function addPluginRegistry(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  await api('/api/v1/plugin-store/registries', {
    method: 'POST',
    body: {
      name: data.name || undefined,
      url: data.url,
      trustLabel: data.trustLabel || undefined,
      enabled: form.enabled.checked
    }
  });
  toast('Registry added.');
  await renderCurrentPluginPage();
}

async function handleRegistryAction(button) {
  const id = button.dataset.registryId;
  const action = button.dataset.registryAction;
  if (action === 'check') {
    await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}/check`, { method: 'POST', body: {} });
  } else if (action === 'toggle') {
    await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { enabled: button.dataset.enabled !== 'true' }
    });
  } else if (action === 'delete') {
    if (!confirm('Delete this registry source?')) return;
    await api(`/api/v1/plugin-store/registries/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  toast('Registry action completed.');
  await renderCurrentPluginPage();
}

async function sideloadPlugin(event) {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget));
  const trustLevel = data.trustLevel || 'UNSAFE';
  const warning = trustLevel === 'UNSAFE'
    ? `This package will be installed as not verified. Proceed only if you trust this package source. Continue?`
    : 'Sideload this package locally? It will not be enabled in any scope.';
  if (!confirm(warning)) return;
  await api('/api/v1/plugins/sideload', {
    method: 'POST',
    body: {
      sourceKind: data.sourceKind,
      sourceUri: data.sourceUri,
      trustLevel
    }
  });
  toast('Sideload completed.');
  await renderCurrentPluginPage();
}

async function renderCurrentPluginPage() {
  if (state.page === 'plugin-catalog') {
    await renderPluginCatalog();
    return;
  }
  if (state.page === 'plugin-management' || state.page.startsWith('plugin-management:')) {
    await renderPluginManagement();
    return;
  }
  await renderPluginManagement();
}

function wirePluginSettingsJsonForm() {
  const form = document.getElementById('pluginSettingsJsonForm');
  if (!form) return;
  const textarea = form.querySelector('textarea[name="config"]');
  if (!textarea) return;
  form.dataset.lastSavedValue = textarea.value;
  textarea.addEventListener('blur', async () => {
    if (textarea.value === form.dataset.lastSavedValue) return;
    let config = {};
    try {
      config = JSON.parse(textarea.value || '{}');
    } catch {
      setControlStatus(form, 'Config must be valid JSON.', 'danger');
      return;
    }
    setControlStatus(form, 'Saving...');
    try {
      await api('/api/v1/plugins/scopes/config', {
        method: 'POST',
        body: {
          pluginId: form.dataset.pluginId,
          scopeId: form.dataset.scopeId,
          config
        }
      });
      form.dataset.lastSavedValue = textarea.value;
      setControlStatus(form, 'Saved');
      toast('Plugin settings saved.');
    } catch (error) {
      setControlStatus(form, error.message, 'danger');
      toast(error.message);
    }
  });
}

async function renderPermissions() {
  const [data, subowners, subownerAudit, knownAccounts] = await Promise.all([
    api('/api/v1/permissions'),
    operatorAction('subowner.list').catch((error) => ({ error: error.message })),
    operatorAction('subowner.audit', { limit: 20 }).catch((error) => ({ error: error.message })),
    operatorAction('account.list').catch((error) => ({ error: error.message }))
  ]);
  nodes.content.innerHTML = `
    ${panel('Subowners', subownersPanel(subowners, subownerAudit, knownAccounts))}
    ${panel('Known Accounts', knownAccountsPanel(knownAccounts, data.roles || []))}
  `;
  wireSubownerPicker();
  wireKnownAccountsPanel();
}

function subownersPanel(subownersResponse, auditResponse, knownAccountsResponse) {
  const subowners = actionResult(subownersResponse);
  const audit = actionResult(auditResponse);
  const activeSubownerWids = new Set(Array.isArray(subowners) ? subowners.map((row) => row.wid).filter(Boolean) : []);
  return `
    <div class="grid cols-2">
      <div>
        <h3>Active Subowners</h3>
        ${Array.isArray(subowners) ? simpleTable(subowners, ['wid', 'displayName', 'createdAt']) : actionErrorBlock(subownersResponse)}
      </div>
      <div>
        <h3>Recent Subowner Audit</h3>
        ${Array.isArray(audit) ? simpleTable(audit, ['createdAt', 'action', 'actorWid']) : actionErrorBlock(auditResponse)}
      </div>
    </div>
    <div class="subowner-picker">
      <label>Accounts<input id="subownerAccountFilter" autocomplete="off" placeholder="Display name, WID, or LID"></label>
      ${subownerAccountPicker(knownAccountsResponse, activeSubownerWids)}
      <div class="actions">
        <button id="subownerGrantButton" type="button" class="primary">Make subowner</button>
        <button id="subownerRevokeButton" type="button" class="danger">Revoke subowner</button>
      </div>
    </div>
  `;
}

function subownerAccountPicker(response, activeSubownerWids) {
  const inventory = actionResult(response);
  if (!inventory || !Array.isArray(inventory.rows)) return actionErrorBlock(response);
  const rows = inventory.rows || [];
  if (!rows.length) return '<p class="muted">No known accounts.</p>';
  return `
    <div class="subowner-account-picker">
      ${rows.map((row) => subownerAccountOption(row, activeSubownerWids)).join('')}
      <p id="subownerAccountEmpty" class="muted" hidden>No matching accounts.</p>
    </div>
  `;
}

function subownerAccountOption(row, activeSubownerWids) {
  const targetWid = row.wid || row.lid;
  const search = [
    row.displayName,
    row.wid,
    row.lid,
    row.knownType,
    row.accessPlane
  ].filter(Boolean).join(' ').toLowerCase();
  const active = activeSubownerWids.has(row.wid) || activeSubownerWids.has(row.lid);
  return `
    <label class="subowner-account-option" data-subowner-account-option data-search="${escapeAttr(search)}">
      <input type="checkbox" data-subowner-account-checkbox value="${escapeAttr(targetWid)}" ${targetWid ? '' : 'disabled'}>
      <span class="subowner-account-main">
        <strong>${escapeHtml(row.displayName || targetWid || 'Unknown account')}</strong>
        <span class="subowner-account-ids">
          ${row.wid ? `<code>${escapeHtml(row.wid)}</code>` : ''}
          ${row.lid ? `<code>${escapeHtml(row.lid)}</code>` : ''}
        </span>
      </span>
      <span class="subowner-account-meta">
        ${row.knownType ? `<span class="subowner-account-chip">${escapeHtml(row.knownType)}</span>` : ''}
        ${row.accessPlane ? `<span class="subowner-account-chip">${escapeHtml(row.accessPlane)}</span>` : ''}
        ${active ? '<span class="subowner-account-chip active">subowner</span>' : ''}
      </span>
    </label>
  `;
}

function knownAccountsPanel(response, permissionRoles = []) {
  const inventory = actionResult(response);
  if (!inventory || !Array.isArray(inventory.rows)) return actionErrorBlock(response);
  const roles = inventory.roles?.length ? inventory.roles : permissionRoles.map((role) => role.name).filter(Boolean);
  const rows = inventory.rows || [];
  return `
    <div class="account-table-toolbar">
      <button id="knownAccountsRefreshButton" type="button" class="primary">Refresh contacts &amp; group members</button>
      <span class="muted">${escapeHtml(rows.length)} accounts</span>
      ${knownAccountsParticipantSyncSummary(inventory.groupParticipantSync || [])}
    </div>
    ${rows.length ? `
      <div class="table-wrap account-table-wrap">
        <table class="known-accounts-table">
          <thead>
            <tr>
              <th>displayName</th>
              <th>WID</th>
              <th>LID</th>
              <th>knowntype</th>
              <th>accessplane</th>
              <th>scopes &amp; roles</th>
            </tr>
          </thead>
          <tbody>${rows.map((row) => knownAccountRow(row, inventory, roles)).join('')}</tbody>
        </table>
      </div>
    ` : '<p class="muted">No known accounts.</p>'}
  `;
}

function knownAccountsParticipantSyncSummary(groups) {
  if (!groups.length) return '<span class="muted">No enrolled groups</span>';
  const staleGroups = groups.filter((group) => participantSyncState(group).status !== 'fresh');
  const label = staleGroups.length
    ? `${staleGroups.length}/${groups.length} group participant caches need refresh`
    : `${groups.length} group participant cache${groups.length === 1 ? '' : 's'} fresh`;
  return `<span class="muted" title="${escapeAttr(groups.map(participantSyncTitle).join('\n'))}">${escapeHtml(label)}</span>`;
}

function participantSyncTitle(group) {
  const state = participantSyncState(group);
  const synced = group.participantsSyncedAt ? formatDateTime(group.participantsSyncedAt) : 'never synced';
  const error = group.participantSyncError ? ` error=${group.participantSyncError}` : '';
  return `${group.groupDisplayName || group.groupWid}: ${state.label}; last sync=${synced}${error}`;
}

function participantSyncState(group) {
  if (group.participantSyncStatus === 'failed') return { status: 'failed', label: 'failed' };
  if (!group.participantsSyncedAt) return { status: 'never', label: 'never synced' };
  const syncedAt = Date.parse(group.participantsSyncedAt);
  if (Number.isNaN(syncedAt)) return { status: 'unknown', label: 'unknown freshness' };
  const ageMinutes = (Date.now() - syncedAt) / 60000;
  if (ageMinutes > 15) return { status: 'stale', label: `${Math.floor(ageMinutes)}m old` };
  return { status: 'fresh', label: 'fresh' };
}

function knownAccountRow(row, inventory, roles) {
  const targetWid = row.wid || row.lid;
  return `
    <tr>
      <td>${escapeHtml(row.displayName || '')}</td>
      <td><code>${escapeHtml(row.wid || '')}</code></td>
      <td><code>${escapeHtml(row.lid || '')}</code></td>
      <td>${knownAccountSelect({
        kind: 'known-type',
        value: row.knownType,
        options: inventory.knownTypes || [],
        targetWid
      })}</td>
      <td>${knownAccountSelect({
        kind: 'access-plane',
        value: row.accessPlane || 'none',
        options: inventory.accessPlanes || [],
        targetWid
      })}</td>
      <td>${knownAccountScopeRoles(row, roles, targetWid)}</td>
    </tr>
  `;
}

function knownAccountSelect({ kind, value, options, targetWid }) {
  return `
    <select
      data-account-${escapeAttr(kind)}
      data-target-wid="${escapeAttr(targetWid)}"
      data-current-value="${escapeAttr(value || '')}"
      ${targetWid ? '' : 'disabled'}
    >
      ${(options || []).map((option) => `<option value="${escapeAttr(option)}" ${option === value ? 'selected' : ''}>${escapeHtml(option)}</option>`).join('')}
    </select>
  `;
}

function knownAccountScopeRoles(row, roles, targetWid) {
  const scopes = row.scopesAndRoles || [];
  if (!scopes.length) return '<span class="muted">none</span>';
  return `
    <div class="account-scope-roles">
      ${scopes.map((scope) => `
        <div class="account-scope-role">
          <span>
            <b>${escapeHtml(scope.scopeName || scope.scopeId)}</b>
            <small>${escapeHtml(scope.groupDisplayName || scope.groupWid || '')}</small>
          </span>
          <select
            data-account-scope-role
            data-target-wid="${escapeAttr(targetWid)}"
            data-scope-id="${escapeAttr(scope.scopeId)}"
            data-current-value="${escapeAttr(scope.roleName || 'none')}"
            ${targetWid ? '' : 'disabled'}
          >
            <option value="none" ${scope.roleName ? '' : 'selected'}>none</option>
            ${(roles || []).map((role) => `<option value="${escapeAttr(role)}" ${role === scope.roleName ? 'selected' : ''}>${escapeHtml(role)}</option>`).join('')}
          </select>
        </div>
      `).join('')}
    </div>
  `;
}

function wireKnownAccountsPanel() {
  document.getElementById('knownAccountsRefreshButton')?.addEventListener('click', refreshKnownAccounts);
  for (const select of nodes.content.querySelectorAll('[data-account-known-type]')) {
    select.addEventListener('change', () => changeKnownAccountKnownType(select));
  }
  for (const select of nodes.content.querySelectorAll('[data-account-access-plane]')) {
    select.addEventListener('change', () => changeKnownAccountAccessPlane(select));
  }
  for (const select of nodes.content.querySelectorAll('[data-account-scope-role]')) {
    select.addEventListener('change', () => changeKnownAccountScopedRole(select));
  }
}

async function refreshKnownAccounts() {
  const button = document.getElementById('knownAccountsRefreshButton');
  if (button) button.disabled = true;
  try {
    const response = await operatorAction('account.refreshKnownAccounts');
    const result = actionResult(response) || {};
    toast(`Refreshed ${result.contactCount ?? 0} contacts and ${result.participantCount ?? 0} group participants across ${result.groupCount ?? 0} groups.`);
    await renderPermissions();
  } catch (error) {
    toast(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

async function changeKnownAccountKnownType(select) {
  await changeKnownAccountSelect(select, {
    actionId: 'account.setKnownType',
    body: (targetWid, value) => ({ wid: targetWid, knownType: value, confirm: true }),
    label: 'known type'
  });
}

async function changeKnownAccountAccessPlane(select) {
  await changeKnownAccountSelect(select, {
    actionId: 'account.setAccessPlane',
    body: (targetWid, value) => ({ wid: targetWid, accessPlane: value, confirm: true }),
    label: 'access plane'
  });
}

async function changeKnownAccountScopedRole(select) {
  const scopeId = select.dataset.scopeId;
  await changeKnownAccountSelect(select, {
    actionId: 'account.setScopedRole',
    body: (targetWid, value) => ({ wid: targetWid, scopeId, roleName: value, confirm: true }),
    label: 'scoped role'
  });
}

async function changeKnownAccountSelect(select, options) {
  const targetWid = select.dataset.targetWid;
  const previousValue = select.dataset.currentValue || '';
  const nextValue = select.value;
  if (!targetWid || !nextValue || nextValue === previousValue) return;
  if (!confirm(`Change ${options.label} for ${targetWid} from ${previousValue || 'none'} to ${nextValue}?`)) {
    select.value = previousValue;
    return;
  }
  select.disabled = true;
  try {
    await operatorAction(options.actionId, options.body(targetWid, nextValue));
    toast('Known account updated.');
    await renderPermissions();
  } catch (error) {
    select.value = previousValue;
    toast(error.message);
  } finally {
    select.disabled = false;
  }
}

function actionResult(response) {
  return response?.result ?? response;
}

function actionErrorBlock(response) {
  return `<p class="warning">${escapeHtml(response?.error || 'Unavailable')}</p>`;
}

function wireSubownerPicker() {
  document.getElementById('subownerAccountFilter')?.addEventListener('input', filterSubownerAccounts);
  document.getElementById('subownerGrantButton')?.addEventListener('click', () =>
    changeSelectedSubowners({
      actionId: 'subowner.grant',
      label: 'make subowner',
      confirmVerb: 'Make',
      resultKey: 'granted'
    }));
  document.getElementById('subownerRevokeButton')?.addEventListener('click', () =>
    changeSelectedSubowners({
      actionId: 'subowner.revoke',
      label: 'revoke subowner',
      confirmVerb: 'Revoke',
      resultKey: 'revoked'
    }));
  filterSubownerAccounts();
}

function filterSubownerAccounts() {
  const filter = String(document.getElementById('subownerAccountFilter')?.value || '').trim().toLowerCase();
  let visibleCount = 0;
  for (const option of nodes.content.querySelectorAll('[data-subowner-account-option]')) {
    const visible = !filter || option.dataset.search?.includes(filter);
    option.hidden = !visible;
    if (visible) visibleCount += 1;
  }
  const empty = document.getElementById('subownerAccountEmpty');
  if (empty) empty.hidden = visibleCount > 0;
}

function selectedSubownerTargets() {
  return unique(Array.from(nodes.content.querySelectorAll('[data-subowner-account-checkbox]:checked'))
    .map((checkbox) => checkbox.value)
    .filter(Boolean));
}

async function changeSelectedSubowners(options) {
  const targetWids = selectedSubownerTargets();
  if (!targetWids.length) {
    toast('Select at least one account.');
    return;
  }
  const noun = targetWids.length === 1 ? 'account' : 'accounts';
  if (!confirm(`${options.confirmVerb} ${targetWids.length} selected ${noun}?`)) return;
  const buttons = [
    document.getElementById('subownerGrantButton'),
    document.getElementById('subownerRevokeButton')
  ].filter(Boolean);
  for (const button of buttons) button.disabled = true;
  try {
    const response = await operatorAction(options.actionId, { targetWids, confirm: true });
    const results = actionResult(response)?.results || [];
    const changed = results.filter((row) => row?.[options.resultKey]).length;
    toast(`${options.label}: ${changed} of ${targetWids.length} selected ${noun}.`);
    await renderPermissions();
  } catch (error) {
    toast(error.message);
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

async function operatorAction(actionId, body = {}) {
  await ensureActionReauthentication(actions.find((candidate) => candidate.id === actionId));
  return operatorActionApi(`/api/v1/operator-console/actions/${encodeURIComponent(actionId)}`, {
    method: 'POST',
    body
  });
}

async function renderAudit() {
  const data = await api('/api/v1/audit?limit=100');
  nodes.content.innerHTML = panel('Recent Audit', simpleTable(data, ['createdAt', 'action', 'actorWid', 'scopeName', 'groupDisplayName', 'targetJson', 'metadataJson']));
}

async function renderOutbox() {
  const data = await api('/api/v1/outbox?limit=100');
  nodes.content.innerHTML = panel('Outbox', simpleTable(data, ['createdAt', 'status', 'attempts', 'chatId', 'groupDisplayName', 'payload', 'lastError']));
}

async function renderAuditOps() {
  const [audit, outbox] = await Promise.all([
    api('/api/v1/audit?limit=100'),
    api('/api/v1/outbox?limit=100')
  ]);
  nodes.content.innerHTML = `
    ${panel('Recent Audit', simpleTable(audit, ['createdAt', 'action', 'actorWid', 'scopeName', 'groupDisplayName', 'targetJson', 'metadataJson']))}
    ${panel('Outbox', simpleTable(outbox, ['createdAt', 'status', 'attempts', 'chatId', 'groupDisplayName', 'payload', 'lastError']))}
  `;
}

async function renderSettings() {
  const data = await api('/api/v1/settings');
  nodes.content.innerHTML = panel('Durable Bot Settings', simpleTable(data, ['key', 'valueJson', 'description', 'updatedAt']));
}

function platformLanguageBody(data) {
  if (data?.error) {
    return `<p class="muted">${escapeHtml(data.error)}</p>`;
  }
  const platformData = platformLanguageData(data);
  const globalPreference = languagePreference(data, 'GLOBAL', 'global');
  const currentLocale = globalPreference?.locale || platformData?.defaultLocale || '';
  return `
    <p class="meta-row">
      ${statusPill(`default ${platformData?.defaultLocale || 'unknown'}`)}
      ${statusPill(`${(platformData?.installedPacks || []).length} platform packs`)}
      ${statusPill(`${(data?.sourcePacks || []).length} source packs`)}
      ${globalPreference ? statusPill(`platform ${globalPreference.locale}`, 'ok') : statusPill('platform default')}
    </p>
    <form class="form-grid" data-platform-language-form>
      <label>Platform language
        <select id="platformLanguageLocale" data-current-locale="${escapeAttr(currentLocale)}">
          ${languageLocaleOptions(platformData, currentLocale)}
        </select>
      </label>
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <span class="control-save-status muted span-all" aria-live="polite">Auto-save on change</span>
    </form>
    <h3>Generate Pack</h3>
    ${languageGenerateForm()}
    <h3>Source Packs</h3>
    ${languageSourcePackCards(data?.sourcePacks || [])}
    <h3>Installed Packs</h3>
    ${languageInstalledPackCards(platformData?.installedPacks || [])}
    <details>
      <summary>Locale Preferences</summary>
      ${simpleTable(data?.preferences || [], ['subjectKind', 'subjectId', 'locale', 'updatedAt'])}
    </details>
  `;
}

function platformLanguageData(data) {
  const installedPacks = (data?.installedPacks || []).filter(isGlobalLanguagePack);
  return {
    ...data,
    installedPacks,
    installedLocales: unique([
      data?.defaultLocale,
      ...installedPacks.filter((pack) => pack.enabled).map((pack) => pack.locale)
    ].filter(Boolean))
  };
}

function isGlobalLanguagePack(pack) {
  return pack?.scopeKind === 'GLOBAL' && pack?.scopeId === 'global';
}

function languagePreference(data, subjectKind, subjectId) {
  return (data?.preferences || []).find((preference) =>
    preference.subjectKind === subjectKind &&
    preference.subjectId === subjectId
  ) || null;
}

function languageLocaleOptions(data, selectedLocale) {
  const packNames = new Map((data?.installedPacks || []).map((pack) => [pack.locale, pack.displayName || pack.packId || pack.locale]));
  return languageLocaleChoices(data, selectedLocale).map((locale) => {
    const label = packNames.has(locale) ? `${locale} - ${packNames.get(locale)}` : locale;
    return `<option value="${escapeAttr(locale)}" ${locale === selectedLocale ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('');
}

function languageLocaleChoices(data, selectedLocale = '') {
  const defaultLocale = data?.defaultLocale || '';
  const locales = unique([
    defaultLocale,
    selectedLocale,
    ...(data?.installedLocales || []),
    ...(data?.installedPacks || []).map((pack) => pack.locale),
    ...(data?.preferences || []).map((preference) => preference.locale)
  ].filter(Boolean));
  return locales.sort((left, right) => {
    if (left === defaultLocale) return -1;
    if (right === defaultLocale) return 1;
    return left.localeCompare(right);
  });
}

function wirePlatformLanguageControls() {
  bindLanguagePanel(renderPlatformSettings);
  const select = document.getElementById('platformLanguageLocale');
  select?.addEventListener('change', () => changePlatformLanguage(select));
}

async function changePlatformLanguage(select) {
  const form = select.closest('[data-platform-language-form]');
  const oldLocale = select.dataset.currentLocale || '';
  const locale = select.value;
  if (!form || !locale || locale === oldLocale) return;
  if (!confirm(`Set platform language to ${locale}?`)) {
    select.value = oldLocale;
    return;
  }
  setControlValidation(form, '');
  setControlStatus(form, 'Saving...');
  try {
    await operatorAction('language.set', {
      subjectKind: 'GLOBAL',
      subjectId: 'global',
      locale,
      confirm: true
    });
    select.dataset.currentLocale = locale;
    setControlStatus(form, 'Saved');
    toast('Platform language updated.');
    await renderPlatformSettings();
  } catch (error) {
    select.value = oldLocale;
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

function languageGenerateForm() {
  return `
    <form id="languageGenerateForm" class="form-grid">
      <label>Locale<input name="locale" value="pt-BR" required></label>
      <label>Display name<input name="displayName" value="Portuguese (Brazil)"></label>
      <label>Pack ID<input name="packId" value="community.pt-br"></label>
      <label>Version<input name="version" value="0.1.0"></label>
      <label>Fallback locale<input name="fallbackLocale" value="pt"></label>
      <label>Output directory<input name="outDir" placeholder="language-packs/pt-BR"></label>
      <label>Missing keys
        <select name="placeholderMode">
          <option value="empty">Empty</option>
          <option value="todo" selected>TODO</option>
          <option value="source">Source text</option>
        </select>
      </label>
      <label>Obsolete keys
        <select name="obsoleteKeyStrategy">
          <option value="keep">Keep</option>
          <option value="file">Move to file</option>
          <option value="prune">Prune</option>
        </select>
      </label>
      <input type="hidden" name="scopeKind" value="GLOBAL">
      <input type="hidden" name="scopeId" value="global">
      <label class="check"><input name="install" type="checkbox" checked> Install after generate</label>
      <label class="check"><input name="translate" type="checkbox"> Machine translate</label>
      <div class="actions span-2">
        <button type="submit" class="primary">Generate</button>
        <button type="button" id="languageCheckButton">Check</button>
      </div>
    </form>
    ${state.languageLastResult ? `<pre class="compact-pre">${escapeHtml(JSON.stringify(state.languageLastResult, null, 2))}</pre>` : ''}
  `;
}

function languageSourcePackCards(packs) {
  if (packs.length === 0) {
    return '<p class="muted">No source packs found.</p>';
  }
  return `<div class="control-list">${packs.map((pack) => `
    <div class="mini-card">
      <h3>${escapeHtml(pack.displayName || pack.directoryName)}</h3>
      <p class="meta-row">
        ${statusPill(pack.valid ? 'valid' : 'invalid', pack.valid ? 'ok' : 'danger')}
        ${pack.locale ? statusPill(pack.locale) : ''}
        ${pack.packId ? statusPill(`${pack.packId}@${pack.version}`) : ''}
        ${statusPill(`${pack.installedCount || 0} installed`)}
      </p>
      <p class="muted">${escapeHtml(pack.relativePath || pack.sourcePath)}</p>
      ${pack.error ? `<p class="danger-text">${escapeHtml(pack.error)}</p>` : ''}
      <div class="actions">
        <button type="button" class="primary" data-language-source-install="${escapeAttr(pack.sourcePath)}" ${pack.valid ? '' : 'disabled'}>Install Platform</button>
      </div>
    </div>
  `).join('')}</div>`;
}

function languageInstalledPackCards(packs) {
  if (packs.length === 0) {
    return '<p class="muted">No installed packs.</p>';
  }
  return `<div class="control-list">${packs.map((pack) => `
    <div class="mini-card">
      <h3>${escapeHtml(pack.displayName || pack.locale)}</h3>
      <p class="meta-row">
        ${statusPill(pack.enabled ? 'enabled' : 'disabled', pack.enabled ? 'ok' : 'warn')}
        ${statusPill(pack.locale)}
        ${statusPill(`${pack.scopeKind}:${pack.scopeId}`)}
        ${statusPill(`${pack.packId}@${pack.version}`)}
      </p>
      <p class="muted">${escapeHtml(pack.source || 'built-in')}</p>
      <div class="actions">
        <button type="button" data-language-toggle="${escapeAttr(pack.locale)}" data-language-enabled="${pack.enabled ? 'true' : 'false'}" data-language-scope-kind="${escapeAttr(pack.scopeKind)}" data-language-scope-id="${escapeAttr(pack.scopeId)}">${pack.enabled ? 'Disable' : 'Enable'}</button>
        <button type="button" data-language-set-global="${escapeAttr(pack.locale)}">Set Global</button>
        <button type="button" class="danger" data-language-delete="${escapeAttr(pack.locale)}" data-language-scope-kind="${escapeAttr(pack.scopeKind)}" data-language-scope-id="${escapeAttr(pack.scopeId)}">Delete</button>
      </div>
    </div>
  `).join('')}</div>`;
}

function bindLanguagePanel(refresh = renderPlatformSettings) {
  const form = document.getElementById('languageGenerateForm');
  form?.addEventListener('submit', (event) => submitLanguageGenerate(event, false, refresh));
  document.getElementById('languageCheckButton')?.addEventListener('click', (event) => submitLanguageGenerate(event, true, refresh));
  for (const button of nodes.content.querySelectorAll('[data-language-source-install]')) {
    button.addEventListener('click', () => runLanguageAction('language.install', {
      sourcePath: button.dataset.languageSourceInstall,
      scope: { kind: 'GLOBAL', subjectId: 'global' }
    }, 'Language pack installed.', refresh));
  }
  for (const button of nodes.content.querySelectorAll('[data-language-toggle]')) {
    button.addEventListener('click', () => runLanguageAction(
      button.dataset.languageEnabled === 'true' ? 'language.disable' : 'language.enable',
      {
        locale: button.dataset.languageToggle,
        scope: { kind: button.dataset.languageScopeKind, subjectId: button.dataset.languageScopeId }
      },
      button.dataset.languageEnabled === 'true' ? 'Language pack disabled.' : 'Language pack enabled.',
      refresh
    ));
  }
  for (const button of nodes.content.querySelectorAll('[data-language-set-global]')) {
    button.addEventListener('click', () => runLanguageAction('language.set', {
      subjectKind: 'GLOBAL',
      subjectId: 'global',
      locale: button.dataset.languageSetGlobal
    }, 'Platform language updated.', refresh));
  }
  for (const button of nodes.content.querySelectorAll('[data-language-delete]')) {
    button.addEventListener('click', () => {
      if (!confirm(`Delete ${button.dataset.languageDelete} from ${button.dataset.languageScopeKind}:${button.dataset.languageScopeId}?`)) return;
      runLanguageAction('language.uninstall', {
        locale: button.dataset.languageDelete,
        scope: { kind: button.dataset.languageScopeKind, subjectId: button.dataset.languageScopeId }
      }, 'Language pack deleted.', refresh);
    });
  }
}

async function submitLanguageGenerate(event, check, refresh = renderPlatformSettings) {
  event.preventDefault();
  const form = document.getElementById('languageGenerateForm');
  const data = Object.fromEntries(new FormData(form));
  const locale = String(data.locale || '').trim();
  if (!locale) {
    toast('Locale is required.');
    return;
  }
  const scopeKind = String(data.scopeKind || 'GLOBAL');
  const scopeId = String(data.scopeId || (scopeKind === 'GLOBAL' ? 'global' : '')).trim();
  if (form.elements.install.checked && scopeKind !== 'GLOBAL' && !scopeId) {
    toast('Scope ID is required.');
    return;
  }
  const body = compactObject({
    locale,
    outDir: data.outDir,
    packId: data.packId,
    version: data.version,
    displayName: data.displayName,
    fallbackLocale: data.fallbackLocale,
    placeholderMode: data.placeholderMode,
    obsoleteKeyStrategy: data.obsoleteKeyStrategy,
    check,
    install: Boolean(form.elements.install.checked),
    translate: Boolean(form.elements.translate.checked),
    scope: { kind: scopeKind, subjectId: scopeKind === 'GLOBAL' ? 'global' : scopeId }
  });
  try {
    const response = await operatorActionApi('/api/v1/operator-console/actions/language.generate', {
      method: 'POST',
      body: { ...body, confirm: true }
    });
    state.languageLastResult = response.result;
    toast(check ? 'Language pack checked.' : 'Language pack generated.');
    await refresh();
  } catch (error) {
    toast(error.message);
  }
}

async function runLanguageAction(actionId, body, message, refresh = renderPlatformSettings) {
  try {
    const response = await operatorActionApi(`/api/v1/operator-console/actions/${encodeURIComponent(actionId)}`, {
      method: 'POST',
      body: { ...body, confirm: true }
    });
    state.languageLastResult = response.result;
    toast(message);
    await refresh();
  } catch (error) {
    toast(error.message);
  }
}

async function renderCommands() {
  const data = await api('/api/v1/commands');
  const botAdminCommands = data.filter((command) => command.plane === 'bot_admin');
  const gaps = botAdminCommands.filter((command) => !['implemented'].includes(command.operatorConsoleStatus));
  nodes.content.innerHTML = `
    <div class="grid cols-3">
      ${metric('Bot Admin Commands', botAdminCommands.length, `${gaps.length} gaps`)}
      ${metric('Operator Actions', actions.length, `${actions.filter((action) => action.dangerous).length} dangerous`)}
      ${metric('Runtime Actions', actions.filter((action) => action.runtime === 'bot').length, 'bot bridge')}
    </div>
    ${panel('Run Operator Action', actionRunner())}
    ${panel('Command Inventory', commandTable(data))}
  `;
  const form = document.getElementById('operatorConsoleActionForm');
  const select = document.getElementById('operatorConsoleActionId');
  select.addEventListener('change', syncActionForm);
  form.addEventListener('submit', runOperatorConsoleAction);
  syncActionForm();
}

async function renderCommandParity() {
  await renderCommands();
}

function actionRunner() {
  if (actions.length === 0) {
    return '<p class="muted">No operator-console actions registered.</p>';
  }
  return `
    <form id="operatorConsoleActionForm" class="form-grid">
      <label class="span-2">Action
        <select id="operatorConsoleActionId" name="actionId">
          ${actions.map((action) => `<option value="${escapeAttr(action.id)}">${escapeHtml(action.domain)} / ${escapeHtml(action.title)}</option>`).join('')}
        </select>
      </label>
      <label class="check span-2"><input id="operatorConsoleActionConfirm" type="checkbox"> Confirm dangerous action</label>
      <label class="span-2">JSON body<textarea id="operatorConsoleActionBody" name="body" rows="7">{}</textarea></label>
      <div id="operatorConsoleActionMeta" class="action-meta span-2"></div>
      <div class="actions span-2"><button type="submit" class="primary">Run</button></div>
    </form>
    <pre id="operatorConsoleActionResult">{}</pre>
  `;
}

function syncActionForm() {
  const action = actions.find((candidate) => candidate.id === document.getElementById('operatorConsoleActionId').value);
  const confirmInput = document.getElementById('operatorConsoleActionConfirm');
  const bodyInput = document.getElementById('operatorConsoleActionBody');
  const meta = document.getElementById('operatorConsoleActionMeta');
  if (!action) return;
  confirmInput.checked = false;
  confirmInput.disabled = !action.dangerous;
  bodyInput.value = defaultActionBody(action);
  meta.innerHTML = `
    ${statusPill(action.mutation, action.dangerous ? 'danger' : action.mutation === 'cache' ? 'warn' : 'ok')}
    ${statusPill(action.runtime === 'bot' ? 'bot runtime' : action.runtime)}
    ${action.permission ? statusPill(action.permission) : ''}
    <span class="muted">${escapeHtml(action.description)}</span>
  `;
  document.getElementById('operatorConsoleActionResult').textContent = '{}';
}

function defaultActionBody(action) {
  const body = action.dangerous ? { confirm: true } : {};
  if (action.id.includes('group') || action.id.includes('outbox') || action.id.includes('owner') || action.id.includes('account')) {
    return JSON.stringify(body, null, 2);
  }
  return JSON.stringify(body, null, 2);
}

async function runOperatorConsoleAction(event) {
  event.preventDefault();
  const action = actions.find((candidate) => candidate.id === document.getElementById('operatorConsoleActionId').value);
  if (!action) return;
  let body;
  try {
    body = JSON.parse(document.getElementById('operatorConsoleActionBody').value || '{}');
  } catch {
    toast('Invalid JSON body.');
    return;
  }
  if (action.dangerous) {
    if (!document.getElementById('operatorConsoleActionConfirm').checked) {
      toast('Confirmation required.');
      return;
    }
    body.confirm = true;
    if (!confirm(`Run ${action.title}?`)) return;
  }
  await ensureActionReauthentication(action);
  const result = await operatorActionApi(action.apiPath, { method: action.method || 'POST', body });
  document.getElementById('operatorConsoleActionResult').textContent = JSON.stringify(result, null, 2);
  toast('Operator-console action completed.');
}

async function runGroupsAction(actionId) {
  const resultNode = document.getElementById('groupsActionResult');
  const buttons = [...document.querySelectorAll('[data-group-action]')];
  const runningResult = JSON.stringify({ actionId, status: 'running' }, null, 2);
  state.groupsActionResult = runningResult;
  if (resultNode) resultNode.textContent = runningResult;
  buttons.forEach((button) => {
    button.disabled = true;
  });

  try {
    const result = await operatorActionApi(`/api/v1/operator-console/actions/${encodeURIComponent(actionId)}`, {
      method: 'POST',
      body: {}
    });
    state.groupsActionResult = JSON.stringify(result, null, 2);
    toast(groupsActionToast(actionId, result));
    await renderGroupsScopes();
  } catch (error) {
    state.groupsActionResult = JSON.stringify({ ok: false, actionId, error: error.message }, null, 2);
    if (resultNode) resultNode.textContent = state.groupsActionResult;
    toast(error.message);
  } finally {
    document.querySelectorAll('[data-group-action]').forEach((button) => {
      button.disabled = false;
    });
  }
}

function groupsActionToast(actionId, result) {
  if (actionId === 'group.discover' && Array.isArray(result?.result)) {
    return `Discovered ${result.result.length} groups.`;
  }
  return 'Groups action completed.';
}

function commandTable(rows) {
  if (!rows || rows.length === 0) return '<p class="muted">No records.</p>';
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            ${['command', 'plane', 'mutation', 'console', 'actions', 'dangerous', 'permission', 'usage'].map((column) => `<th>${escapeHtml(column)}</th>`).join('')}
          </tr>
        </thead>
        <tbody>
          ${rows.map((row) => `
            <tr>
              <td>${escapeHtml(row.command)}</td>
              <td>${escapeHtml(row.plane)}</td>
              <td>${escapeHtml(row.mutation)}</td>
              <td>${operatorConsoleStatusPill(row.operatorConsoleStatus)}</td>
              <td>${escapeHtml((row.operatorConsoleActionIds || []).join(', '))}</td>
              <td>${row.dangerous ? statusPill('dangerous', 'danger') : ''}</td>
              <td>${escapeHtml(row.permission || '')}</td>
              <td>${escapeHtml(row.usage || '')}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function operatorConsoleStatusPill(status) {
  const kind = status === 'implemented'
    ? 'ok'
    : status === 'runtime_bridge_required'
      ? 'warn'
      : 'danger';
  return statusPill(status, kind);
}

function statusPill(label, kind = '') {
  return `<span class="pill ${escapeAttr(kind)}">${escapeHtml(label)}</span>`;
}

function scopeDeleteForm(scopes) {
  if (!scopes?.length) return '<p class="muted">No scopes found.</p>';
  return `
    <form id="scopeDeleteForm" class="form-grid">
      <label class="span-2">Scope<select name="scopeId">${scopes.map((scope) => `<option value="${escapeAttr(scope.id)}">${escapeHtml(scope.name)} (${escapeHtml(scope.kind)})</option>`).join('')}</select></label>
      <label class="check"><input name="detachGroups" type="checkbox">Detach groups</label>
      <label class="check"><input name="deleteChildren" type="checkbox">Delete children</label>
      <label class="check"><input name="clearPluginConfig" type="checkbox">Clear plugin config</label>
      <label class="check"><input name="clearPermissions" type="checkbox">Clear permissions</label>
      <label class="check"><input name="clearRuntimeData" type="checkbox">Clear runtime data</label>
      <label class="check"><input name="confirm" type="checkbox">Confirm deletion</label>
      <div class="actions span-2"><button type="submit" class="danger">Delete Scope</button></div>
    </form>
    <pre id="scopeDeleteResult">{}</pre>
  `;
}

function scopeCreateForm() {
  return `
    <form id="scopeCreateForm" class="form-grid">
      <label>Kind<select name="kind">
        <option value="GLOBAL">GLOBAL</option>
        <option value="COMMUNITY_LIKE">COMMUNITY_LIKE</option>
        <option value="GROUP_BUNDLE">GROUP_BUNDLE</option>
        <option value="STANDALONE_GROUP">STANDALONE_GROUP</option>
        <option value="SINGLE_GROUP">SINGLE_GROUP</option>
      </select></label>
      <label>Name<input name="name" required placeholder="Scope name"></label>
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <span class="control-save-status muted span-all" aria-live="polite"></span>
      <div class="actions span-2"><button type="submit" class="primary">Create Scope</button></div>
    </form>
  `;
}

async function createScope(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  if (!data.name) {
    setControlValidation(form, 'Scope name is required.');
    toast('Scope name is required.');
    return;
  }
  if (!confirm(`Create scope ${data.name}?`)) return;
  setControlValidation(form, '');
  setControlStatus(form, 'Saving...');
  try {
    await operatorAction('group.newScope', { kind: data.kind, name: data.name, confirm: true });
    toast('Scope created.');
    await renderGroupsScopes();
  } catch (error) {
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

function wireScopeCardControls() {
  for (const button of nodes.content.querySelectorAll('[data-scope-plugin-action]')) {
    button.addEventListener('click', () => toggleScopePlugin(button));
  }
  for (const form of nodes.content.querySelectorAll('[data-scope-plugin-config]')) {
    form.addEventListener('submit', (event) => event.preventDefault());
    for (const input of form.querySelectorAll('[data-scope-plugin-config-input]')) {
      const eventName = input.type === 'checkbox' ? 'change' : 'blur';
      input.addEventListener(eventName, () => saveScopePluginConfigInput(input));
    }
  }
  for (const select of nodes.content.querySelectorAll('[data-scope-role-select]')) {
    select.addEventListener('change', () => changeScopeRole(select));
  }
  for (const select of nodes.content.querySelectorAll('[data-scope-language-select]')) {
    select.addEventListener('change', () => changeScopeLanguage(select));
  }
  for (const input of nodes.content.querySelectorAll('[data-scope-archive-toggle]')) {
    input.addEventListener('change', () => saveScopeArchiveToggle(input));
  }
  for (const input of nodes.content.querySelectorAll('[data-scope-archive-policy-input]')) {
    const eventName = input.type === 'checkbox' ? 'change' : 'blur';
    input.addEventListener(eventName, () => saveScopeArchivePolicyInput(input));
  }
}

async function toggleScopePlugin(button) {
  const { scopeId, pluginId, scopePluginAction } = button.dataset;
  if (!scopeId || !pluginId || !scopePluginAction) return;
  if (!confirm(`${scopePluginAction === 'enable' ? 'Enable' : 'Disable'} ${pluginId} for ${scopeId}?`)) return;
  try {
    await operatorAction(`plugin.${scopePluginAction}`, { scopeId, pluginId, confirm: true });
    toast('Plugin scope state saved.');
    await renderGroupsScopes();
  } catch (error) {
    toast(error.message);
  }
}

async function saveScopePluginConfigInput(input) {
  const form = input.closest('[data-scope-plugin-config]');
  if (!form) return;
  const scopeId = form.dataset.scopeId;
  const pluginId = form.dataset.pluginId;
  const key = input.dataset.configKey;
  const serialized = serializeInputCurrentValue(input);
  if (serialized === input.dataset.lastValue) return;
  let parsed;
  try {
    parsed = parsePluginConfigInputValue(input);
  } catch (error) {
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    return;
  }
  const scope = state.lastScopes.find((candidate) => candidate.id === scopeId);
  const instance = (scope?.pluginInstances || []).find((candidate) => candidate.pluginId === pluginId);
  const config = { ...normalizeRecord(instance?.configJson), [key]: parsed };
  setControlValidation(form, '');
  setControlStatus(form, 'Saving...');
  try {
    await operatorAction('plugin.config', { scopeId, pluginId, config, confirm: true });
    input.dataset.lastValue = serializePluginConfigValue(parsed);
    setControlStatus(form, 'Saved');
    toast('Plugin config saved.');
  } catch (error) {
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

function parsePluginConfigInputValue(input) {
  const kind = input.dataset.configKind;
  if (kind === 'boolean') return input.checked;
  if (kind === 'number') {
    const value = String(input.value ?? '').trim();
    if (!value) throw new Error(`${input.dataset.configKey} must be a number.`);
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new Error(`${input.dataset.configKey} must be a finite number.`);
    return parsed;
  }
  if (kind === 'json') {
    try {
      return JSON.parse(input.value || 'null');
    } catch {
      throw new Error(`${input.dataset.configKey} must be valid JSON.`);
    }
  }
  return input.value;
}

function serializeInputCurrentValue(input) {
  if (input.dataset.configKind === 'boolean') return JSON.stringify(input.checked);
  if (input.dataset.configKind === 'json') {
    try {
      return serializePluginConfigValue(JSON.parse(input.value || 'null'));
    } catch {
      return input.value;
    }
  }
  return input.value;
}

async function changeScopeRole(select) {
  const form = select.closest('[data-scope-role-form]');
  const scopeId = select.dataset.scopeId;
  const targetWid = select.dataset.targetWid;
  const oldRole = select.dataset.currentRole;
  const newRole = select.value;
  if (!scopeId || !targetWid || !newRole) {
    setControlValidation(form, 'Role, target WID, and scope are required.');
    return;
  }
  if (newRole === oldRole) return;
  if (!confirm(`Change ${targetWid} from ${oldRole} to ${newRole} in ${scopeId}?`)) {
    select.value = oldRole;
    return;
  }
  setControlValidation(form, '');
  setControlStatus(form, 'Saving...');
  try {
    if (oldRole) await operatorAction('permission.revoke', { targetWid, roleName: oldRole, scopeId, confirm: true });
    await operatorAction('permission.grant', { targetWid, roleName: newRole, scopeId, confirm: true });
    toast('Role assignment saved.');
    await renderGroupsScopes();
  } catch (error) {
    select.value = oldRole;
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

async function changeScopeLanguage(select) {
  const form = select.closest('[data-scope-language-form]');
  const scopeId = select.dataset.scopeId;
  const oldLocale = select.dataset.currentLocale || '';
  const locale = select.value;
  const option = select.selectedOptions?.[0];
  const sourcePath = option?.dataset.scopeLanguageSourcePath || '';
  if (!form || !scopeId || !locale || locale === oldLocale) return;
  const actionDescription = sourcePath
    ? `Install ${locale} in ${scopeId} and set it as the scope language?`
    : `Set ${scopeId} language to ${locale}?`;
  if (!confirm(actionDescription)) {
    select.value = oldLocale;
    return;
  }
  setControlValidation(form, '');
  setControlStatus(form, sourcePath ? 'Installing...' : 'Saving...');
  try {
    if (sourcePath) {
      await operatorAction('language.install', {
        sourcePath,
        scope: { kind: 'SCOPE', subjectId: scopeId },
        confirm: true
      });
      setControlStatus(form, 'Saving...');
    }
    await operatorAction('language.set', {
      subjectKind: 'SCOPE',
      subjectId: scopeId,
      locale,
      confirm: true
    });
    select.dataset.currentLocale = locale;
    setControlStatus(form, 'Saved');
    toast(sourcePath ? 'Scope language pack installed and language updated.' : 'Scope language updated.');
    await renderGroupsScopes();
  } catch (error) {
    select.value = oldLocale;
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

async function saveScopeArchiveToggle(input) {
  const form = input.closest('[data-scope-archive-form]');
  const scopeId = form?.dataset.scopeId;
  if (!form || !scopeId) return;
  const policy = { ...normalizeRecord(state.lastChatArchivePolicy) };
  const scopeIds = new Set(Array.isArray(policy.scopeIds) ? policy.scopeIds : []);
  if (input.checked) scopeIds.add(scopeId);
  else scopeIds.delete(scopeId);
  const nextPolicy = cleanArchivePolicyRequest({ ...policy, scopeIds: [...scopeIds] });
  setControlValidation(form, '');
  setControlStatus(form, 'Saving...');
  try {
    const result = await api('/api/v1/chat/archive-policy', { method: 'POST', body: nextPolicy });
    state.lastChatArchivePolicy = normalizeRecord(result.policy);
    syncScopeArchiveForms();
    setControlStatus(form, 'Saved');
    toast('Chat Archive scope policy saved.');
  } catch (error) {
    input.checked = !input.checked;
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

async function saveScopeArchivePolicyInput(input) {
  const form = input.closest('[data-scope-archive-form]');
  if (!form) return;
  const key = input.dataset.policyKey;
  const kind = input.dataset.policyKind;
  const scopeId = form.dataset.scopeId;
  if (!key || !scopeId) return;
  const serialized = archivePolicyInputSerializedValue(input);
  if (serialized === input.dataset.lastValue) return;
  if (input.dataset.dangerous === 'true' && !confirm('This changes what chat content is captured into the archive. Continue?')) {
    restoreArchivePolicyInput(input);
    return;
  }
  let value;
  try {
    value = readArchivePolicyInputValue(input, kind);
  } catch (error) {
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    restoreArchivePolicyInput(input);
    return;
  }
  const currentPolicy = normalizeRecord(state.lastChatArchivePolicy);
  const nextPolicy = isScopeArchiveIncludeKey(key)
    ? cleanArchivePolicyRequest({
        ...currentPolicy,
        scopePolicies: {
          ...normalizeRecord(currentPolicy.scopePolicies),
          [scopeId]: {
            ...scopeArchivePolicy(currentPolicy, scopeId),
            [key]: value
          }
        }
      })
    : cleanArchivePolicyRequest({ ...currentPolicy, [key]: value });
  setControlValidation(form, '');
  setControlStatus(form, 'Saving...');
  try {
    const result = await api('/api/v1/chat/archive-policy', { method: 'POST', body: nextPolicy });
    state.lastChatArchivePolicy = normalizeRecord(result.policy);
    syncScopeArchiveForms();
    setControlStatus(form, 'Saved');
    toast('Chat Archive policy saved.');
  } catch (error) {
    restoreArchivePolicyInput(input);
    setControlValidation(form, error.message);
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

function readArchivePolicyInputValue(input, kind) {
  if (kind === 'boolean') return Boolean(input.checked);
  if (kind === 'number') {
    const value = Number(input.value);
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${archivePolicyLabel(input)} must be a positive integer.`);
    }
    return value;
  }
  return input.value;
}

function archivePolicyInputSerializedValue(input) {
  if (input.dataset.policyKind === 'boolean') return String(Boolean(input.checked));
  return String(input.value ?? '');
}

function restoreArchivePolicyInput(input) {
  const lastValue = input.dataset.lastValue ?? '';
  if (input.dataset.policyKind === 'boolean') {
    input.checked = lastValue === 'true';
    return;
  }
  input.value = lastValue;
}

function archivePolicyLabel(input) {
  return input.closest('label')?.textContent?.trim() || input.dataset.policyKey || 'Archive policy value';
}

function isScopeArchiveIncludeKey(key) {
  return ['includeCommands', 'includeBotMessages', 'includePrivateChats'].includes(key);
}

function scopeArchivePolicy(policy, scopeId) {
  return normalizeRecord(normalizeRecord(policy.scopePolicies)[scopeId]);
}

function cleanArchivePolicyRequest(policy) {
  const cleaned = {};
  cleaned.archiveAllManagedGroups = policy.archiveAllManagedGroups !== false;
  cleaned.communityMemberAccess = policy.communityMemberAccess !== false;
  const scopeIds = Array.isArray(policy.scopeIds) ? policy.scopeIds.map((scopeId) => String(scopeId).trim()).filter(Boolean) : [];
  cleaned.scopeIds = unique(scopeIds);
  const scopePolicies = {};
  for (const [scopeId, scopePolicy] of Object.entries(normalizeRecord(policy.scopePolicies))) {
    const normalizedScopeId = scopeId.trim();
    if (!normalizedScopeId) continue;
    const normalizedScopePolicy = normalizeRecord(scopePolicy);
    scopePolicies[normalizedScopeId] = {
      includeCommands: normalizedScopePolicy.includeCommands === true,
      includeBotMessages: normalizedScopePolicy.includeBotMessages === true,
      includePrivateChats: normalizedScopePolicy.includePrivateChats === true
    };
  }
  cleaned.scopePolicies = scopePolicies;
  if (Number.isInteger(policy.retentionDays) && policy.retentionDays > 0) {
    cleaned.retentionDays = policy.retentionDays;
  }
  return cleaned;
}

function syncScopeArchiveForms() {
  const policy = normalizeRecord(state.lastChatArchivePolicy);
  const automatic = policy.archiveAllManagedGroups !== false;
  const scopeIds = Array.isArray(policy.scopeIds) ? policy.scopeIds : [];
  const retentionDays = String(policy.retentionDays || 90);
  for (const form of nodes.content.querySelectorAll('[data-scope-archive-form]')) {
    const scopeId = form.dataset.scopeId;
    const included = Boolean(scopeId && scopeIds.includes(scopeId));
    const scopePolicy = scopeArchivePolicy(policy, scopeId);
    const toggle = form.querySelector('[data-scope-archive-toggle]');
    if (toggle) {
      toggle.checked = automatic || included;
      toggle.disabled = automatic;
    }
    for (const input of form.querySelectorAll('[data-scope-archive-policy-input]')) {
      const key = input.dataset.policyKey;
      if (!key) continue;
      const value = isScopeArchiveIncludeKey(key) ? scopePolicy[key] : policy[key];
      if (input.dataset.policyKind === 'boolean') {
        input.checked = Boolean(value);
        input.dataset.lastValue = String(Boolean(value));
      } else if (key === 'retentionDays') {
        input.value = retentionDays;
        input.dataset.lastValue = retentionDays;
      } else {
        input.value = value ?? '';
        input.dataset.lastValue = String(value ?? '');
      }
    }
    const includedPill = form.querySelector('[data-scope-archive-included]');
    if (includedPill) {
      includedPill.textContent = automatic ? 'Automatic capture' : included ? 'Scope archived' : 'Scope not archived';
      includedPill.classList.toggle('ok', automatic || included);
    }
    const retentionPill = form.querySelector('[data-scope-archive-retention]');
    if (retentionPill) retentionPill.textContent = `${retentionDays} retention days`;
  }
}

async function deleteScope(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const body = {
    scopeId: data.scopeId,
    confirm: form.confirm.checked,
    detachGroups: form.detachGroups.checked,
    deleteChildren: form.deleteChildren.checked,
    clearPluginConfig: form.clearPluginConfig.checked,
    clearPermissions: form.clearPermissions.checked,
    clearRuntimeData: form.clearRuntimeData.checked
  };
  if (body.confirm && !confirm(`Delete scope ${body.scopeId}?`)) return;
  try {
    const result = await operatorActionApi('/api/v1/operator-console/actions/scope.delete', { method: 'POST', body });
    document.getElementById('scopeDeleteResult').textContent = JSON.stringify(result, null, 2);
    toast(result.deleted ? 'Scope deleted.' : 'Scope deletion blocked.');
    if (result.deleted) {
      if (state.page === 'groups-scopes') await renderGroupsScopes();
      else await renderScopes();
    }
  } catch (error) {
    document.getElementById('scopeDeleteResult').textContent = JSON.stringify({ error: error.message }, null, 2);
    toast(error.message);
  }
}

async function saveAccountName(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const envFile = form.dataset.envFile;
  await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/names`, {
    method: 'PATCH',
    body: { botAccountDisplayName: form.botAccountDisplayName.value }
  });
  toast('Bot account name saved.');
  await renderAccountProfilePage();
}

async function saveProfileName(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const envFile = form.dataset.envFile;
  await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/names`, {
    method: 'PATCH',
    body: { botProfileDisplayName: form.botProfileDisplayName.value }
  });
  toast('Bot profile name saved.');
  await renderAccountProfilePage();
}

async function saveActiveSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const envFile = form.dataset.envFile;
  const settings = readSettingsForm(form);
  await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/settings`, { method: 'POST', body: settings });
  toast('Runtime config saved.');
  await renderAccountProfilePage();
}

function wireWhatsAppConnectionSettingsForm(form) {
  if (!form) return;
  form.dataset.lastSavedValue = JSON.stringify(readSettingsForm(form));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    await saveWhatsAppConnectionSettings(form, { force: true });
  });
  for (const input of form.querySelectorAll('input, select, textarea')) {
    const eventName = input.matches('input[type="text"], input[type="tel"], input[type="number"], input:not([type]), textarea')
      ? 'blur'
      : 'change';
    input.addEventListener(eventName, () => {
      void saveWhatsAppConnectionSettings(form);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !input.matches('textarea')) {
        event.preventDefault();
        input.blur();
      }
    });
  }
}

async function saveWhatsAppConnectionSettings(form, options = {}) {
  const envFile = form.dataset.envFile;
  const settings = readSettingsForm(form);
  const signature = JSON.stringify(settings);
  if (!options.force && signature === form.dataset.lastSavedValue) {
    return;
  }
  setControlStatus(form, 'Saving...');
  try {
    await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/settings`, { method: 'POST', body: settings });
    form.dataset.lastSavedValue = signature;
    setControlStatus(form, 'Saved');
    toast('Runtime config saved.');
    await refreshWhatsAppConnectionStatus();
  } catch (error) {
    setControlStatus(form, error.message, 'danger');
    toast(error.message);
  }
}

async function startActiveBot() {
  const form = document.getElementById('settingsForm');
  const envFile = form.dataset.envFile;
  await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/start`, {
    method: 'POST',
    body: { settings: readSettingsForm(form) }
  });
  await waitForProfileState(envFile, true);
  toast('Compose bot start requested.');
  await renderAccountProfilePage();
}

async function stopActiveBot() {
  const form = document.getElementById('settingsForm');
  const envFile = form.dataset.envFile;
  await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/stop`, { method: 'POST', body: {} });
  await waitForProfileState(envFile, false);
  toast('Compose bot stop requested.');
  await renderAccountProfilePage();
}

async function profileLifecycleAction(event) {
  const button = event.currentTarget;
  const action = button.dataset.profileAction;
  const envFile = button.dataset.envFile;
  if (!envFile || !action) return;
  if (action === 'delete') {
    if (!confirm(`Delete bot profile ${envFile}?`)) return;
    button.disabled = true;
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(envFile)}`, { method: 'DELETE' });
      if (state.activeEnvFile === envFile) state.activeEnvFile = null;
      toast('Bot profile deleted.');
      await renderAccountProfilePage();
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (['stop', 'restart'].includes(action) && !confirm(`${titleCase(action)} bot profile ${envFile}?`)) return;
  button.disabled = true;
  try {
    await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/${encodeURIComponent(action)}`, {
      method: 'POST',
      body: {}
    });
    if (action === 'start') await waitForProfileState(envFile, true);
    if (action === 'stop') await waitForProfileState(envFile, false);
    toast(`${titleCase(action)} requested.`);
    await renderAccountProfilePage();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function wireProfileLifecycleControls(root = nodes.content) {
  for (const button of root.querySelectorAll('[data-profile-action]')) {
    button.addEventListener('click', profileLifecycleAction);
  }
}

async function createProfile(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const defaultAccountName = form.dataset.defaultBotAccountName || 'Bot1';
  const botProfileDisplayName = String(data.botProfileDisplayName || '').trim() || form.dataset.defaultBotProfileName || defaultAccountName;
  const botProfileId = String(data.botProfileId || '').trim() || form.dataset.defaultBotProfileId || safeId(botProfileDisplayName);
  const botAccountId = String(data.botAccountId || '').trim() || form.dataset.defaultBotAccountId || botProfileId;
  const botAccountDisplayName = String(data.botAccountDisplayName || '').trim();
  const envFile = String(data.envFile || '').trim() || form.dataset.defaultEnvFile || `.env.${botProfileId}`;
  const input = {
    botAccountId,
    ...(botAccountDisplayName ? { botAccountDisplayName } : {}),
    botProfileId,
    botProfileDisplayName,
    envFile,
    appPort: Number(data.appPort || form.dataset.defaultAppPort),
    appBaseUrl: data.appBaseUrl || form.dataset.defaultAppBaseUrl || undefined,
    waLocalAuthPath: data.waLocalAuthPath || form.dataset.defaultAuthPath || undefined,
    settings: {
      enableWhatsappRuntime: form.enableWhatsappRuntime.checked,
      startOnOperatorConsoleBoot: form.startOnOperatorConsoleBoot.checked,
      waLinkMethod: data.waLinkMethod,
      waPairingPhoneNumber: data.waPairingPhoneNumber || '',
      waPairingCodeShowNotification: form.waPairingCodeShowNotification.checked,
      waPairingCodeIntervalMs: Number(data.waPairingCodeIntervalMs || 180000)
    }
  };
  await api('/api/v1/profiles', { method: 'POST', body: input });
  state.activeEnvFile = input.envFile;
  toast('Bot runtime config created.');
  await renderAccountProfilePage();
}

async function assignProfileToAccount(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const envFile = form.dataset.envFile || data.envFile;
  const botAccountId = form.dataset.botAccountId || data.botAccountId;
  const botAccountDisplayName = form.dataset.botAccountDisplayName || data.botAccountDisplayName || '';
  if (!envFile || !botAccountId) return;
  await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/account`, {
    method: 'PATCH',
    body: {
      botAccountId,
      ...(botAccountDisplayName ? { botAccountDisplayName } : {})
    }
  });
  toast('Bot profile moved.');
  state.activeEnvFile = envFile;
  await renderAccountProfilePage();
}

async function removeProfileFromAccount(event) {
  const button = event.currentTarget;
  const envFile = button.dataset.envFile;
  const botProfileId = button.dataset.botProfileId;
  if (!envFile || !botProfileId) return;
  if (!confirm(`Remove ${botProfileId} from this bot account?`)) return;
  button.disabled = true;
  try {
    await api(`/api/v1/profiles/${encodeURIComponent(envFile)}/account`, {
      method: 'PATCH',
      body: {
        botAccountId: botProfileId,
        botAccountDisplayName: button.dataset.botProfileName || botProfileId
      }
    });
    toast('Bot profile removed from account.');
    state.activeEnvFile = envFile;
    await renderAccountProfilePage();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function wireWaAccountProfileManager(root = nodes.content) {
  for (const form of root.querySelectorAll('[data-account-name-form]')) {
    form.addEventListener('submit', saveAccountName);
  }
  for (const form of root.querySelectorAll('[data-profile-name-form]')) {
    form.addEventListener('submit', saveProfileName);
  }
  for (const form of root.querySelectorAll('[data-profile-account-form], [data-account-add-profile-form]')) {
    form.addEventListener('submit', assignProfileToAccount);
  }
  for (const button of root.querySelectorAll('[data-remove-profile-account]')) {
    button.addEventListener('click', removeProfileFromAccount);
  }
  root.querySelector('#createProfileForm')?.addEventListener('submit', createProfile);
  for (const form of root.querySelectorAll('[data-whatsapp-profile-settings-form]')) {
    wireWhatsAppConnectionSettingsForm(form);
  }
  wireDefaultPlaceholders(root);
  wireProfileLifecycleControls(root);
}

function wireDefaultPlaceholders(root = nodes.content) {
  for (const input of root.querySelectorAll('input[data-default-placeholder]')) {
    const value = input.dataset.defaultPlaceholder || '';
    input.placeholder = value;
    input.addEventListener('focus', () => {
      if (!input.value) input.placeholder = '';
    });
    input.addEventListener('blur', () => {
      if (!input.value) input.placeholder = value;
    });
  }
}

async function renderAccountProfilePage() {
  await renderWaAccountsBotProfiles();
}

async function saveRemoteAccess(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const validation = validateRemoteAccessForm(form);
  setControlValidation(form, validation || '');
  if (validation) {
    toast(validation);
    return;
  }
  try {
    await api('/api/v1/platform-settings/remote-access', {
      method: 'POST',
      body: readRemoteAccessForm(form)
    });
    toast('Remote access settings saved. Restart required to apply changes.');
    await renderPlatformSettings();
  } catch (error) {
    setControlValidation(form, error.message);
    toast(error.message);
  }
}

function validateRemoteAccessForm(form) {
  const data = Object.fromEntries(new FormData(form));
  const port = Number(data.operatorConsolePort || 0);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return 'OPERATOR_CONSOLE_PORT must be a port from 1 to 65535.';
  }
  if (data.operatorConsolePublicOrigin && !validUrl(String(data.operatorConsolePublicOrigin))) {
    return 'OPERATOR_CONSOLE_PUBLIC_ORIGIN must be a valid URL.';
  }
  for (const origin of String(data.operatorConsoleAllowedOrigins || '').split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean)) {
    if (!validUrl(origin)) return `OPERATOR_CONSOLE_ALLOWED_ORIGINS contains an invalid URL: ${origin}.`;
  }
  return null;
}

async function connectTailscaleAccess(event) {
  if (!confirm('Start the Tailscale sidecar and expose the operator console to your private tailnet?')) return;
  const button = event?.currentTarget;
  const restoreButtons = setTailscaleActionPending(button, 'Connecting...');
  toast('Starting Tailscale sidecar...');
  try {
    const result = await api('/api/v1/platform-settings/tailscale-access/connect', { method: 'POST', body: {} });
    toast(result.loginUrl && !result.loggedIn ? 'Tailscale login required.' : 'Tailscale access updated.');
    await renderTailscalePage();
  } catch (error) {
    toast(error.message);
    restoreButtons();
  }
}

async function disconnectTailscaleAccess(event) {
  if (!confirm('Stop Tailscale access for the operator console?')) return;
  const button = event?.currentTarget;
  const restoreButtons = setTailscaleActionPending(button, 'Disconnecting...');
  toast('Stopping Tailscale access...');
  try {
    await api('/api/v1/platform-settings/tailscale-access/disconnect', { method: 'POST', body: {} });
    toast('Tailscale access stopped.');
    await renderTailscalePage();
  } catch (error) {
    toast(error.message);
    restoreButtons();
  }
}

async function saveTailscaleStartOnBoot(event) {
  const checkbox = event.currentTarget;
  const enabled = checkbox.checked;
  checkbox.disabled = true;
  try {
    await api('/api/v1/platform-settings/tailscale-access/start-on-boot', {
      method: 'PATCH',
      body: { enabled }
    });
    toast(enabled ? 'Tailscale will start with the operator console.' : 'Tailscale boot start disabled.');
    await renderTailscalePage();
  } catch (error) {
    checkbox.checked = !enabled;
    checkbox.disabled = false;
    toast(error.message);
  }
}

async function renderTailscalePage() {
  await renderPlatformSettings();
}

async function copyTailscaleUrl(event) {
  const url = event.currentTarget.dataset.url;
  if (!url) return;
  await navigator.clipboard?.writeText(url);
  toast('Tailscale URL copied.');
}

function setTailscaleActionPending(button, label) {
  const previous = [...document.querySelectorAll('#tailscaleConnect, #tailscaleDisconnect')].map((node) => ({
    node,
    disabled: node.disabled,
    textContent: node.textContent
  }));
  previous.forEach(({ node }) => {
    node.disabled = true;
  });
  if (button) {
    button.textContent = label;
  }
  return () => {
    previous.forEach(({ node, disabled, textContent }) => {
      if (!node.isConnected) return;
      node.disabled = disabled;
      node.textContent = textContent;
    });
  };
}

function readSettingsForm(form) {
  const data = Object.fromEntries(new FormData(form));
  return {
    enableWhatsappRuntime: form.enableWhatsappRuntime.checked,
    startOnOperatorConsoleBoot: form.startOnOperatorConsoleBoot.checked,
    waLinkMethod: data.waLinkMethod,
    waPairingPhoneNumber: data.waPairingPhoneNumber || '',
    waPairingCodeShowNotification: form.waPairingCodeShowNotification.checked,
    waPairingCodeIntervalMs: Number(data.waPairingCodeIntervalMs || 180000)
  };
}

function readRemoteAccessForm(form) {
  const data = Object.fromEntries(new FormData(form));
  return {
    operatorConsoleHost: data.operatorConsoleHost || '',
    operatorConsolePort: Number(data.operatorConsolePort || 3100),
    operatorConsolePublicOrigin: data.operatorConsolePublicOrigin || '',
    operatorConsoleAdminToken: data.operatorConsoleAdminToken || '',
    clearOperatorConsoleAdminToken: form.clearOperatorConsoleAdminToken?.checked || false,
    operatorConsoleAllowedOrigins: data.operatorConsoleAllowedOrigins || '',
    operatorConsoleAllowBroadBind: form.operatorConsoleAllowBroadBind?.checked || false,
    operatorConsoleStartOnBoot: form.operatorConsoleStartOnBoot?.checked || false
  };
}

function profileButton(instance) {
  const status = instance.bot.running ? '<span class="pill ok">Running</span>' : '<span class="pill">Stopped</span>';
  return `
    <button class="instance-row ${instance.envFile === state.activeEnvFile ? 'active' : ''}" type="button" data-env-file="${escapeAttr(instance.envFile)}">
      <span><b>${escapeHtml(profileDisplayLabel(instance))}</b><span class="muted">${escapeHtml(accountDisplayLabel(instance))} - ${escapeHtml(instance.envFile)} - ${escapeHtml(instance.appBaseUrl)}</span></span>
      ${status}
    </button>
  `;
}

function accountDisplayLabel(instance) {
  return instance.botAccountDisplayName || instance.botAccountId;
}

function profileDisplayLabel(instance) {
  return instance.botProfileDisplayName || instance.botProfileId;
}

function remoteAccessForm(settings) {
  const tokenPlaceholder = settings.adminTokenConfigured ? 'Configured; leave blank to keep current token' : 'Set a token before enabling authenticated remote access';
  return `
    <form id="remoteAccessForm" class="form-grid">
      <label>Host<input name="operatorConsoleHost" value="${escapeAttr(settings.host)}" placeholder="127.0.0.1 or 100.x.y.z"></label>
      <label>Port<input name="operatorConsolePort" type="number" min="1" max="65535" value="${settings.port}"></label>
      <label class="span-2">Public origin<input name="operatorConsolePublicOrigin" value="${escapeAttr(settings.publicOrigin)}" placeholder="http://100.x.y.z:3100"></label>
      <p class="muted span-2">Private remote access and token authentication are always enabled for non-local console access.</p>
      <label class="span-2">New admin token<input name="operatorConsoleAdminToken" type="password" autocomplete="new-password" placeholder="${escapeAttr(tokenPlaceholder)}"></label>
      <label class="check span-2"><input name="clearOperatorConsoleAdminToken" type="checkbox">Clear saved token</label>
      <label class="span-2">Additional allowed origins<textarea name="operatorConsoleAllowedOrigins" rows="3" placeholder="http://100.x.y.z:3100">${escapeHtml(settings.allowedOrigins)}</textarea></label>
      <label class="check"><input name="operatorConsoleAllowBroadBind" type="checkbox" ${settings.allowBroadBind ? 'checked' : ''}>Allow all interfaces</label>
      <label class="check span-2"><input name="operatorConsoleStartOnBoot" type="checkbox" ${settings.startOnBoot ? 'checked' : ''}>Start operator console on machine boot</label>
      <div class="actions span-2"><button type="submit" class="primary">Save Remote Access</button></div>
      <div class="control-validation danger-text span-2" aria-live="polite"></div>
    </form>
  `;
}

function remoteAccessSummary(settings) {
  return simpleTable([
    { field: 'Mode', value: settings.remoteEnabled ? 'private remote' : 'local only' },
    { field: 'Host', value: settings.host },
    { field: 'Port', value: settings.port },
    { field: 'Public origin', value: settings.publicOrigin },
    { field: 'Require token', value: settings.requireAuth },
    { field: 'Admin token configured', value: settings.adminTokenConfigured },
    { field: 'Allow all interfaces', value: settings.allowBroadBind }
  ], ['field', 'value']);
}

function accountNameForm(instance) {
  return `
    <form data-account-name-form data-env-file="${escapeAttr(instance.envFile)}" class="inline-name-form">
      <label>Account name<input name="botAccountDisplayName" value="${escapeAttr(instance.botAccountDisplayName || '')}" placeholder="${escapeAttr(instance.botAccountId)}"></label>
      <button type="submit">Save</button>
    </form>
  `;
}

function profileNameForm(instance) {
  return `
    <form id="profileNameForm" data-profile-name-form data-env-file="${escapeAttr(instance.envFile)}" class="inline-name-form">
      <label>Profile name<input name="botProfileDisplayName" value="${escapeAttr(instance.botProfileDisplayName || '')}" placeholder="${escapeAttr(instance.botProfileId)}"></label>
      <button type="submit">Save</button>
    </form>
  `;
}

function instanceForm(instance) {
  const settings = instance.settings;
  return `
    <div class="panel-header">
      <div>
        <h2>${escapeHtml(profileDisplayLabel(instance))}</h2>
        <p class="muted">${escapeHtml(accountDisplayLabel(instance))} - ${escapeHtml(instance.envPath)}</p>
      </div>
      ${instance.bot.running ? '<span class="pill ok">Running</span>' : '<span class="pill">Stopped</span>'}
    </div>
    <form id="settingsForm" data-env-file="${escapeAttr(instance.envFile)}" class="form-grid">
      <label class="check span-2"><input name="enableWhatsappRuntime" type="checkbox" ${settings.enableWhatsappRuntime ? 'checked' : ''}>WhatsApp runtime</label>
      <label class="check span-2"><input name="startOnOperatorConsoleBoot" type="checkbox" ${settings.startOnOperatorConsoleBoot ? 'checked' : ''}>Start when operator console starts</label>
      <label>Link method<select name="waLinkMethod">
        <option value="pairing_code" ${settings.waLinkMethod === 'pairing_code' ? 'selected' : ''}>Pairing code</option>
        <option value="qr" ${settings.waLinkMethod === 'qr' ? 'selected' : ''}>QR</option>
      </select></label>
      <label>Pairing phone<input name="waPairingPhoneNumber" type="tel" inputmode="tel" autocomplete="tel" value="${escapeAttr(settings.waPairingPhoneNumber)}"></label>
      <label class="check"><input name="waPairingCodeShowNotification" type="checkbox" ${settings.waPairingCodeShowNotification ? 'checked' : ''}>Show pairing notification</label>
      <label>Pairing interval ms<input name="waPairingCodeIntervalMs" type="number" min="1" value="${settings.waPairingCodeIntervalMs}"></label>
      <div class="actions span-2">
        <button type="submit">Save</button>
        <button id="startBot" type="button" class="primary">Compose Start Bot</button>
        <button id="stopBot" type="button" class="danger">Compose Stop Bot</button>
      </div>
    </form>
  `;
}

function whatsappConnectionSettingsForm(instance) {
  const settings = instance.settings;
  return `
    <form id="whatsappSettingsForm" data-whatsapp-profile-settings-form data-env-file="${escapeAttr(instance.envFile)}" class="form-grid">
      <label class="check span-2"><input name="enableWhatsappRuntime" type="checkbox" ${settings.enableWhatsappRuntime ? 'checked' : ''}>WhatsApp runtime</label>
      <label class="check span-2"><input name="startOnOperatorConsoleBoot" type="checkbox" ${settings.startOnOperatorConsoleBoot ? 'checked' : ''}>Start when operator console starts</label>
      <label>Link method<select name="waLinkMethod">
        <option value="pairing_code" ${settings.waLinkMethod === 'pairing_code' ? 'selected' : ''}>Pairing code</option>
        <option value="qr" ${settings.waLinkMethod === 'qr' ? 'selected' : ''}>QR</option>
      </select></label>
      <label>Pairing phone<input name="waPairingPhoneNumber" type="tel" inputmode="tel" autocomplete="tel" value="${escapeAttr(settings.waPairingPhoneNumber)}"></label>
      <label class="check"><input name="waPairingCodeShowNotification" type="checkbox" ${settings.waPairingCodeShowNotification ? 'checked' : ''}>Show pairing notification</label>
      <label>Pairing interval ms<input name="waPairingCodeIntervalMs" type="number" min="1" value="${settings.waPairingCodeIntervalMs}"></label>
      <span class="control-save-status muted span-2" aria-live="polite">Auto-save</span>
    </form>
  `;
}

function renderWhatsAppAccountCards(profiles, connections) {
  const groups = botAccountGroups(profiles);
  if (!groups.length) return '<p class="muted">No WhatsApp accounts are configured yet.</p>';
  return `<div class="wa-account-grid">${groups.map((group) => whatsappAccountCard(group, profiles, connections)).join('')}</div>`;
}

function botAccountGroups(profiles) {
  const byAccount = new Map();
  for (const profile of profiles || []) {
    const accountId = profile.botAccountId || profile.botProfileId;
    if (!byAccount.has(accountId)) {
      byAccount.set(accountId, {
        id: accountId,
        displayName: accountDisplayLabel(profile),
        primary: profile,
        profiles: []
      });
    }
    const group = byAccount.get(accountId);
    group.profiles.push(profile);
    if (!group.primary?.botAccountDisplayName && profile.botAccountDisplayName) {
      group.primary = profile;
      group.displayName = accountDisplayLabel(profile);
    }
  }
  return [...byAccount.values()].sort((left, right) => left.displayName.localeCompare(right.displayName));
}

function whatsappAccountCard(group, allProfiles, connections) {
  const linked = group.profiles.filter((profile) => connections[profile.envFile]?.runtimeStatus?.whatsappReady).length;
  return `
    <article class="mini-card wa-account-card">
      <div class="account-card-head">
        <div>
          <h3>${escapeHtml(group.displayName)}</h3>
          <p class="muted">${escapeHtml(group.id)} - ${group.profiles.length} bot profiles</p>
        </div>
        ${statusPill(linked ? `${linked} linked` : 'not linked', linked ? 'ok' : 'warn')}
      </div>
      ${accountNameForm(group.primary)}
      ${accountAddProfileForm(group, allProfiles)}
      <div class="wa-profile-list">
        ${group.profiles.map((profile) => whatsappAccountProfileRow(group, profile, connections[profile.envFile])).join('')}
      </div>
    </article>
  `;
}

function accountAddProfileForm(group, allProfiles) {
  const movable = (allProfiles || []).filter((profile) => profile.botAccountId !== group.id && !profile.bot.running);
  if (!movable.length) {
    return '<p class="muted">No stopped profiles are available to add.</p>';
  }
  return `
    <form data-account-add-profile-form data-bot-account-id="${escapeAttr(group.id)}" data-bot-account-display-name="${escapeAttr(group.displayName)}" class="compact-form">
      <label>Add bot profile<select name="envFile">
        ${movable.map((profile) => `<option value="${escapeAttr(profile.envFile)}">${escapeHtml(profileDisplayLabel(profile))} (${escapeHtml(profile.envFile)})</option>`).join('')}
      </select></label>
      <button type="submit">Add</button>
    </form>
  `;
}

function whatsappAccountProfileRow(group, profile, connection) {
  const runtime = connection?.runtimeStatus;
  const bridge = connection?.bridge || {};
  const canMove = !profile.bot.running;
  const isOwnAccount = profile.botAccountId === profile.botProfileId;
  return `
    <div class="wa-account-profile-row">
      <div class="wa-profile-row-head">
        <div>
          <b>${escapeHtml(profileDisplayLabel(profile))}</b>
          <span class="muted">${escapeHtml(profile.envFile)} - ${escapeHtml(profile.botProfileId)}</span>
        </div>
        <div class="meta-row">
          ${connectionStatusPill(connection)}
          ${profile.bot.running ? statusPill('running', 'ok') : statusPill('stopped')}
        </div>
      </div>
      ${runtime?.botWid ? `<p class="muted">Linked WID ${escapeHtml(runtime.botWid)}</p>` : ''}
      ${connection?.runtimeStatusError ? `<p class="warning">${escapeHtml(connection.runtimeStatusError.message)}</p>` : ''}
      ${connection?.error ? `<p class="warning">${escapeHtml(connection.error)}</p>` : ''}
      <div class="wa-pairing-surface">
        ${pairingCodeBlock(runtime)}
        ${qrCodeBlock(runtime)}
      </div>
      ${whatsappConnectionSettingsForm(profile)}
      <div class="actions profile-actions">
        <button type="button" data-whatsapp-action="start-pairing" data-env-file="${escapeAttr(profile.envFile)}" data-bot-running="${profile.bot.running ? 'true' : 'false'}" data-bridge-reachable="${bridge.healthReachable ? 'true' : 'false'}" data-runtime-state="${escapeAttr(runtime?.state || '')}" data-link-method="${escapeAttr(profile.settings.waLinkMethod)}" data-pair-label="Pair" class="primary">Pair</button>
        <button type="button" data-whatsapp-action="whatsapp.session.unpair" data-env-file="${escapeAttr(profile.envFile)}" data-bot-running="${profile.bot.running ? 'true' : 'false'}" data-bridge-reachable="${bridge.healthReachable ? 'true' : 'false'}" class="danger">Unpair</button>
        <button type="button" data-remove-profile-account data-env-file="${escapeAttr(profile.envFile)}" data-bot-profile-id="${escapeAttr(profile.botProfileId)}" data-bot-profile-name="${escapeAttr(profileDisplayLabel(profile))}" ${canMove && !isOwnAccount ? '' : 'disabled'}>Remove from account</button>
      </div>
    </div>
  `;
}

function connectionStatusPill(connection) {
  if (!connection || connection.error) return statusPill('status unavailable', 'danger');
  const runtime = connection.runtimeStatus;
  if (runtime?.whatsappReady) return statusPill('linked', 'ok');
  if (runtime?.pairingCode || runtime?.qrCode) return statusPill('pairing active', 'warn');
  if (connection.bridge?.healthReachable) return statusPill('runtime ready', 'warn');
  if (connection.bot?.running) return statusPill('bridge unavailable', 'danger');
  return statusPill('stopped');
}

function renderBotProfileManager(profiles) {
  if (!profiles?.length) return '<p class="muted">No bot profiles are configured yet.</p>';
  const accounts = botAccountGroups(profiles);
  return `<div class="bot-profile-manager-list">${profiles.map((profile) => botProfileManagerRow(profile, accounts)).join('')}</div>`;
}

function botProfileManagerRow(profile, accounts) {
  const deleteControl = profile.envFile === '.env'
    ? '<span class="pill">Base profile</span>'
    : `<button type="button" data-profile-action="delete" data-env-file="${escapeAttr(profile.envFile)}" class="danger" ${profile.bot.running ? 'disabled' : ''}>Delete</button>`;
  return `
    <article class="bot-profile-manager-row">
      <div>
        <h3>${escapeHtml(profileDisplayLabel(profile))}</h3>
        <p class="muted">${escapeHtml(profile.envFile)} - ${escapeHtml(profile.appBaseUrl)}</p>
      </div>
      ${profileNameForm(profile)}
      ${profileAccountAssignmentForm(profile, accounts)}
      <div class="actions profile-actions">
        <button type="button" data-profile-action="start" data-env-file="${escapeAttr(profile.envFile)}">Start</button>
        <button type="button" data-profile-action="stop" data-env-file="${escapeAttr(profile.envFile)}" class="danger">Stop</button>
        <button type="button" data-profile-action="restart" data-env-file="${escapeAttr(profile.envFile)}">Restart</button>
        ${deleteControl}
      </div>
    </article>
  `;
}

function profileAccountAssignmentForm(profile, accounts) {
  return `
    <form data-profile-account-form data-env-file="${escapeAttr(profile.envFile)}" class="compact-form">
      <label>Bot account<select name="botAccountId" ${profile.bot.running ? 'disabled' : ''}>
        ${accounts.map((account) => `<option value="${escapeAttr(account.id)}" ${account.id === profile.botAccountId ? 'selected' : ''}>${escapeHtml(account.displayName)} (${escapeHtml(account.id)})</option>`).join('')}
      </select></label>
      <button type="submit" ${profile.bot.running ? 'disabled' : ''}>Move</button>
    </form>
  `;
}

function createProfileForm(profiles = { profiles: [] }) {
  return createBotProfileForm(profiles);
}

function createBotProfileForm(profiles = { profiles: [] }) {
  const profileList = profiles.profiles || [];
  const defaults = createProfileDefaults(profileList);
  const accounts = botAccountGroups(profileList);
  return `
    <form id="createProfileForm" class="form-grid"
      data-default-bot-account-name="${escapeAttr(defaults.botAccountName)}"
      data-default-bot-account-id="${escapeAttr(defaults.botAccountId)}"
      data-default-bot-profile-id="${escapeAttr(defaults.botProfileId)}"
      data-default-bot-profile-name="${escapeAttr(defaults.botProfileName)}"
      data-default-env-file="${escapeAttr(defaults.envFile)}"
      data-default-app-port="${escapeAttr(defaults.appPort)}"
      data-default-app-base-url="${escapeAttr(defaults.appBaseUrl)}"
      data-default-auth-path="${escapeAttr(defaults.waLocalAuthPath)}">
      <datalist id="botAccountIdOptions">
        ${accounts.map((account) => `<option value="${escapeAttr(account.id)}">${escapeHtml(account.displayName)}</option>`).join('')}
      </datalist>
      <label>Profile name<input name="botProfileDisplayName" data-default-placeholder="${escapeAttr(defaults.botProfileName)}" placeholder="${escapeAttr(defaults.botProfileName)}"></label>
      <label>Profile ID<input name="botProfileId" data-default-placeholder="${escapeAttr(defaults.botProfileId)}" placeholder="${escapeAttr(defaults.botProfileId)}"></label>
      <label>Bot account ID<input name="botAccountId" list="botAccountIdOptions" data-default-placeholder="${escapeAttr(defaults.botAccountId)}" placeholder="${escapeAttr(defaults.botAccountId)}"></label>
      <label>Account name<input name="botAccountDisplayName" data-default-placeholder="${escapeAttr(defaults.botAccountName)}" placeholder="${escapeAttr(defaults.botAccountName)}"></label>
      <label>Env file<input name="envFile" data-default-placeholder="${escapeAttr(defaults.envFile)}" placeholder="${escapeAttr(defaults.envFile)}"></label>
      <label>App port<input name="appPort" type="number" min="1" max="65535" value="${escapeAttr(defaults.appPort)}" required></label>
      <label>App base URL<input name="appBaseUrl" data-default-placeholder="${escapeAttr(defaults.appBaseUrl)}" placeholder="${escapeAttr(defaults.appBaseUrl)}"></label>
      <label>Local auth path<input name="waLocalAuthPath" data-default-placeholder="${escapeAttr(defaults.waLocalAuthPath)}" placeholder="${escapeAttr(defaults.waLocalAuthPath)}"></label>
      <label>Link method<select name="waLinkMethod"><option value="pairing_code">Pairing code</option><option value="qr">QR</option></select></label>
      <label class="check"><input name="enableWhatsappRuntime" type="checkbox" checked>WhatsApp runtime</label>
      <label class="check"><input name="startOnOperatorConsoleBoot" type="checkbox">Start when operator console starts</label>
      <label class="check"><input name="waPairingCodeShowNotification" type="checkbox" checked>Show pairing notification</label>
      <label>Pairing phone<input name="waPairingPhoneNumber" type="tel" inputmode="tel" autocomplete="tel"></label>
      <label>Pairing interval ms<input name="waPairingCodeIntervalMs" type="number" min="1" value="180000"></label>
      <div class="actions span-2"><button type="submit" class="primary">Create</button></div>
    </form>
  `;
}

function createProfileDefaults(profiles) {
  const accountCount = unique((profiles || []).map((profile) => profile.botAccountId)).length;
  const index = accountCount + 1;
  const botAccountName = `Bot${index}`;
  const botProfileId = safeId(botAccountName || `Bot${index}`);
  const appPort = nextProfilePort(profiles);
  return {
    botAccountName,
    botAccountId: botProfileId,
    botProfileId,
    botProfileName: botAccountName,
    envFile: `.env.${botProfileId}`,
    appPort,
    appBaseUrl: `http://host.docker.internal:${appPort}`,
    waLocalAuthPath: `/app/data/wwebjs_auth/${botProfileId}`
  };
}

function nextProfilePort(profiles) {
  const ports = (profiles || []).map((profile) => Number(profile.appPort)).filter((port) => Number.isInteger(port) && port > 0);
  return Math.max(3210, ...ports.map((port) => port + 1));
}

function safeId(value) {
  return String(value || 'bot')
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'bot';
}

function profileTable(profiles) {
  return simpleTable(profiles.map((profile) => ({
    botAccount: accountDisplayLabel(profile),
    botProfile: profileDisplayLabel(profile),
    botAccountId: profile.botAccountId,
    botProfileId: profile.botProfileId,
    envFile: profile.envFile,
    appPort: profile.appPort,
    runtime: profile.settings.enableWhatsappRuntime ? 'whatsapp-web.js' : 'mock',
    startOnConsoleBoot: profile.settings.startOnOperatorConsoleBoot ? 'yes' : 'no',
    status: profile.bot.running ? 'running' : 'stopped',
    task: profile.bot.task || '',
    logPath: profile.logPath
  })), ['botProfileId', 'envFile', 'appPort', 'runtime', 'startOnConsoleBoot', 'status', 'task', 'logPath']);
}

function groupTable(groups) {
  return simpleTable(groups, ['displayName', 'chatId', 'enrollmentStatus', 'managementMode', 'scopes', 'latestCapability', 'updatedAt']);
}

function selectCurrentGroupsScope(scopes) {
  if (!scopes?.length) {
    state.currentScopeId = null;
    return '';
  }
  if (state.currentScopeId && scopes.some((scope) => scope.id === state.currentScopeId)) {
    return state.currentScopeId;
  }
  const preferred = scopes.find((scope) => scope.kind !== 'GLOBAL') || scopes[0];
  state.currentScopeId = preferred.id;
  return state.currentScopeId;
}

function renderCurrentScopeGroupInventory(groupsResult, scopes, currentScopeId) {
  if (!groupsResult?.ok) {
    return `<p>${escapeHtml(groupsResult?.filter || 'filter')} is not a known filter.</p>`;
  }
  const selectedScope = scopes.find((scope) => scope.id === currentScopeId) || null;
  const groups = groupsResult.groups || [];
  return `
    <div class="group-scope-toolbar">
      <label>Current scope<select id="currentScopeSelect" ${scopes.length ? '' : 'disabled'}>
        ${scopes.map((scope) => `<option value="${escapeAttr(scope.id)}" ${scope.id === currentScopeId ? 'selected' : ''}>${escapeHtml(scope.name)} (${escapeHtml(scope.kind)})</option>`).join('')}
      </select></label>
      <button id="refreshGroupsButton" type="button" class="primary" data-group-action="group.discover">Refresh List</button>
    </div>
    ${selectedScope ? `<p class="muted">Current scope: ${escapeHtml(selectedScope.name)} (${escapeHtml(selectedScope.id)}).</p>` : '<p class="warning">Create a scope before adding groups.</p>'}
    <pre id="groupsActionResult" class="compact-pre">${escapeHtml(state.groupsActionResult)}</pre>
    ${groups.length ? `<div class="scope-group-inventory">${groups.map((group) => currentScopeGroupRow(group, currentScopeId)).join('')}</div>` : '<p class="muted">No groups are in the registry. Refresh the list after the bot runtime is running.</p>'}
  `;
}

function currentScopeGroupRow(group, currentScopeId) {
  const attached = Boolean(currentScopeId && (group.scopes || []).some((scope) => scope.id === currentScopeId));
  const scopeNames = (group.scopes || []).map((scope) => scope.name || scope.id).join(', ') || 'none';
  const canChange = Boolean(currentScopeId);
  return `
    <div class="scope-group-inventory-row">
      <div class="scope-group-main">
        <b>${escapeHtml(group.displayName || group.chatId)}</b>
        <span class="muted">${escapeHtml(group.chatId)}</span>
        <span class="muted">Scopes: ${escapeHtml(scopeNames)}</span>
      </div>
      <div class="scope-group-status">
        ${statusPill(group.enrollmentStatus || 'unknown', group.enrollmentStatus === 'ENROLLED' ? 'ok' : '')}
        ${statusPill(group.managementMode || 'unknown')}
        ${group.latestCapability?.botIsMember === false ? statusPill('bot not member', 'warn') : ''}
      </div>
      <button
        type="button"
        data-current-scope-group-action="${attached ? 'remove' : 'add'}"
        data-scope-id="${escapeAttr(currentScopeId || '')}"
        data-chat-id="${escapeAttr(group.chatId)}"
        class="${attached ? 'danger' : ''}"
        ${canChange ? '' : 'disabled'}>
        ${attached ? 'Remove' : 'Add'}
      </button>
    </div>
  `;
}

function wireCurrentScopeGroupInventory() {
  document.getElementById('currentScopeSelect')?.addEventListener('change', (event) => {
    state.currentScopeId = event.currentTarget.value;
    void renderGroupsScopes();
  });
  document.getElementById('refreshGroupsButton')?.addEventListener('click', () => runGroupsAction('group.discover'));
  for (const button of nodes.content.querySelectorAll('[data-current-scope-group-action]')) {
    button.addEventListener('click', () => changeCurrentScopeGroupMembership(button));
  }
}

async function changeCurrentScopeGroupMembership(button) {
  const { currentScopeGroupAction, scopeId, chatId } = button.dataset;
  if (!scopeId || !chatId || !currentScopeGroupAction) return;
  const actionId = currentScopeGroupAction === 'remove' ? 'group.detach' : 'group.attach';
  if (!confirm(`${currentScopeGroupAction === 'remove' ? 'Remove' : 'Add'} ${chatId} ${currentScopeGroupAction === 'remove' ? 'from' : 'to'} scope ${scopeId}?`)) return;
  button.disabled = true;
  try {
    await operatorAction(actionId, { scopeId, chatId, confirm: true });
    toast(currentScopeGroupAction === 'remove' ? 'Group removed from current scope.' : 'Group added to current scope.');
    await renderGroupsScopes();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function scopeInventory(scopes) {
  return simpleTable((scopes || []).map((scope) => ({
    kind: scope.kind,
    name: scope.name,
    id: scope.id,
    parent: scope.parentName ? `${scope.parentName} (${scope.parentScopeId})` : scope.parentScopeId || '',
    groups: scope.groups?.length ?? scope.groupCount ?? 0,
    plugins: `${enabledCount(scope.pluginInstances)} / ${(scope.pluginInstances || []).length}`,
    permissions: (scope.roleAssignments || []).length + (scope.permissionOverrides || []).length,
    language: (scope.languagePacks || []).length + (scope.localePreferences || []).length,
    audit: (scope.auditLogs || []).length,
    createdAt: scope.createdAt
  })), ['kind', 'name', 'id', 'parent', 'groups', 'plugins', 'permissions', 'language', 'audit', 'createdAt']);
}

function renderScopeCards(scopes, roles, archivePolicy, pluginStore, languageData) {
  if (!scopes?.length) return '<p class="muted">No scopes found.</p>';
  return `<div class="scope-card-grid">${scopes.map((scope) => scopeCard(scope, roles, archivePolicy, pluginStore, languageData)).join('')}</div>`;
}

function scopeCard(scope, roles, archivePolicy, pluginStore, languageData) {
  const permissionCount = (scope.roleAssignments || []).length + (scope.permissionOverrides || []).length;
  return `
    <article class="scope-card" data-scope-card="${escapeAttr(scope.id)}">
      <div class="scope-card-head">
        <div>
          <h3>${escapeHtml(scope.name)}</h3>
          <p class="muted">${escapeHtml(scope.kind)} - ${escapeHtml(scope.id)}</p>
        </div>
        <div class="scope-counts">
          ${statusPill(`${scope.groups?.length ?? scope.groupCount ?? 0} groups`)}
          ${statusPill(`${enabledCount(scope.pluginInstances)} plugins`, enabledCount(scope.pluginInstances) ? 'ok' : '')}
          ${statusPill(`${permissionCount} permissions`)}
        </div>
      </div>
      ${scopeCardSection('Attached Groups', renderScopeAttachedGroups(scope))}
      ${scopeCardSection('Plugins', renderScopePlugins(scope, pluginStore))}
      ${scopeCardSection('Roles', renderScopeRoles(scope, roles))}
      ${scopeCardSection('Language', renderScopeLanguage(scope, languageData))}
      ${scopeCardSection('Chat Archive', renderScopeChatArchive(scope, archivePolicy))}
      ${scopeCardSection('FlowSession', renderScopeFlowSessions(scope))}
      ${scopeCardSection('PermissionOverride', renderScopePermissionOverrides(scope))}
      ${scopeCardSection('IdentityAccessRecord', renderScopeAccessRecords(scope))}
      ${scopeCardSection('CommunityInheritancePolicy', renderScopeCommunityPolicies(scope))}
    </article>
  `;
}

function scopeCardSection(title, body) {
  return `<section class="scope-card-section"><h4>${escapeHtml(title)}</h4>${body}</section>`;
}

function renderScopeAttachedGroups(scope) {
  const rows = orderedScopeGroups(scope);
  if (!rows.length) return '<p class="muted">No groups attached.</p>';
  return `
    <div class="scope-group-list">
      ${rows.map(({ group, child }) => `
        <div class="scope-group-row ${child ? 'scope-child-group' : ''}">
          <span>
            <b>${escapeHtml(group.displayName || group.chatId)}</b>
            <small>${escapeHtml(group.chatId)}${group.communityMetadata?.linkedParentChatId ? ` parent ${escapeHtml(group.communityMetadata.linkedParentChatId)}` : ''}</small>
          </span>
        </div>
      `).join('')}
    </div>
  `;
}

function orderedScopeGroups(scope) {
  const groups = [...(scope.groups || [])].sort(compareGroupNames);
  const byParent = new Map();
  const groupIds = new Set(groups.map((group) => group.chatId));
  for (const group of groups) {
    const parentId = group.communityMetadata?.linkedParentChatId;
    if (!parentId || !groupIds.has(parentId)) continue;
    byParent.set(parentId, [...(byParent.get(parentId) || []), group]);
  }
  const emitted = new Set();
  const rows = [];
  const appendGroup = (group, child = false) => {
    if (emitted.has(group.chatId)) return;
    emitted.add(group.chatId);
    rows.push({ group, child });
    for (const nested of (byParent.get(group.chatId) || []).sort(compareGroupNames)) {
      appendGroup(nested, true);
    }
  };
  for (const group of groups) {
    const parentId = group.communityMetadata?.linkedParentChatId;
    if (!parentId || !groupIds.has(parentId)) appendGroup(group, false);
  }
  for (const group of groups) appendGroup(group, false);
  return rows;
}

function compareGroupNames(left, right) {
  return String(left.displayName || left.chatId).localeCompare(String(right.displayName || right.chatId));
}

function renderScopePlugins(scope, pluginStore) {
  const plugins = scopePluginRows(scope, pluginStore);
  if (!plugins.length) return '<p class="muted">No downloaded plugins are available.</p>';
  return `<div class="scope-plugin-list">${plugins.map((plugin) => scopePluginRow(scope, plugin)).join('')}</div>`;
}

function scopePluginRows(scope, pluginStore) {
  const configured = new Map((scope.pluginInstances || []).map((instance) => [instance.pluginId, instance]));
  const installed = (pluginStore?.plugins || []).filter((plugin) => plugin.installed);
  if (!installed.length) {
    return (scope.pluginInstances || []).map((instance) => ({
      pluginId: instance.pluginId,
      name: instance.pluginId,
      instance
    }));
  }
  return installed.map((plugin) => ({
    ...plugin,
    instance: configured.get(plugin.pluginId) || null
  }));
}

function scopePluginRow(scope, plugin) {
  const instance = plugin.instance || (scope.pluginInstances || []).find((candidate) => candidate.pluginId === plugin.pluginId) || null;
  const enabled = Boolean(instance?.enabled);
  return `
    <div class="scope-plugin-row">
      <div class="scope-plugin-title">
        <span>
          <b>${escapeHtml(pluginDisplayName(plugin))}</b>
          <small>${escapeHtml(plugin.pluginId)}</small>
        </span>
        ${statusPill(enabled ? 'Enabled' : 'Disabled', enabled ? 'ok' : '')}
      </div>
      <div class="actions scope-card-actions">
        <button type="button" data-scope-plugin-action="${enabled ? 'disable' : 'enable'}" data-scope-id="${escapeAttr(scope.id)}" data-plugin-id="${escapeAttr(plugin.pluginId)}">${enabled ? 'Disable' : 'Enable'}</button>
      </div>
      ${instance ? renderScopePluginConfig(scope, instance) : '<p class="muted">Enable this plugin before editing its scope config.</p>'}
      ${renderScopePluginQuotas(scope, plugin.pluginId)}
    </div>
  `;
}

function renderScopePluginConfig(scope, plugin) {
  const config = normalizeRecord(plugin.configJson);
  const entries = Object.entries(config);
  if (!entries.length) return '<p class="muted">No configurable quota/config fields reported.</p>';
  return `
    <form class="scope-plugin-config-form" data-scope-plugin-config data-scope-id="${escapeAttr(scope.id)}" data-plugin-id="${escapeAttr(plugin.pluginId)}">
      ${entries.map(([key, value]) => pluginConfigField(key, value)).join('')}
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <span class="control-save-status muted span-all" aria-live="polite">Auto-save on blur/change</span>
    </form>
  `;
}

function pluginConfigField(key, value) {
  const kind = pluginConfigInputKind(key, value);
  const serialized = serializePluginConfigValue(value);
  if (kind === 'boolean') {
    return `
      <label class="check">
        <input type="checkbox" data-scope-plugin-config-input data-config-key="${escapeAttr(key)}" data-config-kind="boolean" data-last-value="${escapeAttr(serialized)}" ${value ? 'checked' : ''}>
        ${escapeHtml(key)}
      </label>
    `;
  }
  if (kind === 'json') {
    return `
      <label class="span-all">${escapeHtml(key)}
        <textarea rows="3" data-scope-plugin-config-input data-config-key="${escapeAttr(key)}" data-config-kind="json" data-last-value="${escapeAttr(serialized)}">${escapeHtml(JSON.stringify(value, null, 2))}</textarea>
      </label>
    `;
  }
  return `
    <label>${escapeHtml(key)}
      <input type="${kind === 'number' ? 'number' : 'text'}" data-scope-plugin-config-input data-config-key="${escapeAttr(key)}" data-config-kind="${escapeAttr(kind)}" data-last-value="${escapeAttr(serialized)}" value="${escapeAttr(serialized)}">
    </label>
  `;
}

function pluginConfigInputKind(key, value) {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (value && typeof value === 'object') return 'json';
  return /quota|limit|max|min|count|ttl|retention|timeout|days|seconds/i.test(key) ? 'number' : 'text';
}

function renderScopePluginQuotas(scope, pluginId) {
  const rows = (scope.pluginQuotaUsages || []).filter((usage) => usage.pluginId === pluginId);
  if (!rows.length) return '<p class="muted">No Plugin Quotas usage reported.</p>';
  return `
    <div class="scope-quota-list" aria-label="Plugin Quotas">
      ${rows.map((usage) => `
        <div class="scope-quota-row">
          <span><b>${escapeHtml(usage.provider)}</b><small>${escapeHtml(usage.periodKind)}:${escapeHtml(usage.periodKey)} - ${escapeHtml(identityText(usage.identity))}</small></span>
          <span class="pill">${escapeHtml(usage.requestCount)} requests</span>
        </div>
      `).join('')}
    </div>
  `;
}

function renderScopeRoles(scope, roles) {
  const assignments = scope.roleAssignments || [];
  if (!assignments.length) return '<p class="muted">No role assignments.</p>';
  const names = roleNames(roles, assignments);
  return `
    <div class="scope-role-list">
      ${assignments.map((assignment) => scopeRoleRow(scope, assignment, names)).join('')}
    </div>
  `;
}

function scopeRoleRow(scope, assignment, names) {
  const targetWid = assignment.identity?.wid || '';
  const currentRole = assignment.roleName || '';
  const options = unique([currentRole, ...names].filter(Boolean));
  return `
    <form class="scope-role-row" data-scope-role-form>
      <span>
        <b>${escapeHtml(identityText(assignment.identity) || targetWid)}</b>
        <small>${escapeHtml(targetWid)}</small>
      </span>
      <label>Role<select data-scope-role-select data-scope-id="${escapeAttr(scope.id)}" data-target-wid="${escapeAttr(targetWid)}" data-current-role="${escapeAttr(currentRole)}">
        ${options.map((roleName) => `<option value="${escapeAttr(roleName)}" ${roleName === currentRole ? 'selected' : ''}>${escapeHtml(roleName)}</option>`).join('')}
      </select></label>
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <span class="control-save-status muted span-all" aria-live="polite"></span>
    </form>
  `;
}

function roleNames(roles, assignments) {
  return unique([
    ...(roles || []).map((role) => role.name || role.roleName || role.id).filter(Boolean),
    ...(assignments || []).map((assignment) => assignment.roleName).filter(Boolean)
  ]).sort((left, right) => left.localeCompare(right));
}

function renderScopeLanguage(scope, languageData) {
  if (languageData?.error) {
    return `<p class="muted">${escapeHtml(languageData.error)}</p>`;
  }
  const currentPreference = (scope.localePreferences || [])[0] || languagePreference(languageData, 'SCOPE', scope.id);
  const currentLocale = currentPreference?.locale || languageData?.defaultLocale || scope.languagePacks?.[0]?.locale || '';
  const packRows = (scope.languagePacks || []).map((pack) => `${pack.locale}: ${pack.displayName || pack.packId}@${pack.version}`);
  const preferenceRows = (scope.localePreferences || []).map((preference) => `Preference ${preference.locale}`);
  const rows = [...packRows, ...preferenceRows];
  if (!currentLocale) return '<p class="muted">No language locales available.</p>';
  return `
    <form class="scope-language-form" data-scope-language-form data-scope-id="${escapeAttr(scope.id)}">
      <label>Scope language
        <select data-scope-language-select data-scope-id="${escapeAttr(scope.id)}" data-current-locale="${escapeAttr(currentLocale)}">
          ${scopeLanguageLocaleOptions(scope, languageData, currentLocale)}
        </select>
      </label>
      <p class="meta-row">
        ${currentPreference ? statusPill(`scope ${currentPreference.locale}`, 'ok') : statusPill(`platform/default ${currentLocale}`)}
      </p>
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <span class="control-save-status muted span-all" aria-live="polite">Auto-save on change</span>
    </form>
    ${rows.length ? `<ul class="scope-compact-list">${rows.map((row) => `<li>${escapeHtml(row)}</li>`).join('')}</ul>` : '<p class="muted">No language rows.</p>'}
  `;
}

function scopeLanguageLocaleOptions(scope, languageData, selectedLocale) {
  return scopeLanguageLocaleChoices(scope, languageData, selectedLocale).map((choice) => `
    <option
      value="${escapeAttr(choice.locale)}"
      ${choice.locale === selectedLocale ? 'selected' : ''}
      ${choice.sourcePath ? `data-scope-language-source-path="${escapeAttr(choice.sourcePath)}"` : ''}
    >${escapeHtml(choice.label)}</option>
  `).join('');
}

function scopeLanguageLocaleChoices(scope, languageData, selectedLocale = '') {
  const defaultLocale = languageData?.defaultLocale || '';
  const choicesByLocale = new Map();
  if (defaultLocale) {
    choicesByLocale.set(defaultLocale, {
      locale: defaultLocale,
      label: `${defaultLocale} - built-in`
    });
  }
  for (const pack of (scope.languagePacks || []).filter((candidate) => candidate.enabled)) {
    choicesByLocale.set(pack.locale, {
      locale: pack.locale,
      label: languageChoiceLabel(pack.locale, pack.displayName || pack.packId)
    });
  }
  for (const sourcePack of scopeInstallableSourcePacks(scope, languageData)) {
    const existing = choicesByLocale.get(sourcePack.locale);
    if (existing) continue;
    choicesByLocale.set(sourcePack.locale, {
      locale: sourcePack.locale,
      label: languageChoiceLabel(sourcePack.locale, sourcePack.displayName || sourcePack.packId || sourcePack.directoryName, 'install'),
      sourcePath: sourcePack.sourcePath
    });
  }
  if (selectedLocale && !choicesByLocale.has(selectedLocale)) {
    choicesByLocale.set(selectedLocale, {
      locale: selectedLocale,
      label: `${selectedLocale} - saved preference`
    });
  }
  return [...choicesByLocale.values()].sort((left, right) => {
    if (left.locale === defaultLocale) return -1;
    if (right.locale === defaultLocale) return 1;
    return left.locale.localeCompare(right.locale);
  });
}

function scopeInstallableSourcePacks(scope, languageData) {
  const enabledScopeLocales = new Set((scope.languagePacks || [])
    .filter((pack) => pack.enabled)
    .map((pack) => pack.locale));
  return (languageData?.sourcePacks || [])
    .filter((pack) => pack.valid && pack.locale && pack.sourcePath)
    .filter((pack) => !enabledScopeLocales.has(pack.locale))
    .filter((pack) => !sourcePackInstalledInScope(pack, scope.id));
}

function sourcePackInstalledInScope(pack, scopeId) {
  return (pack.installedScopes || []).some((scope) =>
    scope.kind === 'SCOPE' &&
    scope.subjectId === scopeId &&
    scope.enabled
  );
}

function languageChoiceLabel(locale, label, suffix = '') {
  return `${locale}${label ? ` - ${label}` : ''}${suffix ? ` (${suffix})` : ''}`;
}

function renderScopeChatArchive(scope, archivePolicy) {
  if (!archivePolicy) return '<p class="muted">Chat Archive policy is unavailable.</p>';
  const policy = normalizeRecord(archivePolicy);
  const automatic = policy.archiveAllManagedGroups !== false;
  const scopeIds = Array.isArray(archivePolicy.scopeIds) ? archivePolicy.scopeIds : [];
  const included = scopeIds.includes(scope.id);
  const scopePolicy = scopeArchivePolicy(policy, scope.id);
  const retentionDays = policy.retentionDays || 90;
  return `
    <form class="scope-archive-form" data-scope-archive-form data-scope-id="${escapeAttr(scope.id)}">
      <label class="check"><input type="checkbox" data-scope-archive-toggle ${automatic || included ? 'checked' : ''} ${automatic ? 'disabled' : ''}>Archive this scope</label>
      <label>Retention days
        <input type="number" min="1" max="3650" value="${escapeAttr(retentionDays)}" data-scope-archive-policy-input data-policy-key="retentionDays" data-policy-kind="number" data-last-value="${escapeAttr(String(retentionDays))}">
      </label>
      <label class="check"><input type="checkbox" data-scope-archive-policy-input data-policy-key="includeCommands" data-policy-kind="boolean" data-dangerous="true" data-last-value="${escapeAttr(String(Boolean(scopePolicy.includeCommands)))}" ${scopePolicy.includeCommands ? 'checked' : ''}>Include commands</label>
      <label class="check"><input type="checkbox" data-scope-archive-policy-input data-policy-key="includeBotMessages" data-policy-kind="boolean" data-dangerous="true" data-last-value="${escapeAttr(String(Boolean(scopePolicy.includeBotMessages)))}" ${scopePolicy.includeBotMessages ? 'checked' : ''}>Include bot messages</label>
      <label class="check"><input type="checkbox" data-scope-archive-policy-input data-policy-key="includePrivateChats" data-policy-kind="boolean" data-dangerous="true" data-last-value="${escapeAttr(String(Boolean(scopePolicy.includePrivateChats)))}" ${scopePolicy.includePrivateChats ? 'checked' : ''}>Include private chats</label>
      <div class="scope-inline-meta">
        <span class="pill ${automatic ? 'ok' : ''}" data-scope-archive-enabled>${automatic ? 'Automatic capture' : 'Manual capture'}</span>
        <span class="pill ${automatic || included ? 'ok' : ''}" data-scope-archive-included>${automatic ? 'Automatic capture' : included ? 'Scope archived' : 'Scope not archived'}</span>
        <span class="pill" data-scope-archive-retention>${escapeHtml(retentionDays)} retention days</span>
      </div>
      <div class="control-validation danger-text span-all" aria-live="polite"></div>
      <span class="control-save-status muted span-all" aria-live="polite"></span>
    </form>
  `;
}

function renderScopeFlowSessions(scope) {
  const rows = scope.flowSessions || [];
  if (!rows.length) return '<p class="muted">No FlowSession rows.</p>';
  return simpleTable(rows.map((session) => ({
    type: session.flowType,
    chat: session.chatId,
    status: session.status,
    expiresAt: session.expiresAt,
    updatedAt: session.updatedAt
  })), ['type', 'chat', 'status', 'expiresAt', 'updatedAt']);
}

function renderScopePermissionOverrides(scope) {
  const rows = scope.permissionOverrides || [];
  if (!rows.length) return '<p class="muted">No PermissionOverride rows.</p>';
  return simpleTable(rows.map((override) => ({
    identity: identityText(override.identity),
    permission: override.permissionAction,
    effect: override.effect,
    expiresAt: override.expiresAt,
    createdAt: override.createdAt
  })), ['identity', 'permission', 'effect', 'expiresAt', 'createdAt']);
}

function renderScopeAccessRecords(scope) {
  const rows = scope.accessRecords || [];
  if (!rows.length) return '<p class="muted">No IdentityAccessRecord rows.</p>';
  return simpleTable(rows.map((record) => ({
    identity: identityText(record.identity),
    plane: record.plane,
    source: record.sourceId ? `${record.sourceKind}:${record.sourceId}` : record.sourceKind,
    group: record.group ? `${record.group.displayName} (${record.group.chatId})` : '',
    active: record.active,
    lastSeenAt: record.lastSeenAt
  })), ['identity', 'plane', 'source', 'group', 'active', 'lastSeenAt']);
}

function renderScopeCommunityPolicies(scope) {
  const rows = (scope.groups || []).map((group) => ({
    group: `${group.displayName || group.chatId} (${group.chatId})`,
    parentChatId: group.communityMetadata?.linkedParentChatId || '',
    enabled: group.communityPolicy?.enabled ?? '',
    communityScopeId: group.communityPolicy?.communityScopeId || group.communityPolicy?.communityScopeName || ''
  }));
  if (!rows.length) return '<p class="muted">No CommunityInheritancePolicy rows.</p>';
  return simpleTable(rows, ['group', 'parentChatId', 'enabled', 'communityScopeId']);
}

function renderScopeDumpDetails(scopes) {
  if (!scopes?.length) return '<p class="muted">No scopes found.</p>';
  return `<div class="scope-detail-list">${scopes.map((scope, index) => scopeDetail(scope, index === 0)).join('')}</div>`;
}

function scopeDetail(scope, open) {
  return `
    <details class="scope-detail" ${open ? 'open' : ''}>
      <summary>
        <span><b>${escapeHtml(scope.name)}</b> <span class="muted">${escapeHtml(scope.kind)} ${escapeHtml(scope.id)}</span></span>
        <span class="scope-counts">
          ${statusPill(`${scope.groups?.length ?? scope.groupCount ?? 0} groups`)}
          ${statusPill(`${enabledCount(scope.pluginInstances)} plugins`, enabledCount(scope.pluginInstances) ? 'ok' : '')}
          ${statusPill(`${(scope.roleAssignments || []).length + (scope.permissionOverrides || []).length} permissions`)}
          ${statusPill(`${(scope.languagePacks || []).length} packs`)}
        </span>
      </summary>
      <div class="scope-detail-body">
        ${scopeSubsection('Core', simpleTable([{
          id: scope.id,
          name: scope.name,
          kind: scope.kind,
          parent: scope.parentName ? `${scope.parentName} (${scope.parentScopeId})` : scope.parentScopeId || 'none',
          createdBy: identityText(scope.createdBy),
          createdAt: scope.createdAt
        }], ['id', 'name', 'kind', 'parent', 'createdBy', 'createdAt']))}
        ${scopeSubsection('Children', simpleTable((scope.children || []).map((child) => ({
          name: child.name,
          kind: child.kind,
          id: child.id
        })), ['name', 'kind', 'id']))}
        ${scopeSubsection('Groups', simpleTable((scope.groups || []).map(scopeGroupRow), ['displayName', 'chatId', 'status', 'mode', 'community', 'botLastKnown', 'createdAt', 'updatedAt']))}
        ${scopeSubsection('Plugin Instances', simpleTable((scope.pluginInstances || []).map((plugin) => ({
          pluginId: plugin.pluginId,
          enabled: plugin.enabled,
          config: plugin.configJson,
          createdAt: plugin.createdAt,
          updatedAt: plugin.updatedAt
        })), ['pluginId', 'enabled', 'config', 'createdAt', 'updatedAt']))}
        ${scopeSubsection('Plugin Identity Config', simpleTable((scope.pluginIdentityConfigs || []).map((config) => ({
          pluginId: config.pluginId,
          identity: identityText(config.identity),
          config: config.configJson,
          createdAt: config.createdAt,
          updatedAt: config.updatedAt
        })), ['pluginId', 'identity', 'config', 'createdAt', 'updatedAt']))}
        ${scopeSubsection('Plugin Data', simpleTable((scope.pluginDataRecords || []).map((record) => ({
          pluginId: record.pluginId,
          key: record.key,
          value: record.valueJson,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt
        })), ['pluginId', 'key', 'value', 'createdAt', 'updatedAt']))}
        ${scopeSubsection('Plugin Quotas', simpleTable((scope.pluginQuotaUsages || []).map((usage) => ({
          pluginId: usage.pluginId,
          identity: identityText(usage.identity),
          provider: usage.provider,
          period: `${usage.periodKind}:${usage.periodKey}`,
          scopeKey: usage.scopeKey,
          requests: usage.requestCount,
          updatedAt: usage.updatedAt
        })), ['pluginId', 'identity', 'provider', 'period', 'scopeKey', 'requests', 'updatedAt']))}
        ${scopeSubsection('Role Assignments', simpleTable((scope.roleAssignments || []).map((assignment) => ({
          identity: identityText(assignment.identity),
          role: assignment.roleName,
          grantedBy: identityText(assignment.grantedBy),
          createdAt: assignment.createdAt,
          expiresAt: assignment.expiresAt,
          revokedAt: assignment.revokedAt
        })), ['identity', 'role', 'grantedBy', 'createdAt', 'expiresAt', 'revokedAt']))}
        ${scopeSubsection('Permission Overrides', simpleTable((scope.permissionOverrides || []).map((override) => ({
          identity: identityText(override.identity),
          permission: override.permissionAction,
          effect: override.effect,
          createdAt: override.createdAt,
          expiresAt: override.expiresAt
        })), ['identity', 'permission', 'effect', 'createdAt', 'expiresAt']))}
        ${scopeSubsection('Language', `
          ${simpleTable((scope.languagePacks || []).map((pack) => ({
            locale: pack.locale,
            pack: `${pack.packId}@${pack.version}`,
            displayName: pack.displayName,
            enabled: pack.enabled,
            source: pack.source,
            installedAt: pack.installedAt,
            updatedAt: pack.updatedAt
          })), ['locale', 'pack', 'displayName', 'enabled', 'source', 'installedAt', 'updatedAt'])}
          ${simpleTable((scope.localePreferences || []).map((preference) => ({
            locale: preference.locale,
            createdAt: preference.createdAt,
            updatedAt: preference.updatedAt
          })), ['locale', 'createdAt', 'updatedAt'])}
        `)}
        ${scopeSubsection('Access Records', simpleTable((scope.accessRecords || []).map((record) => ({
          identity: identityText(record.identity),
          plane: record.plane,
          source: record.sourceId ? `${record.sourceKind}:${record.sourceId}` : record.sourceKind,
          group: record.group ? `${record.group.displayName} (${record.group.chatId})` : '',
          active: record.active,
          firstSeenAt: record.firstSeenAt,
          lastSeenAt: record.lastSeenAt
        })), ['identity', 'plane', 'source', 'group', 'active', 'firstSeenAt', 'lastSeenAt']))}
        ${scopeSubsection('Runtime State', `
          ${simpleTable((scope.flowSessions || []).map((session) => ({
            type: session.flowType,
            chat: session.chatId,
            origin: session.originChatId,
            conversation: session.conversationChatId,
            identityId: session.identityId,
            status: session.status,
            expiresAt: session.expiresAt,
            updatedAt: session.updatedAt
          })), ['type', 'chat', 'origin', 'conversation', 'identityId', 'status', 'expiresAt', 'updatedAt'])}
          ${simpleTable((scope.actionRateLimits || []).map((limit) => ({
            actor: limit.actorWid,
            action: limit.action,
            scopeKey: limit.scopeKey,
            lastAttemptAt: limit.lastAttemptAt,
            updatedAt: limit.updatedAt
          })), ['actor', 'action', 'scopeKey', 'lastAttemptAt', 'updatedAt'])}
        `)}
        ${scopeSubsection('Community Policies', simpleTable((scope.communityPolicies || []).map((policy) => ({
          community: `${policy.communityGroup.displayName} (${policy.communityGroup.chatId})`,
          enabled: policy.enabled,
          createdAt: policy.createdAt,
          updatedAt: policy.updatedAt
        })), ['community', 'enabled', 'createdAt', 'updatedAt']))}
        ${scopeSubsection('Recent Audit', simpleTable((scope.auditLogs || []).map((log) => ({
          createdAt: log.createdAt,
          id: log.id,
          action: log.action,
          actor: identityText(log.actor),
          group: log.group ? `${log.group.displayName} (${log.group.chatId})` : '',
          target: log.targetJson,
          metadata: log.metadataJson
        })), ['createdAt', 'id', 'action', 'actor', 'group', 'target', 'metadata']))}
      </div>
    </details>
  `;
}

function scopeSubsection(title, body) {
  return `<section class="scope-subsection"><h3>${escapeHtml(title)}</h3>${body}</section>`;
}

function scopeGroupRow(group) {
  return {
    displayName: group.displayName,
    chatId: group.chatId,
    status: group.enrollmentStatus,
    mode: group.managementMode,
    community: scopeCommunityText(group),
    botLastKnown: capabilityText(group.latestCapability),
    createdAt: group.createdAt,
    updatedAt: group.updatedAt
  };
}

function scopeCommunityText(group) {
  const metadata = group.communityMetadata;
  const policy = group.communityPolicy;
  if (!metadata && !policy) return 'unknown';
  return [
    metadata ? [
      metadata.linkedParentChatId ? `parent=${metadata.linkedParentChatId}` : 'parent=none',
      metadata.isCommunity !== undefined && metadata.isCommunity !== null ? `isCommunity=${metadata.isCommunity}` : '',
      metadata.isCommunityAnnounce !== undefined && metadata.isCommunityAnnounce !== null ? `announce=${metadata.isCommunityAnnounce}` : '',
      `source=${metadata.metadataSource}`,
      `observed=${metadata.observedAt}`
    ].filter(Boolean).join(',') : '',
    policy ? [
      `inheritance=${policy.enabled ? 'on' : 'off'}`,
      `mappedScope=${policy.communityScopeName || policy.communityScopeId || 'none'}`,
      `updated=${policy.updatedAt}`
    ].join(',') : ''
  ].filter(Boolean).join(',');
}

function capabilityText(capability) {
  if (!capability) return 'unknown';
  return [
    `member=${capability.botIsMember}`,
    `admin=${capability.botIsAdmin}`,
    `send=${capability.canSend}`,
    `changeInfo=${capability.canChangeInfo}`,
    `addMembers=${capability.canAddMembers}`,
    `removeMembers=${capability.canRemoveMembers}`,
    `promoteDemote=${capability.canPromoteDemote}`,
    `deleteMessages=${capability.canDeleteMessages}`,
    `approveMembers=${capability.canApproveMembers}`,
    `manageInvite=${capability.canManageInvite}`,
    `setSubject=${capability.canSetSubject}`,
    `setDescription=${capability.canSetDescription}`,
    `checked=${capability.checkedAt}`
  ].join(',');
}

function identityText(identity) {
  if (!identity) return '';
  return identity.displayName ? `${identity.displayName} (${identity.wid})` : identity.wid;
}

function enabledCount(rows) {
  return (rows || []).filter((row) => row.enabled).length;
}

function renderScopeTree(roots) {
  if (!roots.length) return '<p class="muted">No scopes found.</p>';
  return `<div>${roots.map(scopeNode).join('')}</div>`;
}

function scopeNode(node) {
  return `
    <div style="padding:4px 0 4px 14px;border-left:1px solid var(--line)">
      <b>${escapeHtml(node.name)}</b> <span class="muted">${escapeHtml(node.kind)} ${escapeHtml(node.id)}</span>
      ${node.children?.length ? node.children.map(scopeNode).join('') : ''}
    </div>
  `;
}

function metric(label, value, detail) {
  return `<div class="panel metric"><strong>${escapeHtml(value)}</strong><span>${escapeHtml(label)}</span><span>${escapeHtml(detail)}</span></div>`;
}

function panel(title, body) {
  return `<div class="panel"><div class="panel-header"><h2>${escapeHtml(title)}</h2></div>${body}</div>`;
}

function simpleTable(rows, columns) {
  if (!rows || rows.length === 0) return '<p class="muted">No records.</p>';
  return `
    <div class="table-wrap">
      <table>
        <thead><tr>${columns.map((column) => `<th>${escapeHtml(column)}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((row) => `<tr>${columns.map((column) => `<td data-label="${escapeHtml(column)}">${formatCell(row[column])}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
    </div>
  `;
}

function formatCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') return escapeHtml(JSON.stringify(value));
  return escapeHtml(String(value));
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    method: options.method || 'GET',
    cache: 'no-store',
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {})
    },
    credentials: 'same-origin',
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  let payload = null;
  const text = await response.text();
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text;
  }
  if (!response.ok) {
    const error = new Error(payload?.error || response.statusText);
    error.status = response.status;
    error.reauthRequired = Boolean(payload?.reauthRequired);
    if (error.reauthRequired && options.reauthOnDemand) {
      await reauthenticateForAction(payload?.reason || error.message);
      return api(path, { ...options, reauthOnDemand: false });
    }
    if (response.status === 401 && !options.authOptional && !error.reauthRequired) {
      redirectToLogin();
    }
    throw error;
  }
  return payload;
}

function redirectToLogin() {
  const next = location.pathname + location.search + location.hash;
  location.replace('/login.html?next=' + encodeURIComponent(next));
}

async function reauthenticateForAction(reason) {
  const token = await openReauthDialog(reason || 'Reauthentication is required for this operator action.');
  await api('/api/v1/auth/session', {
    method: 'POST',
    body: { token },
    authOptional: true
  });
}

function openReauthDialog(reason) {
  return new Promise((resolve, reject) => {
    const overlay = document.createElement('div');
    overlay.className = 'dialog-overlay';
    overlay.innerHTML = '<section class="dialog-panel" role="dialog" aria-modal="true" aria-labelledby="reauthTitle">' +
      '<h2 id="reauthTitle">Reauthenticate</h2>' +
      '<p class="muted">' + escapeHtml(reason) + '</p>' +
      '<form id="reauthForm">' +
      '<input id="reauthToken" type="password" autocomplete="current-password" placeholder="Operator-console token" required>' +
      '<p id="reauthError" class="danger-text hidden" role="alert"></p>' +
      '<div class="actions">' +
      '<button type="button" id="reauthCancel">Cancel</button>' +
      '<button type="submit" class="primary">Continue</button>' +
      '</div>' +
      '</form>' +
      '</section>';
    document.body.append(overlay);
    const form = overlay.querySelector('#reauthForm');
    const input = overlay.querySelector('#reauthToken');
    const cancel = overlay.querySelector('#reauthCancel');
    const error = overlay.querySelector('#reauthError');
    const close = () => overlay.remove();
    cancel.addEventListener('click', () => {
      close();
      reject(new Error('Reauthentication cancelled.'));
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = input.value.trim();
      if (!value) {
        error.textContent = 'Enter the operator-console token.';
        error.classList.remove('hidden');
        return;
      }
      close();
      resolve(value);
    });
    input.focus();
  });
}

function actionRequiresReauthentication(action) {
  return Boolean(action?.requiresReauth || action?.reauthRequired || action?.authentication?.reauthRequired);
}

async function ensureActionReauthentication(action) {
  if (actionRequiresReauthentication(action)) {
    await reauthenticateForAction((action.label || action.title || action.id) + ' requires reauthentication.');
  }
}

function operatorActionApi(path, options = {}) {
  return api(path, { ...options, reauthOnDemand: true });
}

function subtitleFor(page) {
  const subtitles = {
    overview: 'Health, workload, and operational state at a glance.',
    database: 'Database connectivity and migration readiness.',
    profiles: 'Docker Compose bot runtime profile configuration.',
    groups: 'Managed group inventory and latest capability snapshots.',
    scopes: 'Scope hierarchy used by plugins, permissions, and language settings.',
    plugins: 'Package lifecycle, trust, and scope enablement state.',
    permissions: 'Roles, assignments, overrides, and access control inventory.',
    audit: 'Recent administrative and dangerous action audit trail.',
    outbox: 'Queued, sent, retrying, and failed outbound messages.',
    settings: 'Backend alias for DB-backed runtime policy and bot settings.',
    commands: 'Runtime command metadata generated from the bot router.',
    chat: 'Search archived message text when chat archive is enabled.'
  };
  return subtitles[page] || '';
}

function unique(values) {
  return [...new Set(values)];
}

function compactObject(input) {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function toast(message) {
  nodes.toast.textContent = message;
  nodes.toast.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => nodes.toast.classList.add('hidden'), 3500);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

function cssEscape(value) {
  if (window.CSS?.escape) {
    return window.CSS.escape(value);
  }
  return String(value ?? '').replace(/["\\]/g, '\\$&');
}

function normalizeRecord(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function serializePluginConfigValue(value) {
  if (value === undefined || value === null) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function sumValues(record) {
  return Object.values(record || {}).reduce((total, value) => total + Number(value || 0), 0);
}
