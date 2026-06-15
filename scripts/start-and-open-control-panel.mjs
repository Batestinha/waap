#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadSelectedEnv,
  parsePort,
  readEnvMap,
  resolveEnvPath,
  resolveInstanceMetadata,
  safeFileComponent
} from './bot-settings-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

loadSelectedEnv(repoRoot, process.env);
const envPath = resolveEnvPath(repoRoot, process.env);
const exampleEnvPath = path.join(repoRoot, '.env.example');
const envMap = readEnvMap(envPath, exampleEnvPath);
const metadata = resolveInstanceMetadata({ repoRoot, env: process.env, envMap });
const panel = resolvePanelTarget();
const controlPanelLogPath = path.join(repoRoot, 'logs', `${safeFileComponent(metadata.botInstanceId)}-control-panel.log`);

if (!(await isControlPanelRunning())) {
  const started = startControlPanel();
  const ready = await waitForControlPanel(started.child);
  if (!ready) {
    console.error(`Control panel did not start on ${panel.url}. Logs: ${started.logPath}`);
    process.exit(1);
  }
  console.log('Control panel started.');
}

const openUrl = await resolveControlPanelOpenUrl();
openBrowser(openUrl);

function resolvePanelTarget() {
  const host = process.env.PANEL_HOST || process.env.BOT_SETTINGS_HOST || envMap.PANEL_HOST || envMap.BOT_SETTINGS_HOST || '127.0.0.1';
  const port = parsePort(process.env.PANEL_PORT || process.env.BOT_SETTINGS_PORT || envMap.PANEL_PORT || envMap.BOT_SETTINGS_PORT, 3100);
  const publicOrigin = process.env.PANEL_PUBLIC_ORIGIN || envMap.PANEL_PUBLIC_ORIGIN || defaultOrigin(host, port);
  return {
    host: hostForRequest(host),
    port,
    url: `${publicOrigin.replace(/\/+$/, '')}/`
  };
}

function startControlPanel() {
  const tsx = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
  mkdirSync(path.dirname(controlPanelLogPath), { recursive: true });
  const out = openSync(controlPanelLogPath, 'a');
  const child = spawn(path.join(repoRoot, 'node_modules', '.bin', tsx), ['src/tools/controlPanel.ts'], {
    cwd: repoRoot,
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      BOT_ENV_FILE: metadata.envFile,
      NO_OPEN: '1',
      PANEL_OPEN_BROWSER: 'false'
    },
    stdio: ['ignore', out, out]
  });
  child.on('error', (error) => {
    console.error(`Failed to start control panel: ${error.message}`);
  });
  child.unref();
  closeSync(out);
  return { child, logPath: controlPanelLogPath };
}

async function waitForControlPanel(child) {
  const deadline = Date.now() + 10000;
  while (Date.now() <= deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return false;
    }
    if (await isControlPanelRunning()) {
      return true;
    }
    await sleep(200);
  }
  return false;
}

function isControlPanelRunning() {
  return new Promise((resolve) => {
    const req = request(
      {
        host: panel.host,
        port: panel.port,
        path: '/api/v1/health',
        method: 'GET',
        timeout: 500
      },
      (response) => {
        let body = '';
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () => {
          try {
            const payload = body ? JSON.parse(body) : null;
            resolve(response.statusCode === 200 && payload?.service === 'control-panel');
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function resolveControlPanelOpenUrl() {
  const deadline = Date.now() + 2000;
  while (Date.now() <= deadline) {
    const settingsUrl = await readControlPanelUrlFromSettings();
    if (settingsUrl) {
      return settingsUrl;
    }
    const logUrl = readControlPanelUrlFromLog();
    if (logUrl) {
      return logUrl;
    }
    await sleep(100);
  }
  return panel.url;
}

function readControlPanelUrlFromSettings() {
  return new Promise((resolve) => {
    const req = request(
      {
        host: panel.host,
        port: panel.port,
        path: '/api/settings',
        method: 'GET',
        timeout: 500
      },
      (response) => {
        let body = '';
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () => {
          try {
            const payload = body ? JSON.parse(body) : null;
            resolve(latestControlPanelUrl(payload?.launcher?.logs));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

function readControlPanelUrlFromLog() {
  try {
    return latestControlPanelUrl(readFileSync(controlPanelLogPath, 'utf8'));
  } catch {
    return null;
  }
}

function latestControlPanelUrl(text) {
  if (typeof text !== 'string') {
    return null;
  }
  const matches = [...text.matchAll(/Control panel:\s+(https?:\/\/[^\s]+)/g)];
  const url = matches.at(-1)?.[1];
  if (!url) {
    return null;
  }
  try {
    return new URL(url).toString();
  } catch {
    return null;
  }
}

function openBrowser(targetUrl) {
  const commandSpec = resolveBrowserCommand(targetUrl);
  const opener = spawn(commandSpec.command, commandSpec.args, {
    detached: process.platform !== 'win32',
    stdio: 'ignore'
  });
  opener.on('error', (error) => {
    console.error(`Open ${targetUrl} in a browser. Failed to launch ${commandSpec.display}: ${error.message}`);
  });
  opener.unref();
  console.log(`Control panel: ${targetUrl}`);
}

function resolveBrowserCommand(targetUrl) {
  const browserEnv = process.env.BOT_SETTINGS_BROWSER || process.env.BROWSER;
  if (browserEnv) {
    const [command, ...args] = splitCommand(browserEnv);
    if (command) {
      return { command, args: [...args, targetUrl], display: browserEnv };
    }
  }

  if (process.platform === 'darwin') {
    return { command: 'open', args: [targetUrl], display: 'open' };
  }

  if (process.platform === 'win32') {
    return { command: 'cmd', args: ['/c', 'start', '', targetUrl], display: 'cmd /c start' };
  }

  const profileDir = path.join(repoRoot, 'tmp', 'control-panel-browser-profiles', safeFileComponent(metadata.botInstanceId));
  mkdirSync(profileDir, { recursive: true });
  for (const command of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser']) {
    if (commandExists(command)) {
      return {
        command,
        args: [`--user-data-dir=${profileDir}`, `--app=${targetUrl}`],
        display: `${command} --app`
      };
    }
  }

  if (commandExists('firefox')) {
    return { command: 'firefox', args: ['--new-window', targetUrl], display: 'firefox --new-window' };
  }
  return { command: 'xdg-open', args: [targetUrl], display: 'xdg-open' };
}

function commandExists(command) {
  if (command.includes(path.sep)) {
    return existsSync(command);
  }

  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (directory && existsSync(path.join(directory, command))) {
      return true;
    }
  }
  return false;
}

function defaultOrigin(host, port) {
  return `http://${hostForUrl(host)}:${port}`;
}

function hostForRequest(host) {
  const normalized = host.replace(/^\[|\]$/g, '');
  if (normalized === '0.0.0.0') {
    return '127.0.0.1';
  }
  if (normalized === '::') {
    return '::1';
  }
  return normalized;
}

function hostForUrl(host) {
  if (host === '0.0.0.0') {
    return '127.0.0.1';
  }
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function splitCommand(commandLine) {
  const matches = commandLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches.map((part) => part.replace(/^(['"])(.*)\1$/, '$2'));
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
