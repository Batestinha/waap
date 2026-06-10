#!/usr/bin/env node
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanupPidFile,
  getPidFileState,
  isAppHealthResponding,
  parseBoolean,
  parsePort,
  parsePositiveInt,
  readEnvMap as readEnvMapFile,
  readEnvText as readEnvTextFile,
  removePidFile,
  resolveEnvPath,
  resolveInstanceMetadata,
  selectedBotEnvFile,
  writeEnvFile,
  writePidFile
} from './bot-settings-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const selectedEnvFile = selectedBotEnvFile(process.env);
const envPath = resolveEnvPath(repoRoot, process.env);
const exampleEnvPath = path.join(repoRoot, '.env.example');
const initialEnvMap = readEnvMap();
const initialMetadata = resolveInstanceMetadata({ repoRoot, env: process.env, envMap: initialEnvMap });
const logPath = initialMetadata.logPath;
const host = process.env.BOT_SETTINGS_HOST || initialEnvMap.BOT_SETTINGS_HOST || '127.0.0.1';
const port = parsePort(process.env.BOT_SETTINGS_PORT || initialEnvMap.BOT_SETTINGS_PORT, 3100);
const maxBodyBytes = 64 * 1024;
const logLimit = 400;

let botProcess = null;
let botProcessLabel = null;
let botStartedAt = null;
let botExit = null;
let startGeneration = 0;
let shuttingDown = false;
const logs = [];

const editableKeys = [
  'ENABLE_WHATSAPP_RUNTIME',
  'WA_LINK_METHOD',
  'WA_PAIRING_PHONE_NUMBER',
  'WA_PAIRING_CODE_SHOW_NOTIFICATION',
  'WA_PAIRING_CODE_INTERVAL_MS'
];

const server = createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/') {
      sendHtml(response, renderPage());
      return;
    }
    if (request.method === 'GET' && request.url === '/api/settings') {
      sendJson(response, 200, await currentState());
      return;
    }
    if (request.method === 'POST' && request.url === '/api/settings') {
      const settings = normalizeSettings(await readJson(request));
      saveSettings(settings);
      sendJson(response, 200, await currentState());
      return;
    }
    if (request.method === 'POST' && request.url === '/api/start') {
      const settings = normalizeSettings(await readJson(request));
      saveSettings(settings);
      await startBot();
      sendJson(response, 200, await currentState());
      return;
    }
    if (request.method === 'POST' && request.url === '/api/stop') {
      stopBot();
      sendJson(response, 200, await currentState());
      return;
    }
    sendJson(response, 404, { error: 'Not found' });
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(port, host, () => {
  const url = `http://${host}:${port}/`;
  appendLog(`Settings UI: ${url}`);
  appendLog(`Using env file: ${envPath}`);
  appendLog(`Settings log: ${logPath}`);
  console.log(`Settings UI: ${url}`);
  if (process.env.NO_OPEN !== '1') {
    openBrowser(url);
  }
});

process.on('SIGINT', () => {
  void shutdown();
});

process.on('SIGTERM', () => {
  void shutdown();
});

async function currentState() {
  const envMap = readEnvMap();
  const metadata = resolveInstanceMetadata({ repoRoot, env: process.env, envMap });
  const external = botProcess ? null : await findExternalBot(metadata, false);

  return {
    settings: loadSettings(),
    bot: {
      running: Boolean(botProcess) || Boolean(external),
      managed: Boolean(botProcess),
      external,
      pid: botProcess?.pid ?? external?.pid ?? null,
      task: botProcessLabel ?? external?.source ?? null,
      startedAt: botStartedAt,
      exit: botExit
    },
    envPath: metadata.envPath,
    botInstanceId: metadata.botInstanceId,
    appPort: metadata.appPort,
    appBaseUrl: metadata.appBaseUrl,
    logPath: metadata.logPath,
    pidPath: metadata.pidPath,
    logs: logs.join('')
  };
}

function loadSettings() {
  const env = readEnvMap();
  return {
    enableWhatsappRuntime: parseBoolean(env.ENABLE_WHATSAPP_RUNTIME, false),
    waLinkMethod: env.WA_LINK_METHOD === 'qr' ? 'qr' : 'pairing_code',
    waPairingPhoneNumber: env.WA_PAIRING_PHONE_NUMBER || '',
    waPairingCodeShowNotification: parseBoolean(env.WA_PAIRING_CODE_SHOW_NOTIFICATION, true),
    waPairingCodeIntervalMs: parsePositiveInt(env.WA_PAIRING_CODE_INTERVAL_MS, 180000),
    envExists: existsSync(envPath)
  };
}

function normalizeSettings(input) {
  const settings = {
    enableWhatsappRuntime: Boolean(input.enableWhatsappRuntime),
    waLinkMethod: input.waLinkMethod === 'qr' ? 'qr' : 'pairing_code',
    waPairingPhoneNumber: String(input.waPairingPhoneNumber || '').trim(),
    waPairingCodeShowNotification: input.waPairingCodeShowNotification !== false,
    waPairingCodeIntervalMs: parsePositiveInt(input.waPairingCodeIntervalMs, 180000)
  };
  const normalizedPhoneNumber = normalizePhoneNumber(settings.waPairingPhoneNumber);

  if (
    settings.enableWhatsappRuntime &&
    settings.waLinkMethod === 'pairing_code' &&
    !normalizedPhoneNumber
  ) {
    throw new Error('WA_PAIRING_PHONE_NUMBER is required when WhatsApp runtime uses pairing code login.');
  }

  return settings;
}

function saveSettings(settings) {
  const updates = {
    ENABLE_WHATSAPP_RUNTIME: String(settings.enableWhatsappRuntime),
    WA_LINK_METHOD: settings.waLinkMethod,
    WA_PAIRING_PHONE_NUMBER: settings.waPairingPhoneNumber,
    WA_PAIRING_CODE_SHOW_NOTIFICATION: String(settings.waPairingCodeShowNotification),
    WA_PAIRING_CODE_INTERVAL_MS: String(settings.waPairingCodeIntervalMs)
  };
  writeEnv(updates);
  appendLog('Saved WhatsApp runtime settings.');
}

async function startBot() {
  if (botProcess) {
    appendLog('Bot is already running.');
    return;
  }

  const envMap = readEnvMap();
  const metadata = resolveInstanceMetadata({ repoRoot, env: process.env, envMap });
  const duplicate = await findExternalBot(metadata, true);
  if (duplicate) {
    botExit = {
      task: 'duplicate-check',
      code: null,
      signal: null,
      exitedAt: new Date().toISOString(),
      reason: duplicate.message
    };
    appendLog(duplicate.message);
    return;
  }

  const childEnv = { ...process.env, ...envMap, BOT_ENV_FILE: selectedEnvFile };
  const generation = startGeneration + 1;
  startGeneration = generation;
  botExit = null;
  botStartedAt = new Date().toISOString();
  appendLog('Applying database migrations before starting the bot.');
  runManagedProcess('migration', ['run', 'prisma:migrate'], childEnv, generation, async (code) => {
    if (generation !== startGeneration) {
      botStartedAt = null;
      return;
    }
    if (code !== 0) {
      botStartedAt = null;
      return;
    }
    appendLog('Database migrations applied.');
    const duplicateAfterMigration = await findExternalBot(metadata, true);
    if (duplicateAfterMigration) {
      botStartedAt = null;
      botExit = {
        task: 'duplicate-check',
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: duplicateAfterMigration.message
      };
      appendLog(duplicateAfterMigration.message);
      return;
    }
    runManagedProcess('bot', ['run', 'dev'], childEnv, generation);
  });
}

function stopBot() {
  if (!botProcess) {
    appendLog('No wrapper-managed bot process is running.');
    return;
  }
  appendLog(`Stopping bot process ${botProcess.pid}.`);
  startGeneration += 1;
  botProcess.kill('SIGINT');
}

async function shutdown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  const child = botProcess;
  if (child) {
    stopBot();
    await waitForProcessExit(child, 5000);
  }
  server.close(() => process.exit(0));
}

function waitForProcessExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timeout = setTimeout(resolve, timeoutMs);
    timeout.unref();
    child.once('exit', () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

async function findExternalBot(metadata, cleanStalePid) {
  const pidState = getPidFileState(metadata.pidPath);
  if (pidState.alive) {
    return {
      source: 'pid-file',
      pid: pidState.pid,
      port: metadata.appPort,
      message: `Bot appears to already be running from PID file ${metadata.pidPath} (pid ${pidState.pid}). Not starting another bot.`
    };
  }

  if (pidState.exists && cleanStalePid) {
    removePidFile(metadata.pidPath);
    appendLog(`Removed stale PID file ${metadata.pidPath}.`);
  }

  if (await isAppHealthResponding({ port: metadata.appPort })) {
    return {
      source: 'health',
      pid: null,
      port: metadata.appPort,
      message: `Bot appears to already be running on APP_PORT ${metadata.appPort} (/health responded). Not starting another bot.`
    };
  }

  return null;
}

function runManagedProcess(label, args, childEnv, generation, onExit) {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const child = spawn(command, args, {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  botProcess = child;
  botProcessLabel = label;
  appendLog(`Running ${label}: npm ${args.join(' ')} (pid ${child.pid}).`);
  const metadata = resolveInstanceMetadata({ repoRoot, env: process.env, envMap: childEnv });
  if (label === 'bot' && child.pid) {
    writePidFile(metadata.pidPath, child.pid);
    appendLog(`Wrote PID file ${metadata.pidPath}.`);
  }

  child.stdout.on('data', (chunk) => appendLog(chunk.toString()));
  child.stderr.on('data', (chunk) => appendLog(chunk.toString()));
  child.on('error', (error) => {
    appendLog(`${label} failed to start: ${error.message}`);
  });
  child.on('exit', (code, signal) => {
    botExit = { task: label, code, signal, exitedAt: new Date().toISOString() };
    appendLog(`${label} exited with code=${code ?? 'null'} signal=${signal ?? 'null'}.`);
    if (label === 'bot' && child.pid) {
      cleanupPidFile(metadata.pidPath, child.pid);
      appendLog(`Cleaned PID file ${metadata.pidPath}.`);
    }
    if (botProcess === child) {
      botProcess = null;
      botProcessLabel = null;
    }
    if (label === 'bot') {
      botStartedAt = null;
    }
    const exitResult = onExit?.(code, signal, generation);
    if (exitResult && typeof exitResult.catch === 'function') {
      exitResult.catch((error) => appendLog(error instanceof Error ? error.message : String(error)));
    }
  });
}

function readEnvText() {
  return readEnvTextFile(envPath, exampleEnvPath);
}

function readEnvMap() {
  return readEnvMapFile(envPath, exampleEnvPath);
}

function writeEnv(updates) {
  writeEnvFile(envPath, readEnvText(), updates, editableKeys);
}

function normalizePhoneNumber(raw) {
  return raw.replace(/\D/g, '');
}

function appendLog(message) {
  const text = message.endsWith('\n') ? message : `${message}\n`;
  logs.push(text);
  appendDiskLog(text);
  while (logs.length > logLimit) {
    logs.shift();
  }
}

function appendDiskLog(text) {
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(logPath, text, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const fallback = `[settings-ui] failed to write log file ${logPath}: ${detail}\n`;
    logs.push(fallback);
  }
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > maxBodyBytes) {
        reject(new Error('Request body too large.'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON request body.'));
      }
    });
    request.on('error', reject);
  });
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  response.end(body);
}

function sendHtml(response, html) {
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store'
  });
  response.end(html);
}

function openBrowser(url) {
  const command =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'cmd'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const opener = spawn(command, args, { detached: true, stdio: 'ignore' });
  opener.on('error', () => {
    appendLog(`Open ${url} in a browser.`);
  });
  opener.unref();
}

function renderPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Bot Settings</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f7f8fa;
      --panel: #ffffff;
      --text: #17202a;
      --muted: #5f6b7a;
      --line: #d6dbe1;
      --accent: #0f766e;
      --danger: #b42318;
      --shadow: 0 12px 32px rgb(23 32 42 / 10%);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111418;
        --panel: #181d23;
        --text: #edf2f7;
        --muted: #9aa7b6;
        --line: #303946;
        --shadow: 0 14px 36px rgb(0 0 0 / 36%);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: var(--bg);
      color: var(--text);
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 14px;
    }
    main {
      width: min(760px, calc(100vw - 32px));
      margin: 32px auto;
      display: grid;
      gap: 16px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    h1 {
      margin: 0;
      font-size: 22px;
      font-weight: 700;
      letter-spacing: 0;
    }
    .status {
      border: 1px solid var(--line);
      border-radius: 999px;
      padding: 6px 12px;
      color: var(--muted);
      background: var(--panel);
      white-space: nowrap;
    }
    .status.running {
      color: var(--accent);
      border-color: color-mix(in srgb, var(--accent), var(--line) 40%);
    }
    section {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      box-shadow: var(--shadow);
      padding: 18px;
    }
    form {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 14px 16px;
    }
    label {
      display: grid;
      gap: 7px;
      color: var(--muted);
      font-weight: 600;
    }
    .span-2 { grid-column: 1 / -1; }
    .check {
      display: flex;
      align-items: center;
      gap: 10px;
      min-height: 38px;
      color: var(--text);
    }
    input, select {
      width: 100%;
      min-height: 38px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: transparent;
      color: var(--text);
      padding: 8px 10px;
      font: inherit;
    }
    input[type="checkbox"] {
      width: 18px;
      min-height: 18px;
      accent-color: var(--accent);
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 16px;
    }
    button {
      min-height: 38px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: var(--panel);
      color: var(--text);
      padding: 8px 12px;
      font: inherit;
      font-weight: 700;
      cursor: pointer;
    }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: white;
    }
    button.danger {
      border-color: color-mix(in srgb, var(--danger), var(--line) 35%);
      color: var(--danger);
    }
    #message {
      color: var(--muted);
      min-height: 20px;
    }
    .meta {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 16px;
    }
    .meta div {
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 6px;
      padding: 8px 10px;
    }
    .meta span {
      display: block;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
    }
    .meta b {
      display: block;
      margin-top: 4px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 13px;
      font-weight: 600;
    }
    pre {
      margin: 0;
      min-height: 180px;
      max-height: 360px;
      overflow: auto;
      border-radius: 6px;
      border: 1px solid var(--line);
      padding: 12px;
      background: color-mix(in srgb, var(--panel), #000 5%);
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 12px;
      line-height: 1.45;
    }
    @media (max-width: 640px) {
      main { width: min(100vw - 20px, 760px); margin: 20px auto; }
      header { align-items: flex-start; flex-direction: column; }
      form { grid-template-columns: 1fr; }
      .meta { grid-template-columns: 1fr; }
      .span-2 { grid-column: auto; }
      button { flex: 1 1 120px; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Bot Settings</h1>
      <div id="status" class="status">Stopped</div>
    </header>
    <section>
      <div class="meta">
        <div><span>Instance</span><b id="metaInstance"></b></div>
        <div><span>App</span><b id="metaApp"></b></div>
        <div><span>Env</span><b id="metaEnv"></b></div>
        <div><span>Log</span><b id="metaLog"></b></div>
      </div>
      <form id="settings-form">
        <label class="check span-2">
          <input id="enableWhatsappRuntime" type="checkbox">
          WhatsApp runtime
        </label>
        <label>
          Link method
          <select id="waLinkMethod">
            <option value="pairing_code">Pairing code</option>
            <option value="qr">QR code</option>
          </select>
        </label>
        <label>
          Pairing phone
          <input id="waPairingPhoneNumber" inputmode="tel" autocomplete="tel" placeholder="+351 912 345 678">
        </label>
        <label class="check">
          <input id="waPairingCodeShowNotification" type="checkbox">
          Phone notification
        </label>
        <label>
          Code refresh
          <input id="waPairingCodeIntervalMs" type="number" min="1" step="1000">
        </label>
      </form>
      <div class="actions">
        <button id="save" type="button">Save</button>
        <button id="start" class="primary" type="button">Start Bot</button>
        <button id="stop" class="danger" type="button">Stop Bot</button>
        <button id="refresh" type="button">Refresh</button>
      </div>
      <p id="message"></p>
    </section>
    <section>
      <pre id="logs"></pre>
    </section>
  </main>
  <script>
    const fields = {
      enableWhatsappRuntime: document.querySelector('#enableWhatsappRuntime'),
      waLinkMethod: document.querySelector('#waLinkMethod'),
      waPairingPhoneNumber: document.querySelector('#waPairingPhoneNumber'),
      waPairingCodeShowNotification: document.querySelector('#waPairingCodeShowNotification'),
      waPairingCodeIntervalMs: document.querySelector('#waPairingCodeIntervalMs')
    };
    const statusNode = document.querySelector('#status');
    const messageNode = document.querySelector('#message');
    const logsNode = document.querySelector('#logs');
    const metaNodes = {
      instance: document.querySelector('#metaInstance'),
      app: document.querySelector('#metaApp'),
      env: document.querySelector('#metaEnv'),
      log: document.querySelector('#metaLog')
    };

    function readForm() {
      return {
        enableWhatsappRuntime: fields.enableWhatsappRuntime.checked,
        waLinkMethod: fields.waLinkMethod.value,
        waPairingPhoneNumber: fields.waPairingPhoneNumber.value.trim(),
        waPairingCodeShowNotification: fields.waPairingCodeShowNotification.checked,
        waPairingCodeIntervalMs: Number(fields.waPairingCodeIntervalMs.value || 180000)
      };
    }

    function applySettings(settings) {
      fields.enableWhatsappRuntime.checked = settings.enableWhatsappRuntime;
      fields.waLinkMethod.value = settings.waLinkMethod;
      fields.waPairingPhoneNumber.value = settings.waPairingPhoneNumber;
      fields.waPairingCodeShowNotification.checked = settings.waPairingCodeShowNotification;
      fields.waPairingCodeIntervalMs.value = settings.waPairingCodeIntervalMs;
    }

    function applyState(state, options = {}) {
      const settings = state.settings;
      const syncSettings = options.syncSettings === true;
      if (syncSettings) {
        applySettings(settings);
      }
      statusNode.textContent = statusText(state);
      statusNode.classList.toggle('running', state.bot.running);
      setMeta(metaNodes.instance, state.botInstanceId);
      setMeta(metaNodes.app, state.appBaseUrl || ('http://localhost:' + state.appPort));
      setMeta(metaNodes.env, state.envPath);
      setMeta(metaNodes.log, state.logPath);
      logsNode.textContent = state.logs || '';
      logsNode.scrollTop = logsNode.scrollHeight;
    }

    function statusText(state) {
      if (!state.bot.running) {
        return 'Stopped';
      }
      if (state.bot.task === 'migration') {
        return 'Migrating';
      }
      if (state.bot.managed) {
        return 'Running';
      }
      if (state.bot.external && state.bot.external.source === 'pid-file') {
        return 'Running elsewhere';
      }
      return 'Running externally';
    }

    function setMeta(node, value) {
      const text = String(value || '');
      node.textContent = text;
      node.title = text;
    }

    async function request(path, method = 'GET', body) {
      const response = await fetch(path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || 'Request failed.');
      }
      return payload;
    }

    async function refresh(options = {}) {
      applyState(await request('/api/settings'), options);
    }

    async function act(path, label) {
      messageNode.textContent = '';
      try {
        const state = await request(path, 'POST', readForm());
        applyState(state, { syncSettings: true });
        messageNode.textContent = path === '/api/start' && state.bot.external
          ? state.bot.external.message || 'Already running externally.'
          : label;
      } catch (error) {
        messageNode.textContent = error.message;
      }
    }

    document.querySelector('#save').addEventListener('click', () => act('/api/settings', 'Saved.'));
    document.querySelector('#start').addEventListener('click', () => act('/api/start', 'Started.'));
    document.querySelector('#stop').addEventListener('click', () => act('/api/stop', 'Stopped.'));
    document.querySelector('#refresh').addEventListener('click', () => refresh({ syncSettings: true }));
    refresh({ syncSettings: true });
    setInterval(() => refresh({ syncSettings: false }), 2000);
  </script>
</body>
</html>`;
}
