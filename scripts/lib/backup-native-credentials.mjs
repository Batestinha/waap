import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const SERVICE = 'wabp_backup';
const REFUSAL = 'Unsupported native backup connection; use a supported ordinary URI';

function refuse() { throw new Error(REFUSAL); }
function decode(value) {
  try { return decodeURIComponent(value); } catch { return refuse(); }
}

// libpq 16 service files use literal values, trim trailing ASCII whitespace,
// reject nested services and have a 1024-byte line buffer. Refuse lossy forms.
// https://www.postgresql.org/docs/16/libpq-pgservice.html
export function postgresServiceDefinition(connectionUrl, env = process.env) {
  let uri;
  try { uri = new URL(connectionUrl); } catch { return refuse(); }
  if (!['postgres:', 'postgresql:'].includes(uri.protocol) || uri.hash ||
      /[\r\n\0]/u.test(connectionUrl) || env.PGSERVICE || uri.hostname.includes(',')) refuse();
  const values = new Map();
  for (const [key, encoded] of [
    ['user', uri.username], ['password', uri.password],
    ['host', uri.hostname.replace(/^\[|\]$/gu, '')], ['port', uri.port],
    ['dbname', uri.pathname.slice(1)]
  ]) {
    if (encoded) values.set(key, decode(encoded));
  }
  // Decode percent escapes, not form-urlencoded '+'; libpq keeps literal '+'.
  // Query parameters override hierarchy values, and the last duplicate wins.
  const query = uri.search.slice(1).replace(/&$/u, '');
  for (const part of query ? query.split('&') : []) {
    const pieces = part.split('=');
    if (pieces.length !== 2) refuse();
    let key = decode(pieces[0]);
    let value = decode(pieces[1]);
    if (key === 'schema' && uri.searchParams.get('schema')) continue;
    if (!/^[a-z][a-z0-9_]*$/u.test(key) || key === 'service' || key.startsWith('ldap')) refuse();
    if (key === 'ssl' && value === 'true') { key = 'sslmode'; value = 'require'; }
    if (key === 'requiressl') { key = 'sslmode'; value = value.startsWith('1') ? 'require' : 'prefer'; }
    values.set(key, value);
  }
  const lines = [...values].map(([key, value]) => {
    if (/[\r\n\0]/u.test(value) || /[\t\v\f ]$/u.test(value) ||
        Buffer.byteLength(`${key}=${value}\n`, 'utf8') >= 1023) refuse();
    return `${key}=${value}\n`;
  });
  return `[${SERVICE}]\n${lines.join('')}`;
}

function nativeEnvironment(env) {
  const result = { ...env };
  // Native clients do not use app URLs; do not duplicate their credentials.
  for (const key of ['DATABASE_URL', 'WA_WHATSMEOW_STORE_DSN', 'REDIS_URL']) delete result[key];
  return result;
}

export function withPostgresCredentials(connectionUrl, consume) {
  const definition = Buffer.from(postgresServiceDefinition(connectionUrl), 'utf8');
  let directory;
  try {
    // Outside archive/staging roots, removed before filesystem capture begins.
    const temporaryRoot = realpathSync(tmpdir());
    const backupRoot = realpathSync(resolve(process.env.BACKUP_DIR || '/app/backups'));
    const withinBackup = relative(backupRoot, temporaryRoot);
    if (withinBackup === '' || (!isAbsolute(withinBackup) && withinBackup !== '..' && !withinBackup.startsWith(`..${sep}`))) {
      throw new Error('Native backup credential temporary directory must be outside the backup root');
    }
    directory = mkdtempSync(join(temporaryRoot, 'wabp-backup-pg-'));
    chmodSync(directory, 0o700);
    const file = join(directory, 'pg_service.conf');
    writeFileSync(file, definition, { flag: 'wx', mode: 0o600 });
    const metadata = lstatSync(file);
    if (!metadata.isFile() || metadata.nlink !== 1 ||
        (process.platform !== 'win32' && (metadata.mode & 0o777) !== 0o600)) {
      throw new Error('Native backup credential file is not private');
    }
    return consume(`service=${SERVICE}`, { ...nativeEnvironment(process.env), PGSERVICEFILE: file });
  } finally {
    definition.fill(0);
    if (directory) {
      try { rmSync(join(directory, 'pg_service.conf'), { force: true }); }
      finally { rmdirSync(directory); }
    }
  }
}

// Redis 7 URI userinfo is [username:]password (a bare userinfo is a password).
// Keep host/port/db/TLS bytes unchanged; URI queries are not supported upstream.
// https://redis.io/docs/latest/develop/tools/cli/
export function redisAuthentication(connectionUrl, env = process.env) {
  const match = /^(rediss?:\/\/)([^/?#]*)(\/[^?#]*)?$/iu.exec(connectionUrl);
  if (!match || /[\r\n\0]/u.test(connectionUrl)) refuse();
  const [prefix, authority, path] = [match[1], match[2], match[3] || ''];
  // Redis 7 looks for '@' across the whole string; do not mistake malformed
  // password-like path content for a harmless URI database component.
  if (path && !/^\/\d*$/u.test(path)) refuse();
  const at = authority.indexOf('@');
  const result = { args: [], env: nativeEnvironment(env) };
  let host = authority;
  if (at !== -1) {
    if (at !== authority.lastIndexOf('@')) refuse();
    const userinfo = authority.slice(0, at);
    host = authority.slice(at + 1);
    const colon = userinfo.indexOf(':');
    const password = decode(colon === -1 ? userinfo : userinfo.slice(colon + 1));
    const username = colon === -1 ? undefined : decode(userinfo.slice(0, colon));
    if (password.includes('\0') || username?.includes('\0')) refuse();
    result.env.REDISCLI_AUTH = password;
    if (username !== undefined) result.args.push('--user', username);
  }
  if (prefix.toLowerCase() === 'rediss://') result.args.push('--tls');
  result.args.push('-u', `${prefix}${host}${path}`);
  return result;
}
