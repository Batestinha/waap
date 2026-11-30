import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Page } from 'puppeteer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveViewerEvidence } from '../src/platform/webCompatibility/viewerEvidence';

function fakePage(url: string): Page {
  return {
    url: () => url,
    screenshot: async ({ path: file }: { path: string }) => { await writeFile(file, 'png'); }
  } as unknown as Page;
}

const tick = () => new Promise(resolve => setTimeout(resolve, 3));

describe('saveViewerEvidence', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    previousHome = process.env.HOME;
    home = await mkdtemp(path.join(tmpdir(), 'viewer-evidence-'));
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = previousHome;
  });

  it('keeps a screenshot and the failed step, without the URL query', async () => {
    await saveViewerEvidence(fakePage('https://web.whatsapp.com/?session=secret'), 'stage', {
      stage: 'pt_PT · message context menu', error: 'Waiting for selector failed', signals: ['console.error: x']
    });
    const dir = path.join(home, 'compat-evidence');
    const files = (await readdir(dir)).sort();
    expect(files).toHaveLength(2);
    expect(files.some(file => file.startsWith('stage-') && file.endsWith('.png'))).toBe(true);
    const json = JSON.parse(await readFile(path.join(dir, files.find(file => file.endsWith('.json'))!), 'utf8'));
    expect(json).toEqual({
      url: 'https://web.whatsapp.com/',
      stage: 'pt_PT · message context menu',
      error: 'Waiting for selector failed',
      signals: ['console.error: x']
    });
  });

  it('keeps the latest 20 of each kind and leaves other kinds alone', async () => {
    const dir = path.join(home, 'compat-evidence');
    await saveViewerEvidence(fakePage('https://web.whatsapp.com/'), 'attachment', { signals: [] });
    for (let index = 0; index < 22; index += 1) {
      await tick();
      await saveViewerEvidence(fakePage('https://web.whatsapp.com/'), 'stage', { stage: String(index) });
    }
    const files = await readdir(dir);
    expect(files.filter(file => file.startsWith('stage-'))).toHaveLength(40);
    expect(files.filter(file => file.startsWith('attachment-'))).toHaveLength(2);
  });
});
