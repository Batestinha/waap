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
  const verifier = read('ops/wabp-backup-restore-rehearsal/scripts/verify.mjs');

  it('has no host ports, live env loading, or external networks', () => {
    expect(compose).not.toMatch(/^\s*ports:/m);
    expect(compose).not.toContain('external: true');
    expect(compose).toContain('internal: true');
    expect(run).toContain('docker compose --env-file /dev/null');
    expect(run).not.toContain('docker-compose.yml');
  });

  it('uses one validated project scope for destructive cleanup', () => {
    expect(run).toContain('^wabp-restore-rehearsal-[0-9]{14}-[0-9a-f]{4}$');
    expect(run).toContain('compose down --volumes --remove-orphans');
    expect(run).toContain('label=com.docker.compose.project=${PROJECT}');
    expect(run).toContain('com.topomare.rehearsal.project');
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
      '/app/data/tailscale-state'
    ]) {
      expect(backup).toContain(`'${authority}'`);
      expect(restoreFiles).toContain(authority);
    }
    expect(restoreFiles).toContain('/app/data/plugin-databases');
    expect(productionCompose).toContain('tailscale-state:/app/data/tailscale-state:ro');
  });

  it('checks the restored identity, callback, idempotency, and storage invariants', () => {
    expect(verifier).toContain('PrismaPiwigoGalleryCallbackReceiptStore');
    expect(verifier).toContain("{ status: 'PROCESSED' }");
    expect(verifier).toContain('PiwigoGalleryCallbackReplayConflictError');
    expect(verifier).toContain('whatsAppAccountProcessingReceipt');
    expect(verifier).toContain('whatsmeow.wabp_required_creator_add_receipts');
    expect(verifier).toContain('PRAGMA integrity_check');
    expect(verifier).toContain('idempotency key is immutable');
    expect(verifier).toContain('migrationsSha256');
  });
});
