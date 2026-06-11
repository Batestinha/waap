#!/usr/bin/env node
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanupPidFile,
  defaultBotEnvFile,
  getPidFileState,
  isPidAlive,
  isAppHealthResponding,
  isDatabasePortListening,
  isLocalDatabaseUrl,
  parseBoolean,
  parsePort,
  parsePositiveInt,
  readEnvMap as readEnvMapFile,
  readEnvText as readEnvTextFile,
  removePidFile,
  resolveBotRunCommand,
  resolveEnvPath,
  resolveInstanceMetadata,
  safeFileComponent,
  sendSignalToPid,
  selectedBotEnvFile,
  writeEnvFile,
  writePidFile
} from './bot-settings-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const exampleEnvPath = path.join(repoRoot, '.env.example');
const host = process.env.BOT_SETTINGS_HOST || '127.0.0.1';
const port = parsePort(process.env.BOT_SETTINGS_PORT, 3100);
const maxBodyBytes = 64 * 1024;
const logLimit = 500;
const gracefulStopMs = 5000;
const terminateStopMs = 2500;
const killStopMs = 1000;
const migrationRecoveryServices = ['postgres', 'redis'];
const databasePreflightTimeoutMs = 500;
const databaseStartupTimeoutMs = 30000;
const databaseStartupPollMs = 1000;
const managed = new Map();
const launcherLogs = [];
let shuttingDown = false;

const editableKeys = [
  'BOT_INSTANCE_ID',
  'APP_PORT',
  'APP_BASE_URL',
  'WA_AUTH_STRATEGY',
  'WA_LOCAL_AUTH_PATH',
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
      sendJson(response, 200, await launcherState());
      return;
    }
    if (request.method === 'POST' && request.url === '/api/instances') {
      createInstance(normalizeCreateInput(await readJson(request)));
      sendJson(response, 200, await launcherState());
      return;
    }
    const match = request.url?.match(/^\/api\/instances\/([^/]+)\/(settings|start|stop)$/);
    if (request.method === 'POST' && match) {
      const envFile = decodeURIComponent(match[1]);
      const action = match[2];
      assertKnownEnvFile(envFile);
      if (action === 'settings') {
        saveInstanceSettings(envFile, normalizeSettings(await readJson(request)));
      } else if (action === 'start') {
        saveInstanceSettings(envFile, normalizeSettings(await readJson(request)));
        await startBot(envFile);
      } else {
        await stopBot(envFile);
      }
      sendJson(response, 200, await launcherState());
      return;
    }
    sendJson(response, 404, { error: 'Not found' });
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(port, host, () => {
  const url = `http://${host}:${port}/`;
  appendLauncherLog(`Bot launcher: ${url}`);
  console.log(`Bot launcher: ${url}`);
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

async function launcherState() {
  const instances = await Promise.all(listBotEnvFiles().map((envFile) => instanceState(envFile)));
  const selected = selectedBotEnvFile(process.env);
  const selectedInstance = instances.find((instance) => instance.envFile === selected) ?? instances[0];
  return {
    envPath: selectedInstance?.envPath ?? resolveEnvPath(repoRoot, process.env),
    botInstanceId: selectedInstance?.botInstanceId ?? '',
    appPort: selectedInstance?.appPort ?? null,
    appBaseUrl: selectedInstance?.appBaseUrl ?? '',
    logPath: selectedInstance?.logPath ?? '',
    pidPath: selectedInstance?.pidPath ?? '',
    settings: selectedInstance?.settings ?? loadSettings(defaultBotEnvFile),
    bot: selectedInstance?.bot ?? { running: false, managed: false, external: null, pid: null, task: null, startedAt: null, exit: null },
    instances,
    launcher: {
      host,
      port,
      logs: launcherLogs.join('')
    }
  };
}

async function instanceState(envFile) {
  const env = envForFile(envFile);
  const envMap = readEnvMap(envFile);
  const metadata = resolveInstanceMetadata({ repoRoot, env, envMap });
  const runtime = managed.get(envFile);
  const external = runtime?.process ? null : await findExternalBot(metadata, false, envFile);

  return {
    envFile,
    envPath: metadata.envPath,
    botInstanceId: metadata.botInstanceId,
    appPort: metadata.appPort,
    appBaseUrl: metadata.appBaseUrl,
    logPath: metadata.logPath,
    pidPath: metadata.pidPath,
    settings: loadSettings(envFile),
    bot: {
      running: Boolean(runtime?.process) || Boolean(external),
      managed: Boolean(runtime?.process),
      external,
      pid: runtime?.process?.pid ?? external?.pid ?? null,
      task: runtime?.label ?? external?.source ?? null,
      startedAt: runtime?.startedAt ?? null,
      exit: runtime?.exit ?? null
    },
    logs: instanceLogs(envFile)
  };
}

function listBotEnvFiles() {
  const files = new Set([defaultBotEnvFile]);
  for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    if (entry.name === '.env.example' || entry.name.endsWith('.example')) {
      continue;
    }
    if (entry.name === '.env' || entry.name.startsWith('.env.')) {
      files.add(entry.name);
    }
  }
  return [...files].sort((left, right) => left.localeCompare(right));
}

function assertKnownEnvFile(envFile) {
  if (!listBotEnvFiles().includes(envFile)) {
    throw new Error(`Unknown bot env file: ${envFile}`);
  }
}

function envForFile(envFile) {
  return { ...process.env, BOT_ENV_FILE: envFile };
}

function envPathForFile(envFile) {
  return resolveEnvPath(repoRoot, envForFile(envFile));
}

function readEnvText(envFile) {
  return readEnvTextFile(envPathForFile(envFile), exampleEnvPath);
}

function readEnvMap(envFile) {
  return readEnvMapFile(envPathForFile(envFile), exampleEnvPath);
}

function loadSettings(envFile) {
  const env = readEnvMap(envFile);
  return {
    enableWhatsappRuntime: parseBoolean(env.ENABLE_WHATSAPP_RUNTIME, false),
    waLinkMethod: env.WA_LINK_METHOD === 'qr' ? 'qr' : 'pairing_code',
    waPairingPhoneNumber: env.WA_PAIRING_PHONE_NUMBER || '',
    waPairingCodeShowNotification: parseBoolean(env.WA_PAIRING_CODE_SHOW_NOTIFICATION, true),
    waPairingCodeIntervalMs: parsePositiveInt(env.WA_PAIRING_CODE_INTERVAL_MS, 180000),
    envExists: existsSync(envPathForFile(envFile))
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
  validatePairingSettings(settings);
  return settings;
}

function normalizeCreateInput(input) {
  const botInstanceId = String(input.botInstanceId || '').trim();
  if (!botInstanceId) {
    throw new Error('Bot instance ID is required.');
  }
  const safeInstanceId = safeFileComponent(botInstanceId);
  const appPort = parsePort(input.appPort, 0);
  if (!appPort) {
    throw new Error('A valid app port is required.');
  }
  const settings = normalizeSettings(input);
  return {
    botInstanceId,
    safeInstanceId,
    envFile: input.envFile ? String(input.envFile).trim() : `.env.${safeInstanceId}`,
    appPort,
    appBaseUrl: String(input.appBaseUrl || `http://localhost:${appPort}`).trim(),
    waLocalAuthPath: String(input.waLocalAuthPath || `.wwebjs_auth/${safeInstanceId}`).trim(),
    settings
  };
}

function validatePairingSettings(settings) {
  if (
    settings.enableWhatsappRuntime &&
    settings.waLinkMethod === 'pairing_code' &&
    !normalizePhoneNumber(settings.waPairingPhoneNumber)
  ) {
    throw new Error('WA_PAIRING_PHONE_NUMBER is required when WhatsApp runtime uses pairing code login.');
  }
}

function createInstance(input) {
  if (!input.envFile.startsWith('.env.')) {
    throw new Error('New bot env files must use the .env.<name> format.');
  }
  if (listBotEnvFiles().includes(input.envFile)) {
    throw new Error(`${input.envFile} already exists.`);
  }
  const updates = {
    BOT_INSTANCE_ID: input.botInstanceId,
    APP_PORT: String(input.appPort),
    APP_BASE_URL: input.appBaseUrl,
    WA_AUTH_STRATEGY: 'local',
    WA_LOCAL_AUTH_PATH: input.waLocalAuthPath,
    ENABLE_WHATSAPP_RUNTIME: String(input.settings.enableWhatsappRuntime),
    WA_LINK_METHOD: input.settings.waLinkMethod,
    WA_PAIRING_PHONE_NUMBER: input.settings.waPairingPhoneNumber,
    WA_PAIRING_CODE_SHOW_NOTIFICATION: String(input.settings.waPairingCodeShowNotification),
    WA_PAIRING_CODE_INTERVAL_MS: String(input.settings.waPairingCodeIntervalMs)
  };
  writeEnvFile(envPathForFile(input.envFile), readEnvText(defaultBotEnvFile), updates, editableKeys);
  appendInstanceLog(input.envFile, `Created bot config ${input.envFile}.`);
}

function saveInstanceSettings(envFile, settings) {
  const updates = {
    ENABLE_WHATSAPP_RUNTIME: String(settings.enableWhatsappRuntime),
    WA_LINK_METHOD: settings.waLinkMethod,
    WA_PAIRING_PHONE_NUMBER: settings.waPairingPhoneNumber,
    WA_PAIRING_CODE_SHOW_NOTIFICATION: String(settings.waPairingCodeShowNotification),
    WA_PAIRING_CODE_INTERVAL_MS: String(settings.waPairingCodeIntervalMs)
  };
  writeEnvFile(envPathForFile(envFile), readEnvText(envFile), updates, editableKeys);
  appendInstanceLog(envFile, 'Saved WhatsApp runtime settings.');
}

async function startBot(envFile) {
  const runtime = ensureRuntime(envFile);
  if (runtime.process) {
    appendInstanceLog(envFile, 'Bot is already running.');
    return;
  }

  const env = envForFile(envFile);
  const envMap = readEnvMap(envFile);
  const metadata = resolveInstanceMetadata({ repoRoot, env, envMap });
  const duplicate = await findExternalBot(metadata, true, envFile);
  if (duplicate) {
    runtime.exit = {
      task: 'duplicate-check',
      code: null,
      signal: null,
      exitedAt: new Date().toISOString(),
      reason: duplicate.message
    };
    appendInstanceLog(envFile, duplicate.message);
    return;
  }

  const childEnv = { ...process.env, ...envMap, BOT_ENV_FILE: envFile };
  const generation = runtime.generation + 1;
  runtime.generation = generation;
  runtime.exit = null;
  runtime.startedAt = new Date().toISOString();
  await preflightDatabaseThenRunMigration(envFile, metadata, childEnv, generation);
}

async function preflightDatabaseThenRunMigration(envFile, metadata, childEnv, generation) {
  const runtime = ensureRuntime(envFile);
  if (!isLocalDatabaseUrl(childEnv.DATABASE_URL)) {
    runMigrationThenBot(envFile, metadata, childEnv, generation);
    return;
  }

  const listening = await isDatabasePortListening({
    databaseUrl: childEnv.DATABASE_URL,
    timeoutMs: databasePreflightTimeoutMs
  });
  if (generation !== runtime.generation) {
    runtime.startedAt = null;
    return;
  }
  if (listening) {
    appendInstanceLog(envFile, 'Database preflight passed; local database port is listening.');
    runMigrationThenBot(envFile, metadata, childEnv, generation);
    return;
  }

  appendInstanceLog(
    envFile,
    `Database preflight failed; starting Docker services before migrations: ${migrationRecoveryServices.join(', ')}.`
  );
  runDockerManagedProcess(envFile, 'database preflight', ['compose', 'up', '-d', ...migrationRecoveryServices], childEnv, generation, async (dockerCode) => {
    const currentRuntime = ensureRuntime(envFile);
    if (generation !== currentRuntime.generation) {
      currentRuntime.startedAt = null;
      return;
    }
    if (dockerCode !== 0) {
      currentRuntime.startedAt = null;
      return;
    }
    const ready = await waitForDatabasePort(childEnv.DATABASE_URL);
    if (generation !== currentRuntime.generation) {
      currentRuntime.startedAt = null;
      return;
    }
    if (!ready) {
      currentRuntime.startedAt = null;
      appendInstanceLog(envFile, `Database did not start listening within ${databaseStartupTimeoutMs}ms.`);
      return;
    }
    appendInstanceLog(envFile, 'Database is listening; applying migrations.');
    runMigrationThenBot(envFile, metadata, childEnv, generation);
  });
}

async function waitForDatabasePort(databaseUrl) {
  const deadline = Date.now() + databaseStartupTimeoutMs;
  while (Date.now() <= deadline) {
    if (await isDatabasePortListening({ databaseUrl, timeoutMs: databasePreflightTimeoutMs })) {
      return true;
    }
    await sleep(databaseStartupPollMs);
  }
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function runMigrationThenBot(envFile, metadata, childEnv, generation) {
  appendInstanceLog(envFile, 'Applying database migrations before starting the bot.');
  runNpmManagedProcess(envFile, 'migration', ['run', 'prisma:migrate'], childEnv, generation, async (code) => {
    const runtime = ensureRuntime(envFile);
    if (generation !== runtime.generation) {
      runtime.startedAt = null;
      return;
    }
    if (code !== 0) {
      runtime.startedAt = null;
      return;
    }
    appendInstanceLog(envFile, 'Database migrations applied.');
    const duplicateAfterMigration = await findExternalBot(metadata, true, envFile);
    if (duplicateAfterMigration) {
      runtime.startedAt = null;
      runtime.exit = {
        task: 'duplicate-check',
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: duplicateAfterMigration.message
      };
      appendInstanceLog(envFile, duplicateAfterMigration.message);
      return;
    }
    runManagedProcess(envFile, 'bot', resolveBotRunCommand(repoRoot), childEnv, generation);
  });
}

async function stopBot(envFile) {
  const runtime = ensureRuntime(envFile);
  const env = envForFile(envFile);
  const envMap = readEnvMap(envFile);
  const metadata = resolveInstanceMetadata({ repoRoot, env, envMap });
  if (runtime.process) {
    const child = runtime.process;
    const label = runtime.label ?? 'process';
    appendInstanceLog(envFile, `Stopping ${label} process ${child.pid}.`);
    runtime.generation += 1;
    await stopManagedChild(envFile, child, label);
    return;
  }

  const pidState = getPidFileState(metadata.pidPath);
  if (pidState.alive && pidState.pid) {
    appendInstanceLog(envFile, `Stopping PID-file bot process ${pidState.pid}.`);
    await stopPidFileProcess(envFile, metadata.pidPath, pidState.pid);
    return;
  }

  if (pidState.exists) {
    removePidFile(metadata.pidPath);
    appendInstanceLog(envFile, `Removed stale PID file ${metadata.pidPath}.`);
  }

  if (await isAppHealthResponding({ port: metadata.appPort })) {
    appendInstanceLog(
      envFile,
      `Bot is responding on APP_PORT ${metadata.appPort}, but no live PID file exists. Stop that external process manually, then start it with this launcher.`
    );
    return;
  }

  appendInstanceLog(envFile, 'No launcher-managed or PID-file bot process is running.');
}

function ensureRuntime(envFile) {
  let runtime = managed.get(envFile);
  if (!runtime) {
    runtime = { process: null, label: null, startedAt: null, exit: null, generation: 0, logs: [] };
    managed.set(envFile, runtime);
  }
  return runtime;
}

async function findExternalBot(metadata, cleanStalePid, envFile) {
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
    appendInstanceLog(envFile, `Removed stale PID file ${metadata.pidPath}.`);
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

function runNpmManagedProcess(envFile, label, args, childEnv, generation, onExit) {
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  runManagedProcess(
    envFile,
    label,
    { command, args, display: `npm ${args.join(' ')}` },
    childEnv,
    generation,
    onExit
  );
}

function runDockerManagedProcess(envFile, label, args, childEnv, generation, onExit) {
  const command = process.platform === 'win32' ? 'docker.exe' : 'docker';
  runManagedProcess(
    envFile,
    label,
    { command, args, display: `docker ${args.join(' ')}` },
    childEnv,
    generation,
    onExit
  );
}

function runManagedProcess(envFile, label, commandSpec, childEnv, generation, onExit) {
  const runtime = ensureRuntime(envFile);
  const child = spawn(commandSpec.command, commandSpec.args, {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
  });
  runtime.process = child;
  runtime.label = label;
  appendInstanceLog(envFile, `Running ${label}: ${commandSpec.display} (pid ${child.pid}).`);

  const metadata = resolveInstanceMetadata({ repoRoot, env: childEnv, envMap: childEnv });
  if (label === 'bot' && child.pid) {
    writePidFile(metadata.pidPath, child.pid);
    appendInstanceLog(envFile, `Wrote PID file ${metadata.pidPath}.`);
  }

  child.stdout.on('data', (chunk) => appendInstanceLog(envFile, chunk.toString()));
  child.stderr.on('data', (chunk) => appendInstanceLog(envFile, chunk.toString()));
  child.on('error', (error) => {
    appendInstanceLog(envFile, `${label} failed to start: ${error.message}`);
  });
  child.on('exit', (code, signal) => {
    runtime.exit = { task: label, code, signal, exitedAt: new Date().toISOString() };
    appendInstanceLog(envFile, `${label} exited with code=${code ?? 'null'} signal=${signal ?? 'null'}.`);
    if (label === 'bot' && child.pid) {
      cleanupPidFile(metadata.pidPath, child.pid);
      appendInstanceLog(envFile, `Cleaned PID file ${metadata.pidPath}.`);
    }
    if (runtime.process === child) {
      runtime.process = null;
      runtime.label = null;
    }
    if (label === 'bot') {
      runtime.startedAt = null;
    }
    const exitResult = onExit?.(code, signal, generation);
    if (exitResult && typeof exitResult.catch === 'function') {
      exitResult.catch((error) => appendInstanceLog(envFile, error instanceof Error ? error.message : String(error)));
    }
  });
}

async function stopManagedChild(envFile, child, label) {
  if (!child.pid) {
    child.kill('SIGINT');
    return;
  }

  if (!signalPidForStop(envFile, child.pid, label, 'SIGINT')) {
    return;
  }
  if (await waitForProcessExit(child, gracefulStopMs)) {
    return;
  }

  appendInstanceLog(envFile, `${label} did not exit after ${gracefulStopMs}ms; sending SIGTERM.`);
  if (!signalPidForStop(envFile, child.pid, label, 'SIGTERM')) {
    return;
  }
  if (await waitForProcessExit(child, terminateStopMs)) {
    return;
  }

  appendInstanceLog(envFile, `${label} did not exit after SIGTERM; sending SIGKILL.`);
  if (!signalPidForStop(envFile, child.pid, label, 'SIGKILL')) {
    return;
  }
  await waitForProcessExit(child, killStopMs);
}

async function stopPidFileProcess(envFile, pidPath, pid) {
  if (!signalPidForStop(envFile, pid, 'PID-file bot', 'SIGINT')) {
    return;
  }
  if (await waitForPidExit(pid, gracefulStopMs)) {
    cleanupPidFile(pidPath, pid);
    appendInstanceLog(envFile, `Cleaned PID file ${pidPath}.`);
    return;
  }

  appendInstanceLog(envFile, `PID-file bot did not exit after ${gracefulStopMs}ms; sending SIGTERM.`);
  if (!signalPidForStop(envFile, pid, 'PID-file bot', 'SIGTERM')) {
    return;
  }
  if (await waitForPidExit(pid, terminateStopMs)) {
    cleanupPidFile(pidPath, pid);
    appendInstanceLog(envFile, `Cleaned PID file ${pidPath}.`);
    return;
  }

  appendInstanceLog(envFile, 'PID-file bot did not exit after SIGTERM; sending SIGKILL.');
  if (!signalPidForStop(envFile, pid, 'PID-file bot', 'SIGKILL')) {
    return;
  }
  if (await waitForPidExit(pid, killStopMs)) {
    cleanupPidFile(pidPath, pid);
    appendInstanceLog(envFile, `Cleaned PID file ${pidPath}.`);
    return;
  }

  appendInstanceLog(envFile, `PID-file bot process ${pid} is still alive after SIGKILL.`);
}

function signalPidForStop(envFile, pid, label, signal) {
  try {
    const { target } = sendSignalToPid(pid, signal);
    const targetDescription = target < 0 ? `process group ${Math.abs(target)}` : `process ${target}`;
    appendInstanceLog(envFile, `Sent ${signal} to ${label} ${targetDescription}.`);
    return true;
  } catch (error) {
    appendInstanceLog(envFile, `Failed to send ${signal} to ${label} ${pid}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function shutdown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  const children = [];
  for (const [envFile, runtime] of managed) {
    if (runtime.process) {
      children.push(runtime.process);
      stopBot(envFile);
    }
  }
  await Promise.all(children.map((child) => waitForProcessExit(child, 5000)));
  server.close(() => process.exit(0));
}

function waitForProcessExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const timeout = setTimeout(() => resolve(false), timeoutMs);
    timeout.unref();
    child.once('exit', () => {
      clearTimeout(timeout);
      resolve(true);
    });
  });
}

function waitForPidExit(pid, timeoutMs) {
  return new Promise((resolve) => {
    if (!isPidAlive(pid)) {
      resolve(true);
      return;
    }

    const interval = setInterval(() => {
      if (!isPidAlive(pid)) {
        clearInterval(interval);
        clearTimeout(timeout);
        resolve(true);
      }
    }, 100);
    const timeout = setTimeout(() => {
      clearInterval(interval);
      resolve(false);
    }, timeoutMs);
    interval.unref();
    timeout.unref();
  });
}

function appendInstanceLog(envFile, message) {
  const runtime = ensureRuntime(envFile);
  const text = message.endsWith('\n') ? message : `${message}\n`;
  runtime.logs.push(text);
  while (runtime.logs.length > logLimit) {
    runtime.logs.shift();
  }
  appendDiskLog(envFile, text);
}

function appendLauncherLog(message) {
  const text = message.endsWith('\n') ? message : `${message}\n`;
  launcherLogs.push(text);
  while (launcherLogs.length > logLimit) {
    launcherLogs.shift();
  }
}

function appendDiskLog(envFile, text) {
  try {
    const env = envForFile(envFile);
    const envMap = readEnvMap(envFile);
    const metadata = resolveInstanceMetadata({ repoRoot, env, envMap });
    mkdirSync(path.dirname(metadata.logPath), { recursive: true });
    appendFileSync(metadata.logPath, text, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    appendLauncherLog(`[settings-ui] failed to write ${envFile} log: ${detail}`);
  }
}

function instanceLogs(envFile) {
  return ensureRuntime(envFile).logs.join('');
}

function normalizePhoneNumber(raw) {
  return raw.replace(/\D/g, '');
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
    appendLauncherLog(`Open ${url} in a browser.`);
  });
  opener.unref();
}

function renderPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Bot Launcher</title>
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
      width: min(1120px, calc(100vw - 32px));
      margin: 28px auto;
      display: grid;
      gap: 16px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    h1, h2 {
      margin: 0;
      letter-spacing: 0;
    }
    h1 { font-size: 22px; }
    h2 { font-size: 16px; }
    section {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      box-shadow: var(--shadow);
      padding: 16px;
    }
    .layout {
      display: grid;
      grid-template-columns: minmax(260px, 340px) 1fr;
      gap: 16px;
    }
    .list {
      display: grid;
      gap: 8px;
      margin-top: 12px;
    }
    .bot-row {
      width: 100%;
      display: grid;
      gap: 3px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: transparent;
      color: var(--text);
      padding: 10px;
      text-align: left;
      cursor: pointer;
    }
    .bot-row.active {
      border-color: var(--accent);
      box-shadow: inset 3px 0 0 var(--accent);
    }
    .bot-row strong, .bot-row span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .bot-row span {
      color: var(--muted);
      font-size: 12px;
    }
    .status {
      display: inline-flex;
      align-items: center;
      border: 1px solid var(--line);
      border-radius: 999px;
      padding: 5px 10px;
      color: var(--muted);
      background: var(--panel);
      white-space: nowrap;
    }
    .status.running {
      color: var(--accent);
      border-color: color-mix(in srgb, var(--accent), var(--line) 40%);
    }
    form, .create-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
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
    .meta {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      margin: 14px 0 16px;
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
    #message {
      color: var(--muted);
      min-height: 20px;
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
    @media (max-width: 760px) {
      main { width: min(100vw - 20px, 1120px); margin: 20px auto; }
      header { align-items: flex-start; flex-direction: column; }
      .layout, form, .create-grid, .meta { grid-template-columns: 1fr; }
      .span-2 { grid-column: auto; }
      button { flex: 1 1 120px; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Bot Launcher</h1>
      <div id="launcherStatus" class="status">Loading</div>
    </header>
    <div class="layout">
      <section>
        <h2>Accounts</h2>
        <div id="botList" class="list"></div>
      </section>
      <section>
        <h2 id="activeTitle">Bot</h2>
        <div class="meta">
          <div><span>Status</span><b id="metaStatus"></b></div>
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
    </div>
    <section>
      <h2>Add Account</h2>
      <div class="create-grid">
        <label>
          Instance ID
          <input id="newBotInstanceId" placeholder="bot-a">
        </label>
        <label>
          App port
          <input id="newAppPort" type="number" min="1" max="65535" placeholder="3001">
        </label>
        <label>
          Pairing phone
          <input id="newPairingPhone" inputmode="tel" autocomplete="tel" placeholder="+351 912 345 678">
        </label>
        <label>
          Link method
          <select id="newLinkMethod">
            <option value="pairing_code">Pairing code</option>
            <option value="qr">QR code</option>
          </select>
        </label>
        <label class="check span-2">
          <input id="newEnableRuntime" type="checkbox" checked>
          WhatsApp runtime
        </label>
      </div>
      <div class="actions">
        <button id="create" class="primary" type="button">Create Account</button>
      </div>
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
    const createFields = {
      botInstanceId: document.querySelector('#newBotInstanceId'),
      appPort: document.querySelector('#newAppPort'),
      waPairingPhoneNumber: document.querySelector('#newPairingPhone'),
      waLinkMethod: document.querySelector('#newLinkMethod'),
      enableWhatsappRuntime: document.querySelector('#newEnableRuntime')
    };
    const botList = document.querySelector('#botList');
    const launcherStatus = document.querySelector('#launcherStatus');
    const titleNode = document.querySelector('#activeTitle');
    const messageNode = document.querySelector('#message');
    const logsNode = document.querySelector('#logs');
    const metaNodes = {
      status: document.querySelector('#metaStatus'),
      app: document.querySelector('#metaApp'),
      env: document.querySelector('#metaEnv'),
      log: document.querySelector('#metaLog')
    };
    let state = null;
    let activeEnvFile = null;
    let renderedLogs = '';

    function readForm() {
      return {
        enableWhatsappRuntime: fields.enableWhatsappRuntime.checked,
        waLinkMethod: fields.waLinkMethod.value,
        waPairingPhoneNumber: fields.waPairingPhoneNumber.value.trim(),
        waPairingCodeShowNotification: fields.waPairingCodeShowNotification.checked,
        waPairingCodeIntervalMs: Number(fields.waPairingCodeIntervalMs.value || 180000)
      };
    }

    function readCreateForm() {
      return {
        botInstanceId: createFields.botInstanceId.value.trim(),
        appPort: Number(createFields.appPort.value || 0),
        waPairingPhoneNumber: createFields.waPairingPhoneNumber.value.trim(),
        waLinkMethod: createFields.waLinkMethod.value,
        enableWhatsappRuntime: createFields.enableWhatsappRuntime.checked,
        waPairingCodeShowNotification: true,
        waPairingCodeIntervalMs: 180000
      };
    }

    function applySettings(settings) {
      fields.enableWhatsappRuntime.checked = settings.enableWhatsappRuntime;
      fields.waLinkMethod.value = settings.waLinkMethod;
      fields.waPairingPhoneNumber.value = settings.waPairingPhoneNumber;
      fields.waPairingCodeShowNotification.checked = settings.waPairingCodeShowNotification;
      fields.waPairingCodeIntervalMs.value = settings.waPairingCodeIntervalMs;
    }

    function applyState(nextState, options = {}) {
      state = nextState;
      if (!activeEnvFile || !state.instances.some((instance) => instance.envFile === activeEnvFile)) {
        activeEnvFile = state.instances[0]?.envFile || null;
      }
      const active = activeInstance();
      renderList();
      const runningCount = state.instances.filter((instance) => instance.bot.running).length;
      launcherStatus.textContent = runningCount ? runningCount + ' running' : 'Stopped';
      launcherStatus.classList.toggle('running', runningCount > 0);
      if (!active) {
        return;
      }
      if (options.syncSettings === true) {
        applySettings(active.settings);
      }
      titleNode.textContent = active.botInstanceId;
      setMeta(metaNodes.status, statusText(active));
      setMeta(metaNodes.app, active.appBaseUrl || ('http://localhost:' + active.appPort));
      setMeta(metaNodes.env, active.envPath);
      setMeta(metaNodes.log, active.logPath);
      renderLogs(active.logs || state.launcher.logs || '');
    }

    function activeInstance() {
      return state?.instances.find((instance) => instance.envFile === activeEnvFile) || state?.instances[0] || null;
    }

    function renderList() {
      botList.textContent = '';
      for (const instance of state.instances) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'bot-row' + (instance.envFile === activeEnvFile ? ' active' : '');
        row.innerHTML = '<strong></strong><span></span><span></span>';
        row.querySelector('strong').textContent = instance.botInstanceId;
        const spans = row.querySelectorAll('span');
        spans[0].textContent = statusText(instance) + ' - ' + instance.envFile;
        spans[1].textContent = instance.appBaseUrl || ('http://localhost:' + instance.appPort);
        row.addEventListener('click', () => {
          activeEnvFile = instance.envFile;
          renderedLogs = '';
          applyState(state, { syncSettings: true });
        });
        botList.appendChild(row);
      }
    }

    function statusText(instance) {
      if (!instance.bot.running) {
        return 'Stopped';
      }
      if (instance.bot.task === 'migration') {
        return 'Migrating';
      }
      if (instance.bot.managed) {
        return 'Running';
      }
      if (instance.bot.external && instance.bot.external.source === 'pid-file') {
        return 'Running elsewhere';
      }
      return 'Running externally';
    }

    function setMeta(node, value) {
      const text = String(value || '');
      node.textContent = text;
      node.title = text;
    }

    function renderLogs(nextLogs) {
      if (nextLogs === renderedLogs) {
        return;
      }
      const shouldStickToBottom = isScrolledNearBottom(logsNode) && !hasSelectionInside(logsNode);
      logsNode.textContent = nextLogs;
      renderedLogs = nextLogs;
      if (shouldStickToBottom) {
        logsNode.scrollTop = logsNode.scrollHeight;
      }
    }

    function isScrolledNearBottom(node) {
      return node.scrollHeight - node.scrollTop - node.clientHeight < 24;
    }

    function hasSelectionInside(node) {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        return false;
      }
      for (let index = 0; index < selection.rangeCount; index += 1) {
        const range = selection.getRangeAt(index);
        if (node.contains(range.commonAncestorContainer)) {
          return true;
        }
      }
      return false;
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

    async function act(action, label) {
      const active = activeInstance();
      if (!active) {
        return;
      }
      messageNode.textContent = '';
      try {
        const url = '/api/instances/' + encodeURIComponent(active.envFile) + '/' + action;
        const nextState = await request(url, 'POST', readForm());
        applyState(nextState, { syncSettings: true });
        const refreshed = activeInstance();
        messageNode.textContent = action === 'start' && refreshed?.bot.external
          ? refreshed.bot.external.message || 'Already running externally.'
          : label;
      } catch (error) {
        messageNode.textContent = error.message;
      }
    }

    async function createAccount() {
      messageNode.textContent = '';
      try {
        const nextState = await request('/api/instances', 'POST', readCreateForm());
        const createdId = createFields.botInstanceId.value.trim();
        state = nextState;
        activeEnvFile = state.instances.find((instance) => instance.botInstanceId === createdId)?.envFile || state.instances.at(-1)?.envFile || null;
        applyState(state, { syncSettings: true });
        messageNode.textContent = 'Created account.';
      } catch (error) {
        messageNode.textContent = error.message;
      }
    }

    document.querySelector('#save').addEventListener('click', () => act('settings', 'Saved.'));
    document.querySelector('#start').addEventListener('click', () => act('start', 'Started.'));
    document.querySelector('#stop').addEventListener('click', () => act('stop', 'Stopped.'));
    document.querySelector('#refresh').addEventListener('click', () => refresh({ syncSettings: true }));
    document.querySelector('#create').addEventListener('click', createAccount);
    refresh({ syncSettings: true });
    setInterval(() => refresh({ syncSettings: false }), 2000);
  </script>
</body>
</html>`;
}
