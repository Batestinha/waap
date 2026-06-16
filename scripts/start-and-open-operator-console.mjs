#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dockerComposeCommand,
  loadSelectedEnv,
  parsePort,
  readEnvMap,
  resolveEnvPath,
  resolveInstanceMetadata,
  safeFileComponent
} from './operator-console-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

loadSelectedEnv(repoRoot, process.env);
const envPath = resolveEnvPath(repoRoot, process.env);
const exampleEnvPath = path.join(repoRoot, '.env.docker.example');
const envMap = readEnvMap(envPath, exampleEnvPath);
const metadata = resolveInstanceMetadata({ repoRoot, env: process.env, envMap });
let operatorConsole = resolveOperatorConsoleTarget();
const operatorConsoleLogPath = path.join(repoRoot, 'logs', `${safeFileComponent(metadata.botInstanceId)}-operator-console.log`);

const initialProbe = await probeOperatorConsole(operatorConsole);
if (!initialProbe.running && initialProbe.responding) {
  const fallback = await resolveFallbackOperatorConsoleTarget(operatorConsole);
  if (!fallback) {
    const service = initialProbe.service ? ` (${initialProbe.service})` : '';
    console.error(
      `Port ${operatorConsole.port} is already serving another HTTP service${service}. ` +
        'Stop that process or set OPERATOR_CONSOLE_PORT to an available port.'
    );
    process.exit(1);
  }
  const service = initialProbe.service ? ` (${initialProbe.service})` : '';
  console.warn(
    `Port ${operatorConsole.port} is already serving another HTTP service${service}; ` +
      `starting this operator console on ${fallback.target.url}.`
  );
  operatorConsole = fallback.target;
  if (fallback.running) {
    console.log('Operator console already running.');
  }
}

if (!(await isOperatorConsoleRunning())) {
  let started;
  try {
    started = await startOperatorConsole();
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}. Logs: ${operatorConsoleLogPath}`);
    process.exit(1);
  }
  const ready = await waitForOperatorConsole();
  if (!ready) {
    console.error(`Operator console did not start on ${operatorConsole.url}. Logs: ${started.logPath}`);
    process.exit(1);
  }
  console.log('Operator console started.');
}

const openUrl = await resolveOperatorConsoleOpenUrl();
openBrowser(openUrl);

function resolveOperatorConsoleTarget() {
  const host = envValue('OPERATOR_CONSOLE_HOST', 'PANEL_HOST') || '127.0.0.1';
  const port = parsePort(envValue('OPERATOR_CONSOLE_PORT', 'PANEL_PORT'), 3100);
  const publicOrigin = envValue('OPERATOR_CONSOLE_PUBLIC_ORIGIN', 'PANEL_PUBLIC_ORIGIN') || defaultOrigin(host, port);
  return {
    bindHost: host,
    host: hostForRequest(host),
    port,
    url: `${publicOrigin.replace(/\/+$/, '')}/`
  };
}

async function resolveFallbackOperatorConsoleTarget(baseTarget) {
  for (let port = baseTarget.port + 1; port <= baseTarget.port + 20 && port <= 65535; port += 1) {
    const target = {
      ...baseTarget,
      port,
      url: `${defaultOrigin(baseTarget.bindHost, port).replace(/\/+$/, '')}/`
    };
    const probe = await probeOperatorConsole(target);
    if (probe.running) {
      return { target, running: true };
    }
    if (!probe.responding) {
      return { target, running: false };
    }
  }
  return null;
}

async function startOperatorConsole() {
  mkdirSync(path.dirname(operatorConsoleLogPath), { recursive: true });
  const out = openSync(operatorConsoleLogPath, 'a');
  try {
    await runDockerCompose(['up', '-d', 'postgres', 'redis'], out);
    await runDockerCompose(['--profile', 'tools', 'run', '--rm', 'migrate'], out);
    await runDockerCompose(['up', '-d', 'bot', 'operator-console'], out);
    return { logPath: operatorConsoleLogPath };
  } finally {
    closeSync(out);
  }
}

function runDockerCompose(args, out) {
  const commandSpec = dockerComposeCommand(['--env-file', metadata.envFile, ...args]);
  return new Promise((resolve, reject) => {
    const child = spawn(commandSpec.command, commandSpec.args, {
      cwd: repoRoot,
      env: {
        ...process.env,
        BOT_ENV_FILE: metadata.envFile,
        NO_OPEN: '1',
        OPERATOR_CONSOLE_HOST: operatorConsole.bindHost,
        OPERATOR_CONSOLE_PORT: String(operatorConsole.port),
        OPERATOR_CONSOLE_PUBLIC_ORIGIN: operatorConsole.url.replace(/\/+$/, ''),
        OPERATOR_CONSOLE_OPEN_BROWSER: 'false'
      },
      stdio: ['ignore', out, out]
    });
    child.on('error', (error) => reject(new Error(`Failed to run ${commandSpec.display}: ${error.message}`)));
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${commandSpec.display} exited with code=${code ?? 'null'} signal=${signal ?? 'null'}`));
    });
  });
}

async function waitForOperatorConsole() {
  const deadline = Date.now() + 10000;
  while (Date.now() <= deadline) {
    if (await isOperatorConsoleRunning()) {
      return true;
    }
    await sleep(200);
  }
  return false;
}

function isOperatorConsoleRunning() {
  return probeOperatorConsole(operatorConsole).then((probe) => probe.running);
}

function probeOperatorConsole(target) {
  return new Promise((resolve) => {
    const req = request(
      {
        host: target.host,
        port: target.port,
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
            resolve({
              responding: response.statusCode === 200,
              running: response.statusCode === 200 && payload?.service === 'operator-console',
              service: typeof payload?.service === 'string' ? payload.service : null
            });
          } catch {
            resolve({ responding: response.statusCode === 200, running: false, service: null });
          }
        });
      }
    );
    req.on('error', () => resolve({ responding: false, running: false, service: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ responding: false, running: false, service: null });
    });
    req.end();
  });
}

async function resolveOperatorConsoleOpenUrl() {
  const deadline = Date.now() + 2000;
  while (Date.now() <= deadline) {
    const settingsUrl = await readOperatorConsoleUrlFromSettings();
    if (settingsUrl) {
      return settingsUrl;
    }
    const logUrl = readOperatorConsoleUrlFromLog();
    if (logUrl) {
      return logUrl;
    }
    await sleep(100);
  }
  return operatorConsole.url;
}

function readOperatorConsoleUrlFromSettings() {
  return new Promise((resolve) => {
    const req = request(
      {
        host: operatorConsole.host,
        port: operatorConsole.port,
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
            resolve(latestOperatorConsoleUrl(payload?.launcher?.logs));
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

function readOperatorConsoleUrlFromLog() {
  try {
    return latestOperatorConsoleUrl(readFileSync(operatorConsoleLogPath, 'utf8'));
  } catch {
    return null;
  }
}

function latestOperatorConsoleUrl(text) {
  if (typeof text !== 'string') {
    return null;
  }
  const matches = [...text.matchAll(/Operator console:\s+(https?:\/\/[^\s]+)/g)];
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
  const displayUrl = redactLaunchToken(targetUrl);
  const opener = spawn(commandSpec.command, commandSpec.args, {
    detached: process.platform !== 'win32',
    stdio: 'ignore'
  });
  opener.on('error', (error) => {
    console.error(`Open ${displayUrl} in a browser. Failed to launch ${commandSpec.display}: ${error.message}`);
  });
  opener.unref();
  console.log(`Operator console: ${displayUrl}`);
}

function resolveBrowserCommand(targetUrl) {
  const browserEnv = process.env.OPERATOR_CONSOLE_BROWSER || process.env.BROWSER;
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

  const profileDir = path.join(repoRoot, 'tmp', 'operator-console-browser-profiles', safeFileComponent(metadata.botInstanceId));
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

function envValue(primary, legacy) {
  return process.env[primary] || envMap[primary] || process.env[legacy] || envMap[legacy];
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

function redactLaunchToken(targetUrl) {
  try {
    const url = new URL(targetUrl);
    if (url.searchParams.has('token')) {
      url.searchParams.set('token', '[redacted]');
    }
    return url.toString();
  } catch {
    return targetUrl;
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
