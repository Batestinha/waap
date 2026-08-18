import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];
const scriptPath = path.resolve('scripts/check-topomare-port-plan.mjs');

describe('Topomare host-port plan', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a complete collision-free cross-repository plan', () => {
    const fixture = portPlanFixture();
    const result = runCheck(fixture);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('collision-free (12 assignments)');
  });

  it('rejects a port collision across repositories', () => {
    const fixture = portPlanFixture({ hubPort: 3220 });
    const result = runCheck(fixture);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Topomare host-port collision detected');
    expect(result.stderr).toContain('3220: WABP.ACCOUNT_RUNTIME_HOST_PORT, Central runtime.TOPOMARE_HUB_LOOPBACK_PORT');
  });

  it('rejects a missing required assignment', () => {
    const fixture = portPlanFixture({ omitIngestWebPort: true });
    const result = runCheck(fixture);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('expected exactly one WEB_PORT= assignment, found 0');
  });
});

function portPlanFixture(options: { hubPort?: number; omitIngestWebPort?: boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'wabp-port-plan-'));
  tempDirs.push(root);
  const topomareRoot = path.join(root, 'topomare-platform');
  const ingestRoot = path.join(root, 'climbing-guide-ingest');
  mkdirSync(path.join(topomareRoot, 'ops/platform-runtime'), { recursive: true });
  mkdirSync(path.join(topomareRoot, 'ops/mergin-production'), { recursive: true });
  mkdirSync(ingestRoot, { recursive: true });

  writeFileSync(path.join(topomareRoot, 'ops/platform-runtime/.env.example'), [
    'TOPOMARE_API_LOOPBACK_PORT=3200',
    `TOPOMARE_HUB_LOOPBACK_PORT=${options.hubPort ?? 3210}`,
    'TOPOMARE_CATALOG_LOOPBACK_PORT=3211',
    'TOPOMARE_ROCKDEV_LOOPBACK_PORT=3212',
    'TOPOMARE_MEDIA_GATEWAY_LOOPBACK_PORT=3213',
    'TOPOMARE_KEYCLOAK_LOOPBACK_PORT=58080',
    'TOPOMARE_KEYCLOAK_MANAGEMENT_LOOPBACK_PORT=59000',
    ''
  ].join('\n'));
  writeFileSync(
    path.join(topomareRoot, 'ops/mergin-production/.env.example'),
    'MERGIN_HTTP_LOOPBACK_PORT=58300\n'
  );
  writeFileSync(path.join(ingestRoot, '.env.example'), [
    'API_PORT=4100',
    ...(options.omitIngestWebPort ? [] : ['WEB_PORT=5174']),
    ''
  ].join('\n'));

  return { topomareRoot, ingestRoot };
}

function runCheck(fixture: { topomareRoot: string; ingestRoot: string }) {
  return spawnSync(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TOPOMARE_PLATFORM_ROOT: fixture.topomareRoot,
      CLIMBING_INGEST_ROOT: fixture.ingestRoot
    },
    encoding: 'utf8'
  });
}
