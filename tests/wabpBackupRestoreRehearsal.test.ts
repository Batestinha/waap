import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..');
const read = (relativePath: string) => readFileSync(path.join(repoRoot, relativePath), 'utf8');

describe('WABP backup/restore rehearsal policy', () => {
  const run = read('ops/wabp-backup-restore-rehearsal/run.sh');
  const compose = read('ops/wabp-backup-restore-rehearsal/compose.yaml');
  const backup = read('scripts/backup.mjs');
  const productionCompose = read('docker-compose.yml');
  const restoreFiles = read('ops/wabp-backup-restore-rehearsal/scripts/restore-files.sh');
  const seed = read('ops/wabp-backup-restore-rehearsal/scripts/seed.mjs');
  const artifactVerifier = read('ops/wabp-backup-restore-rehearsal/scripts/verify-backup.mjs');
  const verifier = read('ops/wabp-backup-restore-rehearsal/scripts/verify.mjs');
  const report = read('ops/wabp-backup-restore-rehearsal/scripts/make-report.mjs');
  const evidenceHandoff = read('ops/wabp-backup-restore-rehearsal/scripts/host-evidence-file.mjs');
  const backupHandoff = read('ops/wabp-backup-restore-rehearsal/scripts/backup-and-handoff.mjs');
  const modeContract = read('scripts/lib/backup-entry-mode-contract.mjs');

  it('has no host ports, live env loading, or external networks', () => {
    expect(compose).not.toMatch(/^\s*ports:/m);
    expect(compose).not.toContain('external: true');
    expect(compose).toContain('internal: true');
    expect(run).toContain('docker compose --env-file /dev/null');
    expect(run).not.toContain('docker-compose.yml');
  });

  it('privately relabels only the disposable binds for enforcing SELinux hosts', () => {
    expect(compose.match(/scripts:\/rehearsal:ro,Z/g)).toHaveLength(2);
    expect(compose).toContain(':/rehearsal-output:Z');
    expect(compose).toContain(':/rehearsal-output:ro,Z');
    expect(compose).not.toContain('label=disable');
  });

  it('hands exact mode-0600 evidence to the validated non-root host owner', () => {
    expect(run).toContain('umask 077');
    expect(run).toContain('WABP_REHEARSAL_HOST_UID=$(id -u)');
    expect(run).toContain('WABP_REHEARSAL_HOST_GID=$(id -g)');
    expect(run).toContain("$(stat -c '%a' \"${ARTIFACT_DIR}\") != 700");
    expect(compose).toContain('WABP_REHEARSAL_HOST_UID: ${WABP_REHEARSAL_HOST_UID:?');
    expect(compose).toContain('WABP_REHEARSAL_HOST_GID: ${WABP_REHEARSAL_HOST_GID:?');
    expect(seed).toContain('writeHostOwnedEvidenceFile(expectationsPath');
    expect(verifier).toContain('writeHostOwnedEvidenceFile(outputPath');
    expect(compose.match(/cap_add:\r?\n(?:\s+- [A-Z_]+\r?\n)*\s+- CHOWN/gu)).toHaveLength(5);
    expect(backupHandoff).toContain('handoffExistingHostEvidenceFile(archivePath)');
    expect(backupHandoff).toContain('handoffExistingHostEvidenceFile(checksumPath)');
    expect(evidenceHandoff).toContain('constants.O_NOFOLLOW');
    expect(evidenceHandoff).toContain('constants.O_EXCL');
    expect(evidenceHandoff).toContain('metadata.nlink !== 1');
    expect(evidenceHandoff).toContain('(metadata.mode & 0o777) !== 0o600');
    expect(evidenceHandoff).not.toMatch(/0o6(?:4|6)4/u);
    expect(run).not.toMatch(/sudo|chown\s+-R/u);
  });

  it('rehearses against the exact production database and cache images', () => {
    const postgresImage = 'docker.io/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685';
    const redisImage = 'docker.io/library/redis@sha256:e7723ff73d963f5cc6d9c4643ea3d989527a402a319239054e9472a7fb9219a2';
    expect(compose).toContain(`image: ${postgresImage}`);
    expect(compose.split('\n').filter((line) => line.trim() === `image: ${redisImage}`)).toHaveLength(2);
    expect(run).toContain(`postgres ${postgresImage}`);
    expect(run).toContain(`redis ${redisImage}`);
    expect(productionCompose).toContain(`image: \${WABP_POSTGRES_IMAGE:-${postgresImage}}`);
    expect(productionCompose).toContain(`image: \${WABP_REDIS_IMAGE:-${redisImage}}`);
  });

  it('uses one validated project scope for destructive cleanup', () => {
    expect(run).toContain('^wabp-restore-rehearsal-[0-9]{14}-[0-9a-f]{4}$');
    expect(run).toContain('compose down --volumes --remove-orphans');
    expect(run).toContain('label=com.docker.compose.project=${PROJECT}');
    expect(run).toContain('com.topomare.rehearsal.project');
    expect(run).toContain('com.topomare.rehearsal.kind');
    expect(run).toContain('remove_remaining_project_volumes');
    expect(run).toContain('docker volume rm -- "${volume_names[@]}"');
    expect(run.indexOf('remove_remaining_project_volumes || cleanup_status=1'))
      .toBeGreaterThan(run.indexOf('compose down --volumes --remove-orphans'));
    expect(run.indexOf('assert_project_resources_absent || cleanup_status=1'))
      .toBeGreaterThan(run.indexOf('remove_remaining_project_volumes || cleanup_status=1'));
    expect(run.indexOf('assert_project_resources_absent', run.indexOf('trap on_exit EXIT')))
      .toBeLessThan(run.indexOf('echo "[1/9]'));
    expect(run).not.toMatch(/docker\s+(?:system|container|volume|network)\s+prune/);
    expect(run).not.toMatch(/docker\s+(?:rm|rmi)\s+.*\$\(/);
  });

  it('quiesces writers, destroys source state, and proves empty targets before restore', () => {
    const quiesce = run.indexOf("running_services} != $'postgres\\nredis'");
    const backupStep = run.indexOf('run --rm backup');
    const destroy = run.indexOf('echo "[5/9] Destroy');
    const empty = run.indexOf('non_system_tables=');
    const restore = run.indexOf('run --rm restore-postgres');
    expect(quiesce).toBeGreaterThan(0);
    expect(backupStep).toBeGreaterThan(quiesce);
    expect(destroy).toBeGreaterThan(backupStep);
    expect(empty).toBeGreaterThan(destroy);
    expect(restore).toBeGreaterThan(empty);
    expect(run).toContain('redis-cli --raw DBSIZE');
  });

  it('archives and restores every WABP-owned auth/data authority', () => {
    for (const authority of [
      '/app/data/wwebjs_auth',
      '/app/data/baileys_auth',
      '/app/data/operator-console-whatsapp-web',
      '/app/data/media-storage',
      '/app/data/plugin-installations',
      '/runtime-bindings'
    ]) {
      expect(backup).toContain(`'${authority}'`);
      expect(restoreFiles).toContain(authority);
    }
    expect(restoreFiles).toContain('/app/data/plugin-databases');
    expect(restoreFiles).toContain('chown --reference="${source_path}" -- "${target_path}"');
    expect(restoreFiles).toContain('chmod --reference="${source_path}" -- "${target_path}"');
    expect(restoreFiles).toContain("stat -c '%u:%g:%a'");
    expect(compose).toContain('runtime-config:/runtime-bindings');
    expect(backup).toContain("'/app/data/tailscale-state'");
    expect(backup).toContain("'/app/data/plugin-databases'");
    for (const excludedPath of ['/app/backups', '/app/logs', '/app/output', '/app/tmp']) {
      expect(backup).toContain(`'${excludedPath}'`);
      expect(compose).not.toContain(`${excludedPath},`);
    }
    expect(compose).not.toContain('tailscale-state');
    expect(backup).toContain('backupVersion: 3');
    expect(backup).toContain('captureBackupEntryMode');
    expect(artifactVerifier).toContain('applyVerifiedBackupEntryModes');
    expect(artifactVerifier).toContain("permissionContract: 'manifest-v3-exact-posix-mode'");
    expect(modeContract).toContain('constants.O_NOFOLLOW');
    expect(modeContract).toContain('beforeHandle.nlink !== 1');
    expect(modeContract).toContain('pathDepth(right.path) - pathDepth(left.path)');
  });

  it('captures the actual PostgreSQL extension contract and proves it after restore', () => {
    expect(backup).toContain('postgresInstalledExtensions');
    expect(backup).toContain('Unable to enumerate installed PostgreSQL extensions');
    expect(backup).not.toContain("parsed.schema === 'public'");
    expect(seed).toContain('CREATE EXTENSION pg_trgm WITH SCHEMA public');
    expect(seed).toContain('postgresExtensions');
    expect(artifactVerifier).toContain('assertPostgresExtensionContract');
    expect(verifier).toContain('verifyPostgresExtensions');
    expect(verifier).toContain('assertPostgresExtensionContract');
    expect(report).toContain('postgresExtensions: artifact.postgresExtensions');
  });

  it('checks the restored identity, callback, idempotency, and storage invariants', () => {
    expect(verifier).toContain('normalizeExactSqliteRow');
    expect(verifier).toContain('restored Gallery upload batch');
    expect(verifier).toContain('PrismaPiwigoGalleryCallbackReceiptStore');
    expect(verifier).toContain("{ status: 'PROCESSED' }");
    expect(verifier).toContain('PiwigoGalleryCallbackReplayConflictError');
    expect(verifier).toContain('whatsAppAccountProcessingReceipt');
    expect(verifier).toContain('whatsmeow.wabp_required_creator_add_receipts');
    expect(verifier).toContain('PRAGMA integrity_check');
    expect(verifier).toContain('idempotency key is immutable');
    expect(verifier).toContain('migrationsSha256');
  });

  it('requires actual native credential proof only in the synthetic fixture branch', () => {
    const native = read('ops/wabp-backup-restore-rehearsal/scripts/native-credential-fixture.mjs');
    expect(backupHandoff).toContain("process.env.WABP_REHEARSAL_MODE === 'fixture'");
    expect(backupHandoff).toContain('withNativeBackupCredentialFixture(runBackup)');
    expect(backupHandoff).toContain('native?.result ?? runBackup(process.env)');
    expect(native).toContain("'ACL', 'WHOAMI'");
    expect(native).toContain("'ACL', 'DELUSER', USER");
    expect(native).toContain("server does not support SSL, but SSL was required");
    expect(native).toContain('tlsPositiveHandshakeVerified: false');
    expect(native).toContain('productionCredentialsUsed: false');
    expect(report).toContain("artifact.mode === 'production-archive' ? null");
    expect(report).toContain('Native backup credential fixture proof is incomplete.');
    expect(report).toContain('...(nativeCredentials ? { nativeCredentials } : {})');
  });
});
