import { closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';

export const defaultBotEnvFile = '.env';
export const defaultWhatsAppAccountId = 'docker-local';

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

  // The production lifecycle broker requires private descriptors. Set the
  // mode on both creation and update without following a replacement symlink.
  const descriptor = openSync(envPath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.nlink !== 1) {
      throw new Error('Runtime descriptor must be a regular file with one link.');
    }
    fchmodSync(descriptor, 0o600);
    ftruncateSync(descriptor, 0);
    writeFileSync(descriptor, `${lines.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
  } finally {
    closeSync(descriptor);
  }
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
  const safe = String(value || defaultWhatsAppAccountId)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || defaultWhatsAppAccountId;
}

export function resolveRuntimeMetadata({ repoRoot, env = process.env, envMap = {} }) {
  const whatsAppAccountId = envMap.WHATSAPP_ACCOUNT_ID || env.WHATSAPP_ACCOUNT_ID || defaultWhatsAppAccountId;
  const safeAccountId = safeFileComponent(whatsAppAccountId);
  const envPath = resolveEnvPath(repoRoot, env);
  const appPort = parsePort(envMap.APP_PORT ?? env.APP_PORT, 3000);

  return {
    envFile: selectedBotEnvFile(env),
    envPath,
    composeInfraMode: normalizeComposeInfraMode(envMap.COMPOSE_INFRA_MODE ?? env.COMPOSE_INFRA_MODE),
    whatsAppAccountId,
    safeAccountId,
    appPort,
    appBaseUrl: envMap.APP_BASE_URL || env.APP_BASE_URL || `http://localhost:${appPort}`,
    logPath:
      env.RUNTIME_LOG_PATH ||
      envMap.RUNTIME_LOG_PATH ||
      path.posix.join('/app/logs', `${safeAccountId}-account.log`),
    pidPath: path.posix.join('/app/tmp', `${safeAccountId}.pid`)
  };
}

export function dockerComposeCommand(args, platform = process.platform) {
  return {
    command: platform === 'win32' ? 'docker.exe' : 'docker',
    args: ['compose', ...args],
    display: `docker compose ${args.join(' ')}`
  };
}

export function composeEnvFileArgs(envFile, projectKey, infraMode = 'local') {
  const args = normalizeComposeInfraMode(infraMode) === 'external'
    ? ['-f', 'docker-compose.yml', '-f', 'docker-compose.external-infra.yml']
    : [];
  if (!envFile || envFile === '.env') {
    return args;
  }
  return [...args, '--env-file', envFile, '-p', composeProjectName(projectKey ?? envFileProjectKey(envFile))];
}

export function normalizeComposeInfraMode(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'local') {
    return 'local';
  }
  if (normalized === 'external') {
    return 'external';
  }
  throw new Error('COMPOSE_INFRA_MODE must be either "local" or "external".');
}

export function composeProjectName(projectKey) {
  return `wa-bot-${safeComposeComponent(projectKey)}`;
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

function envFileProjectKey(envFile) {
  const trimmed = String(envFile || '').trim().replace(/^.*[/\\]/, '');
  return trimmed.startsWith('.env.') ? trimmed.slice('.env.'.length) : trimmed.replace(/^\.+/, '');
}

function safeComposeComponent(value) {
  const safe = String(value || 'instance')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || 'instance';
}
