let panelManifest = null;
let pages = [];

const state = {
  page: 'overview',
  authenticated: false,
  activeEnvFile: null,
  lastInstances: null
};

const nodes = {
  nav: document.getElementById('nav'),
  content: document.getElementById('content'),
  title: document.getElementById('pageTitle'),
  subtitle: document.getElementById('pageSubtitle'),
  refresh: document.getElementById('refreshButton'),
  logout: document.getElementById('logoutButton'),
  loginPanel: document.getElementById('loginPanel'),
  loginForm: document.getElementById('loginForm'),
  loginToken: document.getElementById('loginToken'),
  remoteMode: document.getElementById('remoteMode'),
  toast: document.getElementById('toast')
};

init();

async function init() {
  nodes.refresh.addEventListener('click', () => loadPage());
  nodes.logout.addEventListener('click', logout);
  nodes.loginForm.addEventListener('submit', login);
  window.addEventListener('hashchange', () => {
    state.page = location.hash.replace(/^#/, '') || 'overview';
    loadPage();
  });

  const token = new URL(location.href).searchParams.get('token');
  if (token) {
    nodes.loginToken.value = token;
    history.replaceState({}, '', location.pathname + location.hash);
    await loginWithToken(token);
  }
  await loadManifest();
  renderNav();
  state.page = location.hash.replace(/^#/, '') || 'overview';
  await loadAuthStatus();
  await loadPage();
}

async function loadManifest() {
  panelManifest = await api('/api/v1/panel/manifest', { authOptional: true });
  pages = panelManifest.modules
    .flatMap((module) => module.pages.map((page) => ({ ...page, moduleId: module.id })))
    .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title));
  nodes.remoteMode.textContent = panelManifest.remote.mode === 'private' ? 'Private remote' : 'Local only';
}

function renderNav() {
  nodes.nav.innerHTML = '';
  for (const page of pages) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nav-button';
    button.textContent = page.navLabel;
    button.dataset.page = page.id;
    button.addEventListener('click', () => {
      location.hash = page.id;
    });
    nodes.nav.append(button);
  }
}

async function loadAuthStatus() {
  try {
    const status = await api('/api/v1/auth/status', { authOptional: true });
    nodes.logout.hidden = !status.required;
  } catch {
    nodes.logout.hidden = true;
  }
}

async function login(event) {
  event.preventDefault();
  await loginWithToken(nodes.loginToken.value);
}

async function loginWithToken(token) {
  try {
    await api('/api/v1/auth/session', {
      method: 'POST',
      body: { token },
      authOptional: true
    });
    state.authenticated = true;
    nodes.loginPanel.classList.add('hidden');
    toast('Signed in.');
  } catch (error) {
    state.authenticated = false;
    nodes.loginPanel.classList.remove('hidden');
    toast(error.message);
  }
}

async function logout() {
  await api('/api/v1/auth/session', { method: 'DELETE', authOptional: true }).catch(() => {});
  state.authenticated = false;
  nodes.loginPanel.classList.remove('hidden');
  nodes.content.innerHTML = '';
}

async function loadPage() {
  syncNav();
  if (pages.length === 0) {
    await loadManifest();
    renderNav();
  }
  const descriptor = pages.find((candidate) => candidate.id === state.page) || pages[0];
  const page = descriptor?.id || 'overview';
  nodes.title.textContent = descriptor?.title || 'Overview';
  nodes.subtitle.textContent = descriptor?.description || '';
  nodes.content.innerHTML = '<div class="panel muted">Loading...</div>';

  try {
    if (page === 'overview') await renderOverview();
    else if (page === 'database') await renderDatabase();
    else if (page === 'instances') await renderInstances();
    else if (page === 'remote-access') await renderRemoteAccess();
    else if (page === 'groups') await renderGroups();
    else if (page === 'scopes') await renderScopes();
    else if (page === 'plugins') await renderPlugins();
    else if (page === 'permissions') await renderPermissions();
    else if (page === 'audit') await renderAudit();
    else if (page === 'outbox') await renderOutbox();
    else if (page === 'settings') await renderSettings();
    else if (page === 'language') await renderLanguage();
    else if (page === 'commands') await renderCommands();
    else if (page === 'chat') await renderChat();
    else await renderGenericPage(descriptor);
  } catch (error) {
    if (error.status === 401) {
      nodes.loginPanel.classList.remove('hidden');
      nodes.content.innerHTML = '';
      return;
    }
    nodes.content.innerHTML = panel('Error', `<p class="muted">${escapeHtml(error.message)}</p>`);
  }
}

async function renderGenericPage(descriptor) {
  if (!descriptor?.apiPath) {
    nodes.content.innerHTML = panel('Unavailable', '<p class="muted">This panel page does not expose an API path.</p>');
    return;
  }
  const data = await api(descriptor.apiPath);
  const rows = Array.isArray(data) ? data : [data];
  const columns = unique(rows.flatMap((row) => row && typeof row === 'object' ? Object.keys(row) : ['value']));
  nodes.content.innerHTML = panel(descriptor.title, simpleTable(rows, columns));
}

function syncNav() {
  for (const button of nodes.nav.querySelectorAll('button')) {
    button.classList.toggle('active', button.dataset.page === state.page);
  }
}

async function renderOverview() {
  const [overview, instances] = await Promise.all([
    api('/api/v1/overview'),
    api('/api/v1/instances')
  ]);
  state.lastInstances = instances;
  nodes.remoteMode.textContent = instances.launcher.remoteEnabled ? 'Private remote' : 'Local only';
  nodes.content.innerHTML = `
    ${overview.database && !overview.database.ok ? panel('Database Attention', databaseStatusCard(overview.database)) : ''}
    <div class="grid cols-3">
      ${metric('Instances', overview.instances.total, `${overview.instances.running} running`)}
      ${metric('Groups', overview.groups.total, `${overview.groups.byEnrollmentStatus.ENROLLED || 0} enrolled`)}
      ${metric('Plugins', overview.plugins.installed, `${overview.plugins.enabledInstances} enabled scopes`)}
      ${metric('Outbox', sumValues(overview.outbox.byStatus), `${overview.outbox.byStatus.FAILED || 0} failed`)}
      ${metric('Audit', overview.recentAuditCount, 'events in last 24h')}
      ${metric('Runtime', overview.instances.whatsappRuntimeEnabled, 'WhatsApp-enabled configs')}
    </div>
    ${panel('Instance Status', instanceTable(instances.instances))}
  `;
}

async function renderDatabase() {
  const status = await api('/api/v1/database');
  nodes.content.innerHTML = panel('Database Status', databaseStatusCard(status));
}

function databaseStatusCard(status) {
  if (status.ok) {
    return '<p><span class="pill ok">Ready</span></p><p class="muted">Database is connected and required control-panel tables are present.</p>';
  }
  const missing = status.missingTables?.length ? `<p><b>Missing tables:</b> ${escapeHtml(status.missingTables.join(', '))}</p>` : '';
  return `
    <p><span class="pill danger">${escapeHtml(status.reason || 'not ready')}</span></p>
    <p>${escapeHtml(status.message || 'Database is not ready.')}</p>
    ${missing}
    <pre>npm run prisma:migrate</pre>
  `;
}

async function renderInstances() {
  const data = await api('/api/v1/instances');
  state.lastInstances = data;
  if (!state.activeEnvFile) {
    state.activeEnvFile = data.selectedEnvFile || data.instances[0]?.envFile || '.env';
  }
  const active = data.instances.find((instance) => instance.envFile === state.activeEnvFile) || data.instances[0];
  nodes.remoteMode.textContent = data.launcher.remoteEnabled ? 'Private remote' : 'Local only';
  nodes.content.innerHTML = `
    <div class="grid cols-2">
      ${panel('Bot Instances', `<div class="instance-list">${data.instances.map(instanceButton).join('')}</div>`)}
      ${panel('Create Instance', createInstanceForm())}
    </div>
    ${active ? panel(`Manage ${escapeHtml(active.botInstanceId)}`, instanceForm(active)) : ''}
    ${active ? panel('Logs', `<pre>${escapeHtml(active.logs || 'No logs for this session.')}</pre>`) : ''}
  `;
  for (const row of nodes.content.querySelectorAll('[data-env-file]')) {
    row.addEventListener('click', () => {
      state.activeEnvFile = row.dataset.envFile;
      renderInstances();
    });
  }
  const form = document.getElementById('settingsForm');
  if (form) {
    form.addEventListener('submit', saveActiveSettings);
  }
  const start = document.getElementById('startBot');
  const stop = document.getElementById('stopBot');
  if (start) start.addEventListener('click', startActiveBot);
  if (stop) stop.addEventListener('click', stopActiveBot);
  const create = document.getElementById('createInstanceForm');
  if (create) create.addEventListener('submit', createInstance);
}

async function renderRemoteAccess() {
  const data = await api('/api/v1/remote-access');
  nodes.remoteMode.textContent = data.effective.remoteEnabled ? 'Private remote' : 'Local only';
  const restart = data.restartRequired
    ? panel('Restart Required', '<p class="muted">Saved Remote Access settings differ from the running process. Restart this control panel to apply host, port, origin, or auth changes.</p>')
    : '';
  nodes.content.innerHTML = `
    ${restart}
    <div class="grid cols-2">
      ${panel('Running Access', remoteAccessSummary(data.effective))}
      ${panel('Startup Access', remoteAccessForm(data.saved))}
    </div>
    ${panel('Effective Allowed Origins', simpleTable(data.saved.effectiveAllowedOrigins.map((origin) => ({ origin })), ['origin']))}
  `;
  document.getElementById('remoteAccessForm').addEventListener('submit', saveRemoteAccess);
}

async function renderGroups() {
  const data = await api('/api/v1/groups');
  nodes.content.innerHTML = panel('Groups', data.ok ? groupTable(data.groups) : `<p>${escapeHtml(data.filter)} is not a known filter.</p>`);
}

async function renderScopes() {
  const [list, tree] = await Promise.all([api('/api/v1/scopes'), api('/api/v1/scopes/tree')]);
  nodes.content.innerHTML = `
    ${panel('Scope Tree', renderScopeTree(tree?.roots || []))}
    ${panel('Scopes', simpleTable(list, ['kind', 'name', 'id', 'parentName', 'groupCount', 'createdAt']))}
  `;
}

async function renderPlugins() {
  const data = await api('/api/v1/plugins');
  nodes.content.innerHTML = `
    ${panel('Plugin Summary', `<pre>${escapeHtml((data.summaries || []).join('\\n') || 'No plugins discovered.')}</pre>`)}
    ${panel('Installations', simpleTable(data.installations || [], ['pluginId', 'version', 'status', 'trustLevel', 'sourceKind', 'installedAt', 'lastVerifiedAt']))}
    ${panel('Scope Instances', simpleTable(data.instances || [], ['pluginId', 'scopeId', 'enabled', 'updatedAt']))}
  `;
}

async function renderPermissions() {
  const data = await api('/api/v1/permissions');
  nodes.content.innerHTML = `
    ${panel('Roles', simpleTable(data.roles || [], ['name', 'description', 'builtIn']))}
    ${panel('Assignments', simpleTable(data.assignments || [], ['principalWid', 'principalDisplayName', 'roleName', 'scopeName', 'createdAt']))}
    ${panel('Overrides', simpleTable(data.overrides || [], ['principalWid', 'permissionAction', 'effect', 'scopeName', 'createdAt']))}
  `;
}

async function renderAudit() {
  const data = await api('/api/v1/audit?limit=100');
  nodes.content.innerHTML = panel('Recent Audit', simpleTable(data, ['createdAt', 'action', 'actorWid', 'scopeName', 'groupDisplayName', 'targetJson', 'metadataJson']));
}

async function renderOutbox() {
  const data = await api('/api/v1/outbox?limit=100');
  nodes.content.innerHTML = panel('Outbox', simpleTable(data, ['createdAt', 'status', 'attempts', 'chatId', 'groupDisplayName', 'payload', 'lastError']));
}

async function renderSettings() {
  const data = await api('/api/v1/settings');
  nodes.content.innerHTML = panel('Durable Bot Settings', simpleTable(data, ['key', 'valueJson', 'description', 'updatedAt']));
}

async function renderLanguage() {
  const data = await api('/api/v1/language-packs');
  nodes.content.innerHTML = panel('Language Packs', simpleTable(data, ['locale', 'displayName', 'scopeKind', 'scopeId', 'packId', 'version', 'enabled', 'updatedAt']));
}

async function renderCommands() {
  const data = await api('/api/v1/commands');
  nodes.content.innerHTML = panel('Command Inventory', simpleTable(data, ['command', 'plane', 'mutation', 'dangerous', 'permission', 'requiredAccessPlane', 'auditAction', 'usage']));
}

async function renderChat() {
  nodes.content.innerHTML = panel('Chat Search', `
    <form id="chatSearchForm" class="form-grid">
      <label class="span-2">Search text<input id="chatQuery" name="q" placeholder="Search archived messages"></label>
      <label>Chat ID<input id="chatId" name="chatId" placeholder="optional"></label>
      <label>Author WID<input id="authorWid" name="authorWid" placeholder="optional"></label>
      <div class="actions span-2"><button type="submit" class="primary">Search</button></div>
    </form>
    <div id="chatResults"></div>
  `);
  document.getElementById('chatSearchForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const params = new URLSearchParams(new FormData(event.currentTarget));
    const results = await api(`/api/v1/chat/search?${params.toString()}`);
    document.getElementById('chatResults').innerHTML = simpleTable(results, ['timestamp', 'chatDisplayName', 'chatId', 'authorWid', 'bodyText']);
  });
}

async function saveActiveSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const envFile = form.dataset.envFile;
  const settings = readSettingsForm(form);
  await api(`/api/v1/instances/${encodeURIComponent(envFile)}/settings`, { method: 'POST', body: settings });
  toast('Settings saved.');
  await renderInstances();
}

async function startActiveBot() {
  const form = document.getElementById('settingsForm');
  const envFile = form.dataset.envFile;
  await api(`/api/v1/instances/${encodeURIComponent(envFile)}/start`, {
    method: 'POST',
    body: { settings: readSettingsForm(form) }
  });
  toast('Start requested.');
  await renderInstances();
}

async function stopActiveBot() {
  const form = document.getElementById('settingsForm');
  const envFile = form.dataset.envFile;
  await api(`/api/v1/instances/${encodeURIComponent(envFile)}/stop`, { method: 'POST', body: {} });
  toast('Stop requested.');
  await renderInstances();
}

async function createInstance(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const input = {
    botInstanceId: data.botInstanceId,
    envFile: data.envFile || undefined,
    appPort: Number(data.appPort),
    appBaseUrl: data.appBaseUrl || undefined,
    waLocalAuthPath: data.waLocalAuthPath || undefined,
    settings: {
      enableWhatsappRuntime: form.enableWhatsappRuntime.checked,
      waLinkMethod: data.waLinkMethod,
      waPairingPhoneNumber: data.waPairingPhoneNumber || '',
      waPairingCodeShowNotification: form.waPairingCodeShowNotification.checked,
      waPairingCodeIntervalMs: Number(data.waPairingCodeIntervalMs || 180000)
    }
  };
  await api('/api/v1/instances', { method: 'POST', body: input });
  state.activeEnvFile = input.envFile || `.env.${input.botInstanceId}`;
  toast('Instance created.');
  await renderInstances();
}

async function saveRemoteAccess(event) {
  event.preventDefault();
  await api('/api/v1/remote-access', {
    method: 'POST',
    body: readRemoteAccessForm(event.currentTarget)
  });
  toast('Remote access settings saved. Restart required to apply changes.');
  await renderRemoteAccess();
}

function readSettingsForm(form) {
  const data = Object.fromEntries(new FormData(form));
  return {
    enableWhatsappRuntime: form.enableWhatsappRuntime.checked,
    waLinkMethod: data.waLinkMethod,
    waPairingPhoneNumber: data.waPairingPhoneNumber || '',
    waPairingCodeShowNotification: form.waPairingCodeShowNotification.checked,
    waPairingCodeIntervalMs: Number(data.waPairingCodeIntervalMs || 180000)
  };
}

function readRemoteAccessForm(form) {
  const data = Object.fromEntries(new FormData(form));
  return {
    panelHost: data.panelHost || '',
    panelPort: Number(data.panelPort || 3100),
    panelPublicOrigin: data.panelPublicOrigin || '',
    panelRemoteEnabled: form.panelRemoteEnabled.checked,
    panelAuthRequired: form.panelAuthRequired.checked,
    panelAdminToken: data.panelAdminToken || '',
    clearPanelAdminToken: form.clearPanelAdminToken.checked,
    panelAllowedOrigins: data.panelAllowedOrigins || '',
    panelOpenBrowser: form.panelOpenBrowser.checked,
    panelAllowBroadBind: form.panelAllowBroadBind.checked,
    panelStartOnBoot: form.panelStartOnBoot.checked
  };
}

function instanceButton(instance) {
  const status = instance.bot.running ? '<span class="pill ok">Running</span>' : '<span class="pill">Stopped</span>';
  return `
    <button class="instance-row ${instance.envFile === state.activeEnvFile ? 'active' : ''}" type="button" data-env-file="${escapeAttr(instance.envFile)}">
      <span><b>${escapeHtml(instance.botInstanceId)}</b><span class="muted">${escapeHtml(instance.envFile)} - ${escapeHtml(instance.appBaseUrl)}</span></span>
      ${status}
    </button>
  `;
}

function remoteAccessForm(settings) {
  const tokenPlaceholder = settings.adminTokenConfigured ? 'Configured; leave blank to keep current token' : 'Set a token before enabling authenticated remote access';
  return `
    <form id="remoteAccessForm" class="form-grid">
      <label>Host<input name="panelHost" value="${escapeAttr(settings.host)}" placeholder="127.0.0.1 or 100.x.y.z"></label>
      <label>Port<input name="panelPort" type="number" min="1" max="65535" value="${settings.port}"></label>
      <label class="span-2">Public origin<input name="panelPublicOrigin" value="${escapeAttr(settings.publicOrigin)}" placeholder="http://100.x.y.z:3100"></label>
      <label class="check"><input name="panelRemoteEnabled" type="checkbox" ${settings.remoteEnabled ? 'checked' : ''}>Private remote access</label>
      <label class="check"><input name="panelAuthRequired" type="checkbox" ${settings.requireAuth ? 'checked' : ''}>Require token</label>
      <label class="span-2">New admin token<input name="panelAdminToken" type="password" autocomplete="new-password" placeholder="${escapeAttr(tokenPlaceholder)}"></label>
      <label class="check span-2"><input name="clearPanelAdminToken" type="checkbox">Clear saved token</label>
      <label class="span-2">Additional allowed origins<textarea name="panelAllowedOrigins" rows="3" placeholder="http://100.x.y.z:3100">${escapeHtml(settings.allowedOrigins)}</textarea></label>
      <label class="check"><input name="panelOpenBrowser" type="checkbox" ${settings.openBrowser ? 'checked' : ''}>Open browser on launch</label>
      <label class="check"><input name="panelAllowBroadBind" type="checkbox" ${settings.allowBroadBind ? 'checked' : ''}>Allow all interfaces</label>
      <label class="check span-2"><input name="panelStartOnBoot" type="checkbox" ${settings.startOnBoot ? 'checked' : ''}>Start control panel on machine boot</label>
      <div class="actions span-2"><button type="submit" class="primary">Save Remote Access</button></div>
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
    { field: 'Open browser on launch', value: settings.openBrowser },
    { field: 'Allow all interfaces', value: settings.allowBroadBind }
  ], ['field', 'value']);
}

function instanceForm(instance) {
  const settings = instance.settings;
  return `
    <div class="panel-header">
      <div>
        <h2>${escapeHtml(instance.botInstanceId)}</h2>
        <p class="muted">${escapeHtml(instance.envPath)}</p>
      </div>
      ${instance.bot.running ? '<span class="pill ok">Running</span>' : '<span class="pill">Stopped</span>'}
    </div>
    <form id="settingsForm" data-env-file="${escapeAttr(instance.envFile)}" class="form-grid">
      <label class="check span-2"><input name="enableWhatsappRuntime" type="checkbox" ${settings.enableWhatsappRuntime ? 'checked' : ''}>WhatsApp runtime</label>
      <label>Link method<select name="waLinkMethod">
        <option value="pairing_code" ${settings.waLinkMethod === 'pairing_code' ? 'selected' : ''}>Pairing code</option>
        <option value="qr" ${settings.waLinkMethod === 'qr' ? 'selected' : ''}>QR</option>
      </select></label>
      <label>Pairing phone<input name="waPairingPhoneNumber" value="${escapeAttr(settings.waPairingPhoneNumber)}"></label>
      <label class="check"><input name="waPairingCodeShowNotification" type="checkbox" ${settings.waPairingCodeShowNotification ? 'checked' : ''}>Show pairing notification</label>
      <label>Pairing interval ms<input name="waPairingCodeIntervalMs" type="number" min="1" value="${settings.waPairingCodeIntervalMs}"></label>
      <div class="actions span-2">
        <button type="submit">Save</button>
        <button id="startBot" type="button" class="primary">Start</button>
        <button id="stopBot" type="button" class="danger">Stop</button>
      </div>
    </form>
  `;
}

function createInstanceForm() {
  return `
    <form id="createInstanceForm" class="form-grid">
      <label>Instance ID<input name="botInstanceId" required placeholder="bot-a"></label>
      <label>Env file<input name="envFile" placeholder=".env.bot-a"></label>
      <label>App port<input name="appPort" type="number" min="1" max="65535" required placeholder="3210"></label>
      <label>App base URL<input name="appBaseUrl" placeholder="http://localhost:3210"></label>
      <label>Local auth path<input name="waLocalAuthPath" placeholder=".wwebjs_auth/bot-a"></label>
      <label>Link method<select name="waLinkMethod"><option value="pairing_code">Pairing code</option><option value="qr">QR</option></select></label>
      <label class="check"><input name="enableWhatsappRuntime" type="checkbox">WhatsApp runtime</label>
      <label class="check"><input name="waPairingCodeShowNotification" type="checkbox" checked>Show pairing notification</label>
      <label>Pairing phone<input name="waPairingPhoneNumber"></label>
      <label>Pairing interval ms<input name="waPairingCodeIntervalMs" type="number" min="1" value="180000"></label>
      <div class="actions span-2"><button type="submit" class="primary">Create</button></div>
    </form>
  `;
}

function instanceTable(instances) {
  return simpleTable(instances.map((instance) => ({
    botInstanceId: instance.botInstanceId,
    envFile: instance.envFile,
    appPort: instance.appPort,
    runtime: instance.settings.enableWhatsappRuntime ? 'whatsapp-web.js' : 'mock',
    status: instance.bot.running ? 'running' : 'stopped',
    task: instance.bot.task || '',
    logPath: instance.logPath
  })), ['botInstanceId', 'envFile', 'appPort', 'runtime', 'status', 'task', 'logPath']);
}

function groupTable(groups) {
  return simpleTable(groups, ['displayName', 'chatId', 'enrollmentStatus', 'managementMode', 'scopes', 'latestCapability', 'updatedAt']);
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
        <tbody>${rows.map((row) => `<tr>${columns.map((column) => `<td>${formatCell(row[column])}</td>`).join('')}</tr>`).join('')}</tbody>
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
    throw error;
  }
  return payload;
}

function subtitleFor(page) {
  const subtitles = {
    overview: 'Health, workload, and operational state at a glance.',
    database: 'Database connectivity and migration readiness.',
    instances: 'Create, configure, start, stop, and inspect bot processes.',
    'remote-access': 'Local, Tailscale, and private-network access settings for this control surface.',
    groups: 'Managed group inventory and latest capability snapshots.',
    scopes: 'Scope hierarchy used by plugins, permissions, and language settings.',
    plugins: 'Package lifecycle, trust, and scope enablement state.',
    permissions: 'Roles, assignments, overrides, and access control inventory.',
    audit: 'Recent administrative and dangerous action audit trail.',
    outbox: 'Queued, sent, retrying, and failed outbound messages.',
    settings: 'Durable bot-wide settings stored in the database.',
    language: 'Installed language packs and locale scopes.',
    commands: 'Runtime command metadata generated from the bot router.',
    chat: 'Search archived message text when chat archive is enabled.'
  };
  return subtitles[page] || '';
}

function unique(values) {
  return [...new Set(values)];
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

function sumValues(record) {
  return Object.values(record || {}).reduce((total, value) => total + Number(value || 0), 0);
}
