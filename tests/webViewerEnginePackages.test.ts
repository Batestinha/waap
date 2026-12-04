import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

const lock = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as { packages: Record<string, { version?: string }> };

it('bundles the engine with the Puppeteer and whatsapp-web.js the console runs', () => {
  const core = lock('package-lock.json').packages;
  const viewer = lock('ops/web-viewer/package-lock.json').packages;
  for (const name of ['puppeteer', 'whatsapp-web.js', 'zod']) {
    expect(viewer['node_modules/' + name]?.version, name).toBe(core['node_modules/' + name]?.version);
  }
});

it('copies every source file the engine bundles into the viewer build', async () => {
  // ops/web-viewer/context.txt names what the viewer image is built from; a file the engine imports but the list
  // leaves out fails only in the viewer build.
  const listed = readFileSync('ops/web-viewer/context.txt', 'utf8').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const result = await build({ entryPoints: ['packages/web-viewer/src/host.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['puppeteer', 'whatsapp-web.js'], write: false, metafile: true, logLevel: 'silent' });
  const sources = Object.keys(result.metafile.inputs).filter(file => /^(src|packages)\//.test(file));
  expect(sources.length).toBeGreaterThan(10);
  expect(sources.filter(file => !listed.some(entry => file === entry || file.startsWith(entry.replace(/\/$/, '') + '/')))).toEqual([]);
});

