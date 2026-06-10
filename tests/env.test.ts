import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadRuntimeEnv, resolveBotEnvPath } from '../src/env';
import { loadConfig, resetConfigForTests } from '../src/config';

const tempDirs: string[] = [];

describe('runtime env loading', () => {
  afterEach(() => {
    resetConfigForTests();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selects .env by default', () => {
    const dir = makeTempDir();

    expect(resolveBotEnvPath(undefined, dir)).toBe(path.join(dir, '.env'));
  });

  it('loads the env file selected by BOT_ENV_FILE before config validation', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env.bot-a'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'BOT_INSTANCE_ID=bot-a',
        'APP_PORT=3210',
        'APP_BASE_URL=http://localhost:3210',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'LOG_LEVEL=silent'
      ].join('\n')
    );

    const env = loadRuntimeEnv({ BOT_ENV_FILE: '.env.bot-a', NODE_ENV: 'test' }, dir).env;
    const config = loadConfig(env);

    expect(config.BOT_INSTANCE_ID).toBe('bot-a');
    expect(config.APP_PORT).toBe(3210);
    expect(config.APP_BASE_URL).toBe('http://localhost:3210');
  });

  it('loads sync-time translation toggle from the env file', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'BOT_INSTANCE_ID=bot-a',
        'APP_PORT=3210',
        'APP_BASE_URL=http://localhost:3210',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'LOG_LEVEL=silent',
        'LANGUAGE_PACK_TRANSLATE_ON_SYNC=true'
      ].join('\n')
    );

    const env = loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env;

    expect(env.LANGUAGE_PACK_TRANSLATE_ON_SYNC).toBe('true');
  });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-bot-env-'));
  tempDirs.push(dir);
  return dir;
}
