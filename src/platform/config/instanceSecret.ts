import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Standalone installations keep their credential-encryption key in a file on a
 * shared volume instead of in configuration: the console creates it once, and
 * every WABP process reads it. An explicit SECRET_ENCRYPTION_KEY always wins,
 * so deployments that configure the key keep it.
 */
const APP_UID = 62003;

export function withSecretEncryptionKeyFromFile(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.SECRET_ENCRYPTION_KEY?.trim()) return env;
  const file = env.SECRET_ENCRYPTION_KEY_FILE?.trim();
  if (!file || !existsSync(file)) return env;
  const key = readFileSync(file, 'utf8').trim();
  return key ? { ...env, SECRET_ENCRYPTION_KEY: key } : env;
}

/** Creates the key file (64 hex characters, mode 0600) when no key is configured and none exists yet. */
export function ensureInstanceSecretKey(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.log): boolean {
  if (env.SECRET_ENCRYPTION_KEY?.trim()) return false;
  const file = env.SECRET_ENCRYPTION_KEY_FILE?.trim();
  if (!file || existsSync(file)) return false;
  if (!path.isAbsolute(file)) throw new Error('SECRET_ENCRYPTION_KEY_FILE must be an absolute path.');
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
  writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  // The console may run as root; the account bots and the worker run as the image user.
  if (process.getuid?.() === 0) chownSync(file, APP_UID, APP_UID);
  log(`[wabp] Created this installation's credential-encryption key at ${file}. Back it up with the database: stored credentials cannot be read without it.`);
  return true;
}
