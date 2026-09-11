import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const USER = 'wabp_native_backup';
const PASSWORD = 'native@redis:fixture'; // Public synthetic fixture value, never a production credential.
const REDIS_URI = `redis://${USER}:${encodeURIComponent(PASSWORD)}@redis:6379/0`;
const PG_URI = 'postgresql://wa_bot:wrong@postgres:5432/wa_bot?schema=public&password=wa_bot&sslmode=disable&connect_timeout=3&application_name=wabp+native&options=-c%20search_path%3Dpg_catalog';
const SQL = "SELECT current_user,current_database(),current_setting('application_name'),current_setting('search_path'),(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),current_setting('server_version_num')";
const HELPER = '/app/scripts/lib/backup-native-credentials.mjs';

function requireFixture(ok, label) {
  if (!ok) throw new Error(`Native credential fixture failed: ${label}`);
}

// This is part of the existing disposable rehearsal, not a production probe.
// The injected primitives are used only by local control-flow regression tests.
export async function withNativeBackupCredentialFixture(consume, injected = {}) {
  const env = injected.env ?? process.env;
  requireFixture((injected.platform ?? process.platform) === 'linux' && env.WABP_REHEARSAL_MODE === 'fixture' &&
    /^wabp-restore-rehearsal-[0-9]{14}-[0-9a-f]{4}$/u.test(env.COMPOSE_PROJECT_NAME ?? '') &&
    env.DATABASE_URL === 'postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=public' &&
    env.WA_WHATSMEOW_STORE_DSN === 'postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=whatsmeow' &&
    env.REDIS_URL === 'redis://redis:6379/0', 'disposable scope');
  const credentials = injected.credentials ?? await import(HELPER);
  const stat = injected.stat ?? lstatSync;
  const exists = injected.exists ?? existsSync;
  const read = injected.read ?? readFileSync;
  const spawn = injected.spawn ?? spawnSync;
  const helperHash = () => {
    const bytes = read(HELPER);
    requireFixture(bytes.length > 0 && bytes.length <= 32768, 'installed helper bound');
    return createHash('sha256').update(bytes).digest('hex');
  };
  const helperSha256 = helperHash();
  const nativeEnv = { ...env, LC_ALL: 'C', LANG: 'C' };
  for (const name of Object.keys(nativeEnv)) {
    if (name.startsWith('PG') || name.startsWith('REDISCLI_') ||
        ['DATABASE_URL', 'WA_WHATSMEOW_STORE_DSN', 'REDIS_URL'].includes(name)) delete nativeEnv[name];
  }
  function run(command, args, options = {}) {
    const result = spawn(command, args, { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
      maxBuffer: 65536, stdio: ['pipe', 'pipe', 'pipe'], env: nativeEnv, ...options });
    requireFixture(!result.error && result.signal == null && Number.isInteger(result.status), 'bounded native child');
    return result;
  }
  function text(command, args, options) {
    const result = run(command, args, options);
    requireFixture(result.status === 0, 'native command exit');
    return result.stdout.trim();
  }
  const clients = {
    psql: text('psql', ['--version']), pgDump: text('pg_dump', ['--version']),
    redisCli: text('redis-cli', ['--version'])
  };
  requireFixture(/^psql \(PostgreSQL\) 16\./u.test(clients.psql) &&
    /^pg_dump \(PostgreSQL\) 16\./u.test(clients.pgDump) && /^redis-cli 7\./u.test(clients.redisCli), 'native client majors');

  let serviceFilesRemoved = 0;
  function pg(uri, command) {
    let service;
    try {
      return credentials.withPostgresCredentials(uri, (connection, childEnv) => {
        service = childEnv.PGSERVICEFILE;
        const file = stat(service), directory = stat(dirname(service));
        requireFixture(file.isFile() && !file.isSymbolicLink() && file.nlink === 1 &&
          (file.mode & 0o777) === 0o600 && directory.isDirectory() && !directory.isSymbolicLink() &&
          (directory.mode & 0o777) === 0o700, 'private service file');
        requireFixture(connection === 'service=wabp_backup', 'password-free connection argument');
        return run('psql', ['--no-psqlrc', '--no-password', '--tuples-only', '--no-align',
          '--set=ON_ERROR_STOP=1', '--dbname', connection, '--command', command],
        { env: { ...nativeEnv, PGSERVICEFILE: service } });
      });
    } finally {
      if (service) {
        requireFixture(!exists(service) && !exists(dirname(service)), 'service file cleanup');
        serviceFilesRemoved++;
      }
    }
  }
  const postgres = pg(PG_URI, SQL);
  requireFixture(postgres.status === 0 && /^wa_bot\|wa_bot\|wabp\+native\|pg_catalog\|f\|16[0-9]{4}\s*$/u.test(postgres.stdout),
    'libpq service values and plaintext fixture connection');
  const wrongPostgres = pg(PG_URI.replace('password=wa_bot', 'password=wrong-synthetic-password'), 'SELECT 1');
  requireFixture(wrongPostgres.status !== 0 && wrongPostgres.stdout.trim() === '' &&
    /password authentication failed for user "wa_bot"/u.test(wrongPostgres.stderr), 'incorrect PostgreSQL password refusal');
  const tlsRequired = pg(PG_URI.replace('sslmode=disable', 'sslmode=require'), 'SELECT 1');
  requireFixture(tlsRequired.status !== 0 && tlsRequired.stdout.trim() === '' &&
    /server does not support SSL, but SSL was required/u.test(tlsRequired.stderr), 'required TLS refusal');

  const redis = (args, options) => text('redis-cli', ['--raw', '-h', 'redis', ...args], options);
  requireFixture(redis(['ACL', 'GETUSER', USER]) === '', 'ACL user initially absent');
  let userTouched = false;
  let result;
  try {
    // Set the synthetic password as the final stdin argument, not in argv.
    userTouched = true;
    requireFixture(redis(['-x', 'ACL', 'SETUSER', USER, 'reset', 'on', '~*', '+@all'],
      { input: `>${PASSWORD}` }) === 'OK', 'create exact synthetic ACL user');
    const auth = credentials.redisAuthentication(REDIS_URI, nativeEnv);
    requireFixture(!auth.args.some((arg) => arg.includes(PASSWORD)) && auth.env.REDISCLI_AUTH === PASSWORD,
      'Redis child-only password');
    requireFixture(text('redis-cli', ['--raw', ...auth.args, 'ACL', 'WHOAMI'], { env: auth.env }) === USER,
      'actual authenticated Redis identity');
    const wrong = run('redis-cli', ['--raw', ...auth.args, 'ACL', 'WHOAMI'],
      { env: { ...auth.env, REDISCLI_AUTH: 'wrong-synthetic-password' } });
    requireFixture(wrong.stdout.trim() !== USER && /WRONGPASS/u.test(`${wrong.stderr}\n${wrong.stdout}`),
      'actual incorrect Redis password refusal');
    // Exercise both official pg_dump exports and redis-cli --rdb with these
    // native-checked routes; all five existing capture authorities stay enabled.
    const options = '&sslmode=disable&connect_timeout=3&application_name=wabp_native_backup';
    result = consume({ ...env, REDIS_URL: REDIS_URI,
      DATABASE_URL: `${env.DATABASE_URL}${options}`, WA_WHATSMEOW_STORE_DSN: `${env.WA_WHATSMEOW_STORE_DSN}${options}` });
    requireFixture(!result?.error && result?.status === 0, 'official backup exit');
  } finally {
    if (userTouched) {
      requireFixture(redis(['ACL', 'DELUSER', USER]) === '1', 'delete exact synthetic ACL user');
      requireFixture(redis(['ACL', 'GETUSER', USER]) === '', 'synthetic ACL user absent after cleanup');
    }
  }
  requireFixture(helperHash() === helperSha256 && serviceFilesRemoved === 3, 'installed helper and cleanup preservation');
  return { result, proof: {
    schemaVersion: 'topomare.wabp.native-backup-credentials.v1', result: 'PASS', clients, helperSha256,
    postgresServiceOptionsVerified: true, postgresPrivateFileModesVerified: true,
    postgresServiceFilesRemoved: serviceFilesRemoved, postgresPlaintextFixtureVerified: true,
    postgresWrongPasswordRefused: true, postgresRequiredTlsRefused: true, tlsPositiveHandshakeVerified: false,
    redisAclAuthenticationVerified: true, redisWrongPasswordRefused: true, redisFixtureUserRemoved: true,
    officialBackupUsedNativeCredentialRoutes: true, productionCredentialsUsed: false
  } };
}
