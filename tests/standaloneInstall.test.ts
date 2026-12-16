import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const release = 'v3.2.1';
const image = 'ghcr.io/batestinha/waap@sha256:' + 'a'.repeat(64);
const checksum = (data: string) => createHash('sha256').update(data).digest('hex');
let folder: string, dir: string;
const command = (name: string, body: string) =>
  writeFileSync(join(folder, 'bin', name), '#!/usr/bin/env bash\nset -eu\n' + body, { mode: 0o700 });
function run(overrides: Record<string, string> = {}) {
  return spawnSync('bash', [join(folder, 'install.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: join(folder, 'bin') + ':' + process.env.PATH,
      WABP_INSTALL_DIR: dir, WABP_TEST: folder, ...overrides },
    timeout: 5000
  });
}

describe('standalone release bootstrap', () => {
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'wabp-installer-'));
    dir = join(folder, 'installation');
    mkdirSync(join(folder, 'bin'));
    const compose = 'services: {}\n', manifest = JSON.stringify({ version: release.slice(1), image: { reference: image } });
    writeFileSync(join(folder, 'docker-compose.yml'), compose);
    writeFileSync(join(folder, 'release-manifest.json'), manifest);
    const launcher = readFileSync('scripts/install.sh', 'utf8')
      .replace('@WABP_TAG@', release).replace('@WABP_IMAGE@', image)
      .replace('@WABP_MANIFEST_SHA@', checksum(manifest)).replace('@WABP_COMPOSE_SHA@', checksum(compose));
    writeFileSync(join(folder, 'install.sh'), launcher);
    command('gh', `if [[ $1 == auth ]]; then exit 0; fi
[[ $1 == release && $2 == download && $3 == '${release}' && $6 == -D ]]
cp "$WABP_TEST"/{release-manifest.json,docker-compose.yml} "$7"`);
    command('docker', `printf '%s\\n' "$*" >> "$WABP_TEST/calls"
case "$1" in
  --version) echo 'Docker version 29';;
  info) echo linux/amd64;;
  context) echo unix:///var/run/docker.sock;;
  ps) echo -n "\${FOREIGN_CONTAINER:-}";;
  inspect) echo /foreign/installation;;
  volume|network|image) exit 0;;
  compose)
    case " $* " in
      *" exec -T "*) echo 'http://localhost:3100/login ready';;
    esac;;
  *) exit 9;;
esac`);
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('pins both services, uses the release directory and preserves data on rerun', () => {
    const first = run();
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('http://localhost:3100/login');
    expect(readFileSync(join(dir, '.waap-image.env'), 'utf8')).toBe(
      'WABP_APPLICATION_IMAGE=' + image + '\nWABP_OPERATOR_CONSOLE_IMAGE=' + image + '\nWAAP_SHARED_VOLUME_PREFIX=waap\nWAAP_INTEGRATION_NETWORK=waap-integration\n');
    writeFileSync(join(dir, '.env'), 'WABP_TEST_SETTING=existing\n');
    expect(run().status).toBe(0);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('WABP_TEST_SETTING=existing\n');
    const calls = readFileSync(join(folder, 'calls'), 'utf8');
    expect(calls).toContain('pull postgres redis searxng');
    expect(calls).toContain('up -d --wait --wait-timeout 240 --no-build --pull never postgres redis searxng operator-console lifecycle-broker');
    expect(calls).toContain('--env-file .env --env-file .waap-image.env');
  });
  it('resumes the old project without allocating a second installation', () => {
    mkdirSync(dir);
    writeFileSync(join(dir, '.wabp-release'), release + '\n');
    expect(run({ WAAP_INSTALL_DIR: dir }).status).toBe(0);
    expect(readFileSync(join(folder, 'calls'), 'utf8')).toContain('-p whatsapp-bot-platform');
    expect(existsSync(join(dir, '.waap-release'))).toBe(false);
  });
  it('rejects a changed release before invoking Docker', () => {
    writeFileSync(join(folder, 'docker-compose.yml'), 'tampered');
    expect(run().stderr).toContain('checksum verification failed');
    expect(existsSync(join(folder, 'calls'))).toBe(false);
  });
  it('leaves a foreign project and locally edited Compose file intact', () => {
    expect(run({ FOREIGN_CONTAINER: 'independent' }).stderr).toContain('independently managed waap');
    expect(existsSync(join(dir, '.waap-release'))).toBe(false);
    expect(run().status).toBe(0);
    writeFileSync(join(dir, 'docker-compose.yml'), '# local edit\n');
    expect(run().stderr).toContain('was modified');
    expect(readFileSync(join(dir, 'docker-compose.yml'), 'utf8')).toBe('# local edit\n');
  });
});
