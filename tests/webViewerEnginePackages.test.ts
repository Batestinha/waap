import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const lock = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as { packages: Record<string, { version?: string }> };

it('bundles the engine with the Puppeteer and whatsapp-web.js the console runs', () => {
  const core = lock('package-lock.json').packages;
  const viewer = lock('ops/web-viewer/package-lock.json').packages;
  for (const name of ['puppeteer', 'whatsapp-web.js', 'zod']) {
    expect(viewer['node_modules/' + name]?.version, name).toBe(core['node_modules/' + name]?.version);
  }
});
