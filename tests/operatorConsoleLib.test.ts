import { EventEmitter } from 'node:events';
import { writeEnvFile as writeRuntimeEnvFile } from '../src/platform/operatorConsole/envFile';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
        'WHATSAPP_ACCOUNT_ID=bot-a',
        'APP_PORT=3210',
        'APP_BASE_URL=http://localhost:3210'
      ].join('\n')
    );

    const envPath = lib.resolveEnvPath(dir, { BOT_ENV_FILE: '.env.bot-a' });
    const envMap = lib.readEnvMap(envPath, path.join(dir, '.env.docker.example'));
    const metadata = lib.resolveRuntimeMetadata({
      repoRoot: dir,
      env: { BOT_ENV_FILE: '.env.bot-a' },
      envMap
    });

    expect(envMap.WHATSAPP_ACCOUNT_ID).toBe('bot-a');
    expect(metadata).toMatchObject({
      envPath,
      whatsAppAccountId: 'bot-a',
      appPort: 3210,
      appBaseUrl: 'http://localhost:3210',
      logPath: '/app/logs/bot-a-account.log',
      pidPath: '/app/tmp/bot-a.pid'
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

  it('resolves Docker Compose commands for launcher actions', () => {
    expect(lib.dockerComposeCommand(['up', '-d', 'bot'], 'linux')).toEqual({
      command: 'docker',
      args: ['compose', 'up', '-d', 'bot'],
      display: 'docker compose up -d bot'
    });
    expect(lib.dockerComposeCommand([...lib.composeEnvFileArgs('.env.bot-a', 'bot-a'), 'up', '-d', 'bot'], 'linux')).toEqual({
      command: 'docker',
      args: ['compose', '--env-file', '.env.bot-a', '-p', 'wa-bot-bot-a', 'up', '-d', 'bot'],
      display: 'docker compose --env-file .env.bot-a -p wa-bot-bot-a up -d bot'
    });
    expect(lib.dockerComposeCommand([...lib.composeEnvFileArgs('.env.bot-a', 'bot-a', 'external'), 'up', '-d', 'bot'], 'linux')).toEqual({
      command: 'docker',
      args: ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.external-infra.yml', '--env-file', '.env.bot-a', '-p', 'wa-bot-bot-a', 'up', '-d', 'bot'],
      display: 'docker compose -f docker-compose.yml -f docker-compose.external-infra.yml --env-file .env.bot-a -p wa-bot-bot-a up -d bot'
    });
    expect(() => lib.normalizeComposeInfraMode('invalid')).toThrow('COMPOSE_INFRA_MODE');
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
      'WHATSAPP_ACCOUNT_ID=docker-local',
      'APP_PORT=3000',
      'APP_BASE_URL=http://localhost:3000'
    ].join('\n');

    lib.writeEnvFile(
      envPath,
      sourceText,
      { WA_LINK_METHOD: 'qr' },
      [
        'WHATSAPP_ACCOUNT_ID',
        'APP_PORT',
        'APP_BASE_URL',
        'WA_AUTH_STRATEGY',
        'WA_LOCAL_AUTH_PATH',
        'WA_LINK_METHOD'
      ]
    );

    expect(statSync(envPath).mode & 0o777).toBe(0o600);

    expect(readFileSync(envPath, 'utf8')).toBe([
      'WHATSAPP_ACCOUNT_ID=docker-local',
      'APP_PORT=3000',
      'APP_BASE_URL=http://localhost:3000',
      'WA_LINK_METHOD=qr',
      ''
    ].join('\n'));
  });

  it.each(['wrapper', 'runtime'])('repairs an existing descriptor mode before updating its settings (%s)', (implementation) => {
    const write = implementation === 'wrapper' ? lib.writeEnvFile : writeRuntimeEnvFile;
    const envPath = path.join(makeTempDir(), '.env.bot-test');
    writeFileSync(envPath, 'APP_PORT=3200\n');
    chmodSync(envPath, 0o644);
    write(envPath, 'APP_PORT=3200\n', { APP_PORT: '3220' }, ['APP_PORT']);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(envPath, 'utf8')).toBe('APP_PORT=3220\n');
  });

  it.each(['wrapper', 'runtime'])('refuses a descriptor symlink without changing its target (%s)', (implementation) => {
    const write = implementation === 'wrapper' ? lib.writeEnvFile : writeRuntimeEnvFile;
    const dir = makeTempDir();
    const target = path.join(dir, 'other.env');
    const descriptor = path.join(dir, '.env.bot-test');
    writeFileSync(target, 'APP_PORT=3200\n');
    symlinkSync(target, descriptor);
    expect(() => write(descriptor, '', { APP_PORT: '3220' }, ['APP_PORT'])).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('APP_PORT=3200\n');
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
