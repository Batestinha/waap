import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const read = (relativePath: string) => readFileSync(path.join(root, relativePath), 'utf8');

describe('portable WABP host contract', () => {
  it('keeps Docker control behind the UID-authenticated lifecycle broker', () => {
    const broker = read('src/platform/transport/whatsmeow/internal/lifecyclebroker/broker.go');
    const main = read('src/platform/transport/whatsmeow/cmd/wabp-lifecycle-broker/main.go');
    const migration = read('prisma/migrations/20260908000000_lifecycle_broker_boundary/migration.sql');
    const provisioner = read('ops/portability/provision-lifecycle-role.py');
    const production = read('docker-compose.production.yml');
    const dockerfile = read('Dockerfile');
    const unit = read('ops/portability/systemd/topomare-wabp-lifecycle.service');

    expect(main).toContain('ExpectedPeerUID:     62003');
    expect(main).toContain('maximumConcurrentConnections = 16');
    expect(broker).toContain('"--expected-runtime-binding-id", bindingID');
    expect(broker).toContain('acquireLifecycleLock(ctx)');
    expect(broker).toContain('requireCoordinatedManifest(e.ManifestPath, e.CoordinatedDigest)');
    expect(broker).toContain('manifest symlink does not select the coordinated release store');
    expect(broker).toContain('runtime binding resolved an unsafe descriptor name');
    expect(migration).toContain('binding."envFile" AS env_file');
    expect(migration).toContain('default_transaction_read_only = on');
    expect(migration).toContain('NOBYPASSRLS CONNECTION LIMIT 4');
    expect(migration).toContain('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    expect(provisioner).toContain("IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wabp_lifecycle_agent')");
    expect(provisioner).toContain('pg_auth_members AS link');
    expect(provisioner).toContain('SET password_encryption = \'scram-sha-256\'');
    expect(provisioner).toContain('wabp_lifecycle_agent|t|f|on|5s|pg_catalog, public|t|t|t|t|t');
    expect(provisioner).toContain('sslmode=disable');
    expect(production).not.toContain('/var/run/docker.sock');
    expect(production).not.toContain('/run/docker.sock');
    expect(dockerfile).toContain('-o /out/wabp-lifecycle-broker ./cmd/wabp-lifecycle-broker');
    expect(dockerfile).toContain('COPY --from=whatsmeow-daemon /out/wabp-lifecycle-broker /usr/local/bin/wabp-lifecycle-broker');
    expect(unit).toContain('ExecStart=/usr/local/libexec/topomare-wabp-lifecycle-broker');
  });

  it('ships the crew relay in the image and runs it unprivileged on loopback only', () => {
    const dockerfile = read('Dockerfile');
    const unit = read('ops/portability/systemd/topomare-wabp-crew-relay.service');

    expect(dockerfile).toContain('-o /out/wabp-crew-relay ./cmd/wabp-crew-relay');
    expect(dockerfile).toContain('COPY --from=whatsmeow-daemon /out/wabp-crew-relay /usr/local/bin/wabp-crew-relay');
    expect(unit).toContain('LoadCredential=crew-relay.json:/etc/topomare/wabp/crew-relay.json');
    expect(unit).toContain('ExecStart=/usr/local/libexec/topomare-wabp-crew-relay --config %d/crew-relay.json');
    expect(unit).toContain('DynamicUser=yes');
    expect(unit).toContain('CapabilityBoundingSet=\n');
    expect(unit).toContain('IPAddressDeny=any\nIPAddressAllow=localhost');
  });

  it('has one release-gated, quiescence-proving backup path', () => {
    const production = read('docker-compose.production.yml');
    const coordinator = read('ops/release/image_manifest.py');
    const unit = read('ops/portability/systemd/topomare-wabp-coordinated-backup@.service');
    const backup = read('scripts/backup.mjs');

    expect(production).toContain('  backup:');
    const backupService = production.slice(production.indexOf('  backup:'), production.indexOf('\nvolumes:'));
    expect(backupService).toContain('source: runtime-config, target: /runtime-bindings, read_only: true, volume: { nocopy: true }');
    expect(production).toContain('redis:\n    pull_policy: never\n    user: "62003:62003"');
    expect(coordinator).toContain('inspect_quiesced_wabp_authorities');
    expect(coordinator).toContain('writersRemainStopped');
    expect(coordinator).toContain('PRODUCTION_VALIDATED_DESCRIPTOR_ROOT');
    expect(coordinator).toContain('"--env", "BACKUP_RETENTION_COUNT=0"');
    for (const authority of ['POSTGRES', 'WHATSMEOW_POSTGRES', 'REDIS', 'PLUGIN_SQLITE', 'FILESYSTEM_PATHS']) {
      expect(production).toContain(`BACKUP_INCLUDE_${authority}: "true"`);
    }
    expect(production).not.toContain('BACKUP_RETENTION_COUNT');
    expect(unit).toContain('Conflicts=topomare-wabp-lifecycle.service topomare-wabp-lifecycle.socket');
    for (const excluded of ['/app/backups', '/app/logs', '/app/output', '/app/tmp', '/app/data/tailscale-state']) {
      expect(backup).toContain(`'${excluded}'`);
    }
    expect(backup).toContain('chmodSync(archivePath, 0o600)');
  });

  it('binds database and cache storage to their actual production identities', () => {
    const bindings = JSON.parse(read('ops/portability/volume-bindings.v1.json')) as {
      bindings: Array<{ volume: string; uid: number; gid: number }>;
    };
    const byVolume = new Map(bindings.bindings.map((entry) => [entry.volume, entry]));
    expect(byVolume.get('topomare-waap-postgres-v1')).toMatchObject({ uid: 70, gid: 70 });
    expect(byVolume.get('topomare-waap-redis-v1')).toMatchObject({ uid: 62003, gid: 62003 });
  });
});
