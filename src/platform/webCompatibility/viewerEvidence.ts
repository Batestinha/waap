import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ConsoleMessage, HTTPRequest, Page } from 'puppeteer';

/**
 * A screenshot plus JSON of a failed viewer journey step, kept in the console's HOME volume: the latest
 * 20 failures per kind, each a .png and a .json (40 files). The report keeps only the step name, so this
 * is what a failure looked like.
 */
export async function saveViewerEvidence(page: Page, kind: string, data: Record<string, unknown>): Promise<void> {
  // Test doubles without a screenshot leave no files behind.
  if (typeof (page as unknown as { screenshot?: unknown }).screenshot !== 'function') return;
  const dir = path.join(process.env.HOME || tmpdir(), 'compat-evidence');
  await mkdir(dir, { recursive: true });
  const name = kind + '-' + new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(path.join(dir, name + '.json'), JSON.stringify({ url: page.url().split('?')[0], ...data }, null, 2));
  await page.screenshot({ path: path.join(dir, name + '.png') });
  const kept = (await readdir(dir)).filter(entry => entry.startsWith(kind + '-')).sort();
  for (const old of kept.slice(0, -40)) await rm(path.join(dir, old), { force: true });
}

/** Console errors, page errors and failed requests while a viewer journey runs (no query strings). */
export function watchPageSignals(page: Page): { signals: string[]; stop: () => void } {
  const signals: string[] = [];
  // A page without an event emitter (test doubles) has nothing to watch; the journey must still run.
  const emitter = page as unknown as { on?: unknown; off?: unknown };
  if (typeof emitter.on !== 'function' || typeof emitter.off !== 'function') return { signals, stop: () => undefined };
  const note = (kind: string, text: string) => {
    signals.push(kind + ': ' + text.replace(/\s+/g, ' ').trim().slice(0, 200));
    if (signals.length > 40) signals.shift();
  };
  const withoutQuery = (url: string) => { try { const parsed = new URL(url); return parsed.origin + parsed.pathname.slice(0, 100); } catch { return url.split('?')[0]!.slice(0, 120); } };
  const onConsole = (message: ConsoleMessage) => { if (message.type() === 'error' || message.type() === 'warn') note('console.' + message.type(), message.text()); };
  const onPageError = (error: unknown) => note('pageerror', error instanceof Error ? error.message : String(error));
  const onRequestFailed = (request: HTTPRequest) => note('requestfailed', withoutQuery(request.url()) + ' ' + (request.failure()?.errorText ?? ''));
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onRequestFailed);
  return { signals, stop: () => { page.off('console', onConsole); page.off('pageerror', onPageError); page.off('requestfailed', onRequestFailed); } };
}
