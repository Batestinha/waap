import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser, ConsoleMessage, HTTPRequest, HTTPResponse, Page } from 'puppeteer';

/** Kept per kind: 20 failures, a .png and a .json each. */
const KEPT_FILES = 40;
const EVIDENCE_NAME = /^([a-z]+)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.(?:json|png)$/;
const EVIDENCE_BYTES = 8 * 1024 * 1024;

/**
 * Where a browser's evidence goes instead of the console's HOME volume. The viewer engine points
 * it at the browser's shared directory, and the console moves it home with importViewerEvidence.
 */
export const evidenceDirectories = new WeakMap<Browser, string>();

function consoleEvidence(): string {
  return path.join(process.env.HOME || tmpdir(), 'compat-evidence');
}

async function prune(dir: string, kind: string): Promise<void> {
  const kept = (await readdir(dir)).filter(entry => entry.startsWith(kind + '-')).sort();
  for (const old of kept.slice(0, -KEPT_FILES)) await rm(path.join(dir, old), { force: true });
}

/**
 * A screenshot plus JSON of a failed viewer journey step, kept in the console's HOME volume: the latest
 * 20 failures per kind, each a .png and a .json (40 files). The report keeps only the step name, so this
 * is what a failure looked like.
 */
export async function saveViewerEvidence(page: Page, kind: string, data: Record<string, unknown>): Promise<void> {
  // Test doubles without a screenshot leave no files behind.
  if (typeof (page as unknown as { screenshot?: unknown }).screenshot !== 'function') return;
  const browser = typeof (page as Partial<Page>).browser === 'function' ? page.browser() : undefined;
  const dir = (browser && evidenceDirectories.get(browser)) ?? consoleEvidence();
  await mkdir(dir, { recursive: true });
  const name = kind + '-' + new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(path.join(dir, name + '.json'), JSON.stringify({ url: page.url().split('?')[0], ...data }, null, 2));
  await page.screenshot({ path: path.join(dir, name + '.png') });
  await prune(dir, kind);
}

/** A navigation timeout leaves the layout untested. Selector and layout waits still signal regressions. */
export function navigationTimeoutDetail(stage: string, error: unknown): string | undefined {
  if (typeof error !== 'string' || !/^Navigation timeout of [0-9]+ ms exceeded$/i.test(error)) return;
  return `WhatsApp Web timed out loading the page during ${stage}.`;
}

/** Older remote viewers return just the stage. Only use evidence from this check's private browser directory. */
export async function remoteNavigationTimeout(from: string, stage: string): Promise<string | undefined> {
  const name = (await readdir(from)).filter(entry => EVIDENCE_NAME.exec(entry)?.[1] === 'stage' && entry.endsWith('.json')).sort().at(-1);
  if (!name) return;
  const file = path.join(from, name);
  const info = await lstat(file);
  if (!info.isFile() || info.size > EVIDENCE_BYTES) return;
  const evidence = JSON.parse(await readFile(file, 'utf8'));
  if (evidence?.stage === stage) return navigationTimeoutDetail(stage, evidence.error);
}

/** Copies the evidence a viewer engine left in `from` into the console's own folder. Anything else there is ignored. */
export async function importViewerEvidence(from: string): Promise<number> {
  let entries: string[];
  try { entries = await readdir(from); } catch { return 0; }
  const dir = consoleEvidence();
  const kinds = new Set<string>();
  for (const entry of entries.sort()) {
    const kind = EVIDENCE_NAME.exec(entry)?.[1];
    if (!kind) continue;
    const info = await lstat(path.join(from, entry)).catch(() => null);
    if (!info?.isFile() || info.size > EVIDENCE_BYTES) continue;
    await mkdir(dir, { recursive: true });
    await copyFile(path.join(from, entry), path.join(dir, entry));
    kinds.add(kind);
  }
  for (const kind of kinds) await prune(dir, kind);
  return kinds.size;
}

/** WhatsApp's own hosts, whose 429 answers mean WhatsApp rate-limited the account's Web session. */
const WHATSAPP_HOST = /(^|\.)whatsapp\.(?:com|net)$/;

/**
 * Console errors, page errors and failed requests while a viewer journey runs (no query strings), and how many
 * of WhatsApp's answers were 429 (too many requests).
 */
export function watchPageSignals(page: Page): { signals: string[]; rateLimits: number; stop: () => void } {
  const signals: string[] = [];
  const watch = { signals, rateLimits: 0, stop: () => undefined as void };
  // A page without an event emitter (test doubles) has nothing to watch; the journey must still run.
  const emitter = page as unknown as { on?: unknown; off?: unknown };
  if (typeof emitter.on !== 'function' || typeof emitter.off !== 'function') return watch;
  const note = (kind: string, text: string) => {
    signals.push(kind + ': ' + text.replace(/\s+/g, ' ').trim().slice(0, 200));
    if (signals.length > 40) signals.shift();
  };
  const withoutQuery = (url: string) => { try { const parsed = new URL(url); return parsed.origin + parsed.pathname.slice(0, 100); } catch { return url.split('?')[0]!.slice(0, 120); } };
  const onConsole = (message: ConsoleMessage) => { if (message.type() === 'error' || message.type() === 'warn') note('console.' + message.type(), message.text()); };
  const onPageError = (error: unknown) => note('pageerror', error instanceof Error ? error.message : String(error));
  const onRequestFailed = (request: HTTPRequest) => note('requestfailed', withoutQuery(request.url()) + ' ' + (request.failure()?.errorText ?? ''));
  const onResponse = (response: HTTPResponse) => {
    if (response.status() !== 429) return;
    try { if (WHATSAPP_HOST.test(new URL(response.url()).hostname)) watch.rateLimits++; } catch { /* not a URL */ }
  };
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onRequestFailed);
  page.on('response', onResponse);
  watch.stop = () => {
    page.off('console', onConsole); page.off('pageerror', onPageError); page.off('requestfailed', onRequestFailed); page.off('response', onResponse);
  };
  return watch;
}
