import { spawn } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { driverRevision, driverSources, readViewerIdentity } from '../src/platform/webCompatibility/viewerIdentity';

const platform = path.resolve('src/platform');
const cleanup: Array<() => void> = [];
afterEach(() => {
  delete process.env.WABP_WEB_RUNTIME_SOCKET;
  for (const step of cleanup.splice(0).reverse()) step();
});
function temporary(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wabp-viewer-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('viewer identity', () => {
  it('covers exactly the registered viewer and probe code that ships in the console', () => {
    const registry = JSON.parse(readFileSync('ops/upstream-components.json', 'utf8')) as { components: Array<{ id: string; paths: string[] }> };
    const paths = registry.components.filter(item => ['web-viewer', 'private-probes'].includes(item.id)).flatMap(item => item.paths);
    const expected = ['operatorConsole', 'transport/privateProbes', 'webCompatibility'].flatMap(directory =>
      readdirSync(path.join(platform, directory)).map(file => directory + '/' + file))
      .filter(file => paths.some(glob => path.matchesGlob('src/platform/' + file, glob)));
    expect(driverSources(platform)).toEqual(expected.sort());
  });

  it('changes with driver code and ignores other console code', () => {
    const copy = temporary();
    for (const file of driverSources(platform)) {
      mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
      cpSync(path.join(platform, file), path.join(copy, file));
    }
    const first = driverRevision(copy);
    writeFileSync(path.join(copy, 'webCompatibility/monitor.ts'), 'changed');
    writeFileSync(path.join(copy, 'operatorConsole/whatsappWebCompact.js.map'), 'changed');
    expect(driverRevision(copy)).toBe(first);
    writeFileSync(path.join(copy, 'operatorConsole/whatsappWebCompact.ts'), 'changed');
    expect(driverRevision(copy)).not.toBe(first);
  });

  it('reads the real runtime, and knows nothing without one', async () => {
    expect(await readViewerIdentity()).toBeNull();
    const dir = temporary();
    const chromium = path.join(dir, 'chromium');
    writeFileSync(chromium, '#!/bin/sh\necho "Chromium 151.0.7922.137 built on Debian"\n');
    chmodSync(chromium, 0o755);
    const socket = path.join(dir, 'control.sock');
    process.env.WABP_WEB_RUNTIME_SOCKET = socket;
    expect(await readViewerIdentity()).toBeNull();
    const start = async (revision?: string) => {
      const { WABP_WEB_VIEWER_REVISION: _, ...env } = process.env;
      const server = spawn(process.execPath, ['scripts/whatsapp-web-runtime/server.mjs'], { stdio: 'ignore',
        env: { ...env, WABP_WEB_RUNTIME_SOCKET: socket, PUPPETEER_EXECUTABLE_PATH: chromium, ...(revision ? { WABP_WEB_VIEWER_REVISION: revision } : {}) } });
      cleanup.push(() => { server.kill('SIGKILL'); });
      let identity = null;
      for (let i = 0; i < 100 && !identity; i++) {
        identity = await readViewerIdentity();
        if (!identity) await new Promise(resolve => setTimeout(resolve, 100));
      }
      const exited = new Promise(resolve => server.once('exit', resolve));
      server.kill('SIGTERM');
      await exited;
      return identity;
    };
    expect(await start()).toEqual({ runtime: expect.stringMatching(/^[a-f0-9]{16}$/), chromium: '151.0.7922.137', driver: driverRevision() });
    expect(await start('viewer-7')).toMatchObject({ runtime: 'viewer-7' });
  }, 30_000);
});
