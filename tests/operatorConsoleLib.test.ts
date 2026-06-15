import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let lib: any;
const tempDirs: string[] = [];

beforeAll(async () => {
  lib = await import(pathToFileURL(path.resolve('scripts/operator-console-lib.mjs')).href);
});

describe('operator console wrapper helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the selected env file and derives instance paths', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env.bot-a'),
      [
        'BOT_INSTANCE_ID=bot-a',
        'APP_PORT=3210',
        'APP_BASE_URL=http://localhost:3210'
      ].join('\n')
    );

    const envPath = lib.resolveEnvPath(dir, { BOT_ENV_FILE: '.env.bot-a' });
    const envMap = lib.readEnvMap(envPath, path.join(dir, '.env.example'));
    const metadata = lib.resolveInstanceMetadata({
      repoRoot: dir,
      env: { BOT_ENV_FILE: '.env.bot-a' },
      envMap
    });

    expect(envMap.BOT_INSTANCE_ID).toBe('bot-a');
    expect(metadata).toMatchObject({
      envPath,
      botInstanceId: 'bot-a',
      appPort: 3210,
      appBaseUrl: 'http://localhost:3210',
      logPath: path.join(dir, 'logs', 'bot-a-bot-instance.log'),
      pidPath: path.join(dir, 'tmp', 'bot-a.pid')
    });
  });

  it('loads the env file selected by BOT_ENV_FILE into the provided environment', () => {
    const dir = makeTempDir();
    const env = { BOT_ENV_FILE: '.env.bot-a' };
    writeFileSync(
      path.join(dir, '.env.bot-a'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'BACKUP_DIR=./bot-a-backups'
      ].join('\n')
    );

    const loaded = lib.loadSelectedEnv(dir, env);

    expect(loaded).toMatchObject({
      envFile: '.env.bot-a',
      envPath: path.join(dir, '.env.bot-a')
    });
    expect(env).toMatchObject({
      BOT_ENV_FILE: '.env.bot-a',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/bot_a',
      BACKUP_DIR: './bot-a-backups'
    });
  });

  it('detects live and stale pid files', () => {
    const dir = makeTempDir();
    const pidPath = path.join(dir, 'tmp', 'bot-a.pid');
    lib.writePidFile(pidPath, 12345);

    expect(lib.getPidFileState(pidPath, vi.fn())).toEqual({ exists: true, pid: 12345, alive: true });
    expect(lib.getPidFileState(pidPath, vi.fn(() => {
      throw Object.assign(new Error('missing'), { code: 'ESRCH' });
    }))).toEqual({ exists: true, pid: 12345, alive: false });
  });

  it('resolves the direct bot command used by the settings wrapper', () => {
    expect(lib.resolveBotRunCommand('/repo', 'linux')).toEqual({
      command: path.join('/repo', 'node_modules', '.bin', 'tsx'),
      args: ['src/runtime/botInstance/main.ts'],
      display: path.join('node_modules', '.bin', 'tsx') + ' src/runtime/botInstance/main.ts'
    });
  });

  it('parses local database URLs for preflight checks', () => {
    expect(lib.parseDatabaseTcpTarget('postgresql://wa_bot:wa_bot@localhost:5432/wa_bot?schema=public')).toEqual({
      host: 'localhost',
      port: 5432
    });
    expect(lib.isLocalDatabaseUrl('postgresql://wa_bot:wa_bot@127.0.0.1/wa_bot')).toBe(true);
  });

  it('does not preflight remote database URLs as local services', () => {
    expect(lib.isLocalDatabaseUrl('postgresql://wa_bot:wa_bot@db.example.com:5432/wa_bot?schema=public')).toBe(false);
  });

  it('detects whether the database port is listening', async () => {
    const socket = new EventEmitter() as EventEmitter & {
      destroy: () => void;
      setTimeout: (timeoutMs: number) => void;
    };
    socket.destroy = vi.fn();
    socket.setTimeout = vi.fn();
    const createConnection = vi.fn(() => socket);

    const result = lib.isDatabasePortListening({
      databaseUrl: 'postgresql://wa_bot:wa_bot@localhost:5432/wa_bot?schema=public',
      createConnection
    });
    socket.emit('connect');

    await expect(result).resolves.toBe(true);
    expect(createConnection).toHaveBeenCalledWith({ host: 'localhost', port: 5432 });
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('signals only the selected pid or its process group', () => {
    const kill = vi.fn((_target, _signal) => undefined);

    expect(lib.sendSignalToPid(12345, 'SIGINT', { platform: 'linux', kill })).toEqual({ target: -12345 });
    expect(kill).toHaveBeenCalledWith(-12345, 'SIGINT');
  });

  it('falls back to the selected pid when its process group is unavailable', () => {
    const kill = vi.fn((target) => {
      if (target === -12345) {
        throw Object.assign(new Error('missing group'), { code: 'ESRCH' });
      }
    });

    expect(lib.sendSignalToPid(12345, 'SIGTERM', { platform: 'linux', kill })).toEqual({ target: 12345 });
    expect(kill).toHaveBeenNthCalledWith(1, -12345, 'SIGTERM');
    expect(kill).toHaveBeenNthCalledWith(2, 12345, 'SIGTERM');
  });

  it('does not send process-group signals on Windows', () => {
    const kill = vi.fn((_target, _signal) => undefined);

    expect(lib.sendSignalToPid(12345, 'SIGINT', { platform: 'win32', kill })).toEqual({ target: 12345 });
    expect(kill).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith(12345, 'SIGINT');
  });

  it('does not append blank values for editable keys that are not being updated', () => {
    const dir = makeTempDir();
    const envPath = path.join(dir, '.env');
    const sourceText = [
      'BOT_INSTANCE_ID=local-dev',
      'APP_PORT=3000',
      'APP_BASE_URL=http://localhost:3000'
    ].join('\n');

    lib.writeEnvFile(
      envPath,
      sourceText,
      { ENABLE_WHATSAPP_RUNTIME: 'true' },
      [
        'BOT_INSTANCE_ID',
        'APP_PORT',
        'APP_BASE_URL',
        'WA_AUTH_STRATEGY',
        'WA_LOCAL_AUTH_PATH',
        'ENABLE_WHATSAPP_RUNTIME'
      ]
    );

    expect(readFileSync(envPath, 'utf8')).toBe([
      'BOT_INSTANCE_ID=local-dev',
      'APP_PORT=3000',
      'APP_BASE_URL=http://localhost:3000',
      'ENABLE_WHATSAPP_RUNTIME=true',
      ''
    ].join('\n'));
  });

  it('detects an app already responding on /health', async () => {
    const request = vi.fn((_options, callback) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = vi.fn();
      req.end = () => {
        const response = new EventEmitter() as EventEmitter & { statusCode: number; resume: () => void };
        response.statusCode = 200;
        response.resume = vi.fn();
        callback(response);
      };
      return req;
    });

    await expect(lib.isAppHealthResponding({ port: 3210, request })).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ host: '127.0.0.1', port: 3210, path: '/health' }),
      expect.any(Function)
    );
  });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-operator-console-lib-'));
  tempDirs.push(dir);
  return dir;
}
