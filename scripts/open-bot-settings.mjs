#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { request } from 'node:http';

const host = process.env.BOT_SETTINGS_HOST || '127.0.0.1';
const port = Number.parseInt(process.env.BOT_SETTINGS_PORT || '3100', 10);
const url = `http://${host}:${port}/`;

if (await isSettingsUiRunning()) {
  openBrowser(url);
} else {
  const child = spawn(process.execPath, ['scripts/bot-settings-ui.mjs'], {
    cwd: process.cwd(),
    env: process.env,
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

function isSettingsUiRunning() {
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
        response.resume();
        resolve(response.statusCode === 200);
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
