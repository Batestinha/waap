import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createConnection as netCreateConnection } from 'node:net';
import path from 'node:path';

export interface CommandSpec {
  command: string;
  args: string[];
  display: string;
}

export function resolveBotRunCommand(repoRoot: string, platform = process.platform): CommandSpec {
  const executable = platform === 'win32' ? 'tsx.cmd' : 'tsx';
  const relativeCommand = path.join('node_modules', '.bin', executable);
  return {
    command: path.join(repoRoot, relativeCommand),
    args: ['src/runtime/botInstance/main.ts'],
    display: `${relativeCommand} src/runtime/botInstance/main.ts`
  };
}

export function resolveOperatorConsoleRunCommand(repoRoot: string, platform = process.platform): CommandSpec {
  const executable = platform === 'win32' ? 'tsx.cmd' : 'tsx';
  const relativeCommand = path.join('node_modules', '.bin', executable);
  return {
    command: path.join(repoRoot, relativeCommand),
    args: ['src/platform/operatorConsole/main.ts'],
    display: `${relativeCommand} src/platform/operatorConsole/main.ts`
  };
}

export function parseDatabaseTcpTarget(databaseUrl: string | undefined): { host: string; port: number } | null {
  if (!databaseUrl) {
    return null;
  }
  try {
    const parsed = new URL(databaseUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const defaultPort = parsed.protocol.startsWith('postgres') ? 5432 : null;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
    if (port === null || !host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    return { host, port };
  } catch {
    return null;
  }
}

export function isLocalDatabaseUrl(databaseUrl: string | undefined): boolean {
  const target = parseDatabaseTcpTarget(databaseUrl);
  return Boolean(target && ['localhost', '127.0.0.1', '::1'].includes(target.host));
}

export function isDatabasePortListening(input: {
  databaseUrl: string | undefined;
  timeoutMs?: number | undefined;
  createConnection?: typeof netCreateConnection | undefined;
}): Promise<boolean | null> {
  const target = parseDatabaseTcpTarget(input.databaseUrl);
  if (!target) {
    return Promise.resolve(null);
  }
  const createConnection = input.createConnection ?? netCreateConnection;
  const timeoutMs = input.timeoutMs ?? 500;
  return new Promise((resolve) => {
    const socket = createConnection(target);
    let settled = false;
    const finish = (result: boolean) => {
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

export function readPidFile(pidPath: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number | null, kill: typeof process.kill = process.kill): boolean {
  if (!Number.isInteger(pid) || !pid || pid <= 0) {
    return false;
  }
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function getPidFileState(pidPath: string, kill: typeof process.kill = process.kill): {
  exists: boolean;
  pid: number | null;
  alive: boolean;
} {
  const exists = existsSync(pidPath);
  const pid = exists ? readPidFile(pidPath) : null;
  return {
    exists,
    pid,
    alive: pid !== null && isPidAlive(pid, kill)
  };
}

export function writePidFile(pidPath: string, pid: number): void {
  mkdirSync(path.dirname(pidPath), { recursive: true });
  writeFileSync(pidPath, `${pid}\n`, 'utf8');
}

export function removePidFile(pidPath: string): void {
  rmSync(pidPath, { force: true });
}

export function cleanupPidFile(pidPath: string, pid: number): void {
  if (readPidFile(pidPath) === pid) {
    removePidFile(pidPath);
  }
}

export function sendSignalToPid(
  pid: number,
  signal: NodeJS.Signals,
  options: { platform?: NodeJS.Platform | undefined; kill?: typeof process.kill | undefined } = {}
): { target: number } {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid process id: ${pid}`);
  }
  const platform = options.platform ?? process.platform;
  const kill = options.kill ?? process.kill;
  const targets = platform === 'win32' ? [pid] : [-pid, pid];
  let lastError: unknown;
  for (const target of targets) {
    try {
      kill(target, signal);
      return { target };
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error;
      }
    }
  }
  throw lastError ?? new Error(`Process ${pid} is not running.`);
}

export function isAppHealthResponding(input: {
  host?: string | undefined;
  port: number;
  timeoutMs?: number | undefined;
  request?: typeof httpRequest | undefined;
}): Promise<boolean> {
  const request = input.request ?? httpRequest;
  return new Promise((resolve) => {
    const req = request(
      {
        host: input.host ?? '127.0.0.1',
        port: input.port,
        path: '/health',
        method: 'GET',
        timeout: input.timeoutMs ?? 500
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
