import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let lib: any;
const tempDirs: string[] = [];

beforeAll(async () => {
  lib = await import(pathToFileURL(path.resolve('scripts/bot-settings-lib.mjs')).href);
});

describe('bot settings wrapper helpers', () => {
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
      logPath: path.join(dir, 'logs', 'bot-a-settings.log'),
      pidPath: path.join(dir, 'tmp', 'bot-a.pid')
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
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-bot-settings-'));
  tempDirs.push(dir);
  return dir;
}
