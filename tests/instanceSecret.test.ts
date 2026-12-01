import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureInstanceBotAdminToken, ensureInstanceSecretKey, withSecretEncryptionKeyFromFile } from '../src/platform/config/instanceSecret';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('instance credential-encryption key', () => {
  it('creates one 0600 key file when no key is configured, and every process then reads it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wabp-key-'));
    dirs.push(dir);
    const file = path.join(dir, 'instance', 'secret-encryption.key');
    const env = { SECRET_ENCRYPTION_KEY: '', SECRET_ENCRYPTION_KEY_FILE: file };
    expect(ensureInstanceSecretKey(env, () => undefined)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const key = readFileSync(file, 'utf8').trim();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureInstanceSecretKey(env, () => undefined)).toBe(false);
    expect(readFileSync(file, 'utf8').trim()).toBe(key);
    expect(withSecretEncryptionKeyFromFile(env).SECRET_ENCRYPTION_KEY).toBe(key);
  });

  it('keeps a configured key and never writes a file for it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wabp-key-'));
    dirs.push(dir);
    const file = path.join(dir, 'secret-encryption.key');
    writeFileSync(file, 'from-file-0000000000\n');
    const env = { SECRET_ENCRYPTION_KEY: 'configured-key-000000', SECRET_ENCRYPTION_KEY_FILE: file };
    expect(ensureInstanceSecretKey(env, () => undefined)).toBe(false);
    expect(withSecretEncryptionKeyFromFile(env).SECRET_ENCRYPTION_KEY).toBe('configured-key-000000');
  });

  it('creates the internal bot token only inside the instance-data volume and only when none is configured', () => {
    expect(ensureInstanceBotAdminToken({ BOT_INTERNAL_ADMIN_TOKEN: 'configured', BOT_INTERNAL_ADMIN_TOKEN_FILE: '/app/data/instance/x' }, () => undefined)).toBe(false);
    expect(ensureInstanceBotAdminToken({ BOT_INTERNAL_ADMIN_TOKEN_FILE: '/run/piwigo-wabp/wabp-bot-admin-token.txt' }, () => undefined)).toBe(false);
    expect(ensureInstanceBotAdminToken({ BOT_INTERNAL_ADMIN_TOKEN_FILE: '' }, () => undefined)).toBe(false);
  });
});
