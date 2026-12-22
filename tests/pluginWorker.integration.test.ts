import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { cleanupDir, createPluginPackage, makeTempDir } from './pluginLifecycleTestUtils';

// This fixture mutates the global installation inventory. Give it its own empty disposable schema.
it.runIf(process.env.PLUGIN_WORKER_TEST === '1')('changes real plugin packages without restarting the account', async () => {
  const root = makeTempDir('waap-worker-');
  try {
    for (const version of ['1.0.0', '1.1.0']) {
      createPluginPackage(join(root, version), { pluginId: 'vendor.sample', version });
    }
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'tests/fixtures/pluginWorker.ts'], {
      env: { ...process.env, TEST_PACKAGE_ROOT: root }, timeout: 80_000
    });
    expect(stdout).toContain('Verified worker replacement');
  } finally { cleanupDir(root); }
}, 95_000);
