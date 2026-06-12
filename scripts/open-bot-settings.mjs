#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parsePort,
  readEnvMap,
  resolveEnvPath,
  resolveInstanceMetadata,
  safeFileComponent,
  sendSignalToPid
} from './bot-settings-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const envPath = resolveEnvPath(repoRoot, process.env);
const exampleEnvPath = path.join(repoRoot, '.env.example');
const envMap = readEnvMap(envPath, exampleEnvPath);
const metadata = resolveInstanceMetadata({ repoRoot, env: process.env, envMap });
const host = process.env.BOT_SETTINGS_HOST || envMap.BOT_SETTINGS_HOST || '127.0.0.1';
const port = parsePort(process.env.BOT_SETTINGS_PORT || envMap.BOT_SETTINGS_PORT, 3100);
const url = `http://${host}:${port}/`;
let settingsUi = null;
let browser = null;
let stopping = false;

const runningState = await getSettingsUiState();
if (runningState) {
  if (Array.isArray(runningState.instances)) {
    browser = openBrowser(url);
    wireLifecycle({ ownsSettingsUi: false });
  } else {
    const runningEnvPath = runningState.envPath ? path.resolve(runningState.envPath) : '';
    if (runningEnvPath && runningEnvPath !== metadata.envPath) {
      console.error(
        `Settings UI on ${url} is using ${runningEnvPath}. ` +
        `Set BOT_SETTINGS_PORT for ${metadata.envPath} to run another wrapper.`
      );
      process.exitCode = 1;
    } else {
      browser = openBrowser(url);
      wireLifecycle({ ownsSettingsUi: false });
    }
  }
} else {
  const tsx = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
  settingsUi = spawn(path.join(repoRoot, 'node_modules', '.bin', tsx), ['src/tools/controlPanel.ts'], {
    cwd: repoRoot,
    env: { ...process.env, BOT_ENV_FILE: metadata.envFile, NO_OPEN: '1' },
    stdio: 'inherit'
  });
  settingsUi.on('exit', (code, signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    stopChild(browser, 'browser');
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exitCode = code ?? 0;
  });
  const readyState = await waitForSettingsUi();
  if (!readyState) {
    stopChild(settingsUi, 'settings UI');
    console.error(`Settings UI did not start on ${url}.`);
    process.exit(1);
  }
  browser = openBrowser(url);
  wireLifecycle({ ownsSettingsUi: true });
}

function getSettingsUiState() {
  return new Promise((resolve) => {
    const req = request(
      {
        host,
        port,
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
            resolve(response.statusCode === 200 && payload && typeof payload === 'object' ? payload : null);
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

async function waitForSettingsUi() {
  const deadline = Date.now() + 10000;
  while (Date.now() <= deadline) {
    if (settingsUi?.exitCode !== null || settingsUi?.signalCode !== null) {
      return null;
    }
    const state = await getSettingsUiState();
    if (state) {
      return state;
    }
    await sleep(200);
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function openBrowser(targetUrl) {
  const commandSpec = resolveBrowserCommand(targetUrl);
  const opener = spawn(commandSpec.command, commandSpec.args, {
    detached: process.platform !== 'win32',
    stdio: 'ignore'
  });
  opener.on('error', (error) => {
    console.error(`Open ${targetUrl} in a browser. Failed to launch ${commandSpec.display}: ${error.message}`);
    if (!stopping) {
      stopping = true;
      stopChild(settingsUi, 'settings UI');
    }
    process.exitCode = 1;
  });
  return opener;
}

function resolveBrowserCommand(targetUrl) {
  const browserEnv = process.env.BOT_SETTINGS_BROWSER || process.env.BROWSER;
  if (browserEnv) {
    const [command, ...args] = splitCommand(browserEnv);
    return { command, args: [...args, targetUrl], display: browserEnv };
  }

  if (process.platform === 'darwin') {
    return { command: 'open', args: ['-W', targetUrl], display: 'open -W' };
  }

  if (process.platform === 'win32') {
    return {
      command: 'cmd',
      args: ['/c', 'start', '/wait', '', targetUrl],
      display: 'cmd /c start /wait'
    };
  }

  const profileDir = path.join(repoRoot, 'tmp', 'settings-browser-profiles', safeFileComponent(metadata.botInstanceId));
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
    return {
      command: 'firefox',
      args: ['--new-window', targetUrl],
      display: 'firefox --new-window'
    };
  }

  return { command: 'xdg-open', args: [targetUrl], display: 'xdg-open' };
}

function splitCommand(commandLine) {
  const matches = commandLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches.map((part) => part.replace(/^(['"])(.*)\1$/, '$2'));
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

function wireLifecycle({ ownsSettingsUi }) {
  browser?.on('exit', (code, signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    if (ownsSettingsUi) {
      stopChild(settingsUi, 'settings UI');
    }
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exitCode = code ?? 0;
  });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('exit', () => {
    stopChild(browser, 'browser');
    if (ownsSettingsUi) {
      stopChild(settingsUi, 'settings UI');
    }
  });
}

function shutdown(signal) {
  if (stopping) {
    return;
  }
  stopping = true;
  stopChild(browser, 'browser');
  stopChild(settingsUi, 'settings UI');
  process.exit(0);
}

function stopChild(child, label) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  try {
    sendSignalToPid(child.pid, 'SIGTERM');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Failed to stop ${label} process ${child.pid}: ${detail}`);
  }
}
