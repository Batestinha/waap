import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createConnection as netCreateConnection } from 'node:net';
import path from 'node:path';
import dotenv from 'dotenv';

export const defaultBotEnvFile = '.env';
export const defaultBotInstanceId = 'local-dev';

export function selectedBotEnvFile(env = process.env) {
  return env.BOT_ENV_FILE?.trim() || defaultBotEnvFile;
}

export function resolveEnvPath(repoRoot, env = process.env) {
  return path.resolve(repoRoot, selectedBotEnvFile(env));
}

export function loadSelectedEnv(repoRoot, env = process.env) {
  const envFile = selectedBotEnvFile(env);
  const envPath = resolveEnvPath(repoRoot, env);
  dotenv.config({
    path: envPath,
    processEnv: env,
    quiet: true
  });
  return { env, envFile, envPath };
}

export function readEnvText(envPath, exampleEnvPath) {
  if (existsSync(envPath)) {
    return readFileSync(envPath, 'utf8');
  }
  if (existsSync(exampleEnvPath)) {
    return readFileSync(exampleEnvPath, 'utf8');
  }
  return '';
}

export function readEnvMap(envPath, exampleEnvPath) {
  return readEnvMapFromText(readEnvText(envPath, exampleEnvPath));
}

export function readEnvMapFromText(text) {
  const map = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) {
      continue;
    }
    map[match[1]] = unquoteEnvValue(match[2]);
  }
  return map;
}

export function writeEnvFile(envPath, sourceText, updates, editableKeys) {
  const sourceLines = sourceText ? sourceText.split(/\r?\n/) : [];
  const seen = new Set();
  const lines = sourceLines.map((line) => {
    const match = line.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*)=(.*)$/);
    if (!match || !Object.prototype.hasOwnProperty.call(updates, match[2])) {
      return line;
    }
    const key = match[2];
    seen.add(key);
    return `${match[1]}${key}${match[3]}=${quoteEnvValue(updates[key])}`;
  });

  for (const key of editableKeys) {
    if (Object.prototype.hasOwnProperty.call(updates, key) && !seen.has(key)) {
      lines.push(`${key}=${quoteEnvValue(updates[key])}`);
    }
  }

  writeFileSync(envPath, `${lines.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
}

export function unquoteEnvValue(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function quoteEnvValue(value) {
  const raw = String(value ?? '');
  if (!raw || /^[A-Za-z0-9_./:@-]+$/.test(raw)) {
    return raw;
  }
  return JSON.stringify(raw);
}

export function parseBoolean(value, fallback) {
  if (value === undefined || value === '') {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

export function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parsePort(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

export function safeFileComponent(value) {
  const safe = String(value || defaultBotInstanceId)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || defaultBotInstanceId;
}

export function resolveInstanceMetadata({ repoRoot, env = process.env, envMap = {} }) {
  const botInstanceId = envMap.BOT_INSTANCE_ID || env.BOT_INSTANCE_ID || defaultBotInstanceId;
  const safeInstanceId = safeFileComponent(botInstanceId);
  const envPath = resolveEnvPath(repoRoot, env);
  const appPort = parsePort(envMap.APP_PORT ?? env.APP_PORT, 3000);

  return {
    envFile: selectedBotEnvFile(env),
    envPath,
    botInstanceId,
    safeInstanceId,
    appPort,
    appBaseUrl: envMap.APP_BASE_URL || env.APP_BASE_URL || `http://localhost:${appPort}`,
    logPath:
      env.BOT_INSTANCE_LOG_PATH ||
      envMap.BOT_INSTANCE_LOG_PATH ||
      env.BOT_SETTINGS_LOG_PATH ||
      envMap.BOT_SETTINGS_LOG_PATH ||
      path.join(repoRoot, 'logs', `${safeInstanceId}-bot-instance.log`),
    pidPath: path.join(repoRoot, 'tmp', `${safeInstanceId}.pid`)
  };
}

export function resolveBotRunCommand(repoRoot, platform = process.platform) {
  const executable = platform === 'win32' ? 'tsx.cmd' : 'tsx';
  const relativeCommand = path.join('node_modules', '.bin', executable);
  return {
    command: path.join(repoRoot, relativeCommand),
    args: ['src/runtime/botInstance/main.ts'],
    display: `${relativeCommand} src/runtime/botInstance/main.ts`
  };
}

export function isLocalDatabaseUrl(databaseUrl) {
  const target = parseDatabaseTcpTarget(databaseUrl);
  return Boolean(target && ['localhost', '127.0.0.1', '::1'].includes(target.host));
}

export function parseDatabaseTcpTarget(databaseUrl) {
  if (!databaseUrl) {
    return null;
  }

  try {
    const parsed = new URL(databaseUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const defaultPort = parsed.protocol.startsWith('postgres') ? 5432 : null;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    return { host, port };
  } catch {
    return null;
  }
}

export function isDatabasePortListening({
  databaseUrl,
  timeoutMs = 500,
  createConnection = netCreateConnection
}) {
  const target = parseDatabaseTcpTarget(databaseUrl);
  if (!target) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const socket = createConnection(target);
    let settled = false;
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export function readPidFile(pidPath) {
  try {
    const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid, kill = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function sendSignalToPid(pid, signal, { platform = process.platform, kill = process.kill } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid process id: ${pid}`);
  }

  const targets = platform === 'win32' ? [pid] : [-pid, pid];
  let lastError;
  for (const target of targets) {
    try {
      kill(target, signal);
      return { target };
    } catch (error) {
      lastError = error;
      if (error?.code !== 'ESRCH') {
        throw error;
      }
    }
  }

  throw lastError ?? new Error(`Process ${pid} is not running.`);
}

export function getPidFileState(pidPath, kill = process.kill) {
  const exists = existsSync(pidPath);
  const pid = exists ? readPidFile(pidPath) : null;
  return {
    exists,
    pid,
    alive: pid !== null && isPidAlive(pid, kill)
  };
}

export function writePidFile(pidPath, pid) {
  mkdirSync(path.dirname(pidPath), { recursive: true });
  writeFileSync(pidPath, `${pid}\n`, 'utf8');
}

export function removePidFile(pidPath) {
  rmSync(pidPath, { force: true });
}

export function cleanupPidFile(pidPath, pid) {
  if (readPidFile(pidPath) === pid) {
    removePidFile(pidPath);
  }
}

export function isAppHealthResponding({
  host = '127.0.0.1',
  port,
  timeoutMs = 500,
  request = httpRequest
}) {
  return new Promise((resolve) => {
    const req = request(
      {
        host,
        port,
        path: '/health',
        method: 'GET',
        timeout: timeoutMs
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
