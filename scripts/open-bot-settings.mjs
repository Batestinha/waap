#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parsePort,
  readEnvMap,
  resolveEnvPath,
  resolveInstanceMetadata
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

const runningState = await getSettingsUiState();
if (runningState) {
  if (Array.isArray(runningState.instances)) {
    openBrowser(url);
  } else {
  const runningEnvPath = runningState.envPath ? path.resolve(runningState.envPath) : '';
  if (runningEnvPath && runningEnvPath !== metadata.envPath) {
    console.error(
      `Settings UI on ${url} is using ${runningEnvPath}. ` +
      `Set BOT_SETTINGS_PORT for ${metadata.envPath} to run another wrapper.`
    );
    process.exitCode = 1;
  } else {
    openBrowser(url);
  }
  }
} else {
  const child = spawn(process.execPath, ['scripts/bot-settings-ui.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, BOT_ENV_FILE: metadata.envFile },
    stdio: 'inherit'
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exitCode = code ?? 0;
  });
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

function openBrowser(targetUrl) {
  const command =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'cmd'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', targetUrl] : [targetUrl];
  const opener = spawn(command, args, { detached: true, stdio: 'ignore' });
  opener.on('error', (error) => {
    console.error(`Open ${targetUrl} in a browser. Failed to launch browser: ${error.message}`);
    process.exitCode = 1;
  });
  opener.unref();
}
