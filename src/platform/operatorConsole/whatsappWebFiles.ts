import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { CDPSession } from 'puppeteer';

export const WHATSAPP_WEB_FILE_LIMIT = 100 * 1024 * 1024;
const RETAIN_MS = 30 * 60 * 1000;
const TOTAL_LIMIT = 2 * WHATSAPP_WEB_FILE_LIMIT;
export interface WhatsAppWebFilesStatus {
  chooser: { id: string; viewerId: string; multiple: boolean; accept: string } | null;
  downloads: { id: string; viewerId: string; name: string; bytes: number; ready: boolean }[];
  error: string | null;
}
type Choice = NonNullable<WhatsAppWebFilesStatus['chooser']> & {
  node?: number; drop?: { x: number; y: number }; directory: string; paths: string[]; busy: boolean; abort: AbortController;
};
type Download = WhatsAppWebFilesStatus['downloads'][number];

/** Normal Chromium file inputs/downloads, scoped to this browser and its controller.
 * Only opaque IDs cross the API. Files are private, bounded and removed on expiry
 * or browser shutdown; nothing is written to the persistent WhatsApp profile. */
export class WhatsAppWebFiles {
  private choice: Choice | null = null;
  private downloads = new Map<string, Download>();
  private timers = new Set<NodeJS.Timeout>();
  private retainedBytes = 0;
  private error: string | null = null;
  private closed = false;
  private pending = new Set<Promise<unknown>>();

  private constructor(
    private readonly cdp: CDPSession,
    private readonly root: string,
    private readonly controller: () => string | null,
    private readonly changed: () => void
  ) {}

  static async attach(cdp: CDPSession, controller: () => string | null, changed: () => void, directory = tmpdir()): Promise<WhatsAppWebFiles> {
    const bridge = new WhatsAppWebFiles(cdp, await mkdtemp(path.join(directory, 'wabp-web-files-')), controller, changed);
    try {
      await mkdir(path.join(bridge.root, 'downloads'), { mode: 0o700 });
      cdp.on('Page.fileChooserOpened', event => bridge.track(bridge.open(event)));
      cdp.on('Browser.downloadWillBegin', event => bridge.beginDownload(event));
      cdp.on('Browser.downloadProgress', event => bridge.progressDownload(event));
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: path.join(bridge.root, 'downloads'), eventsEnabled: true });
      return bridge;
    } catch (error) {
      await bridge.close();
      throw error;
    }
  }

  status(): WhatsAppWebFilesStatus {
    const c = this.choice;
    return {
      chooser: c && !c.drop ? { id: c.id, viewerId: c.viewerId, multiple: c.multiple, accept: c.accept } : null,
      downloads: [...this.downloads.values()].map(d => ({ ...d })), error: this.error
    };
  }

  async upload(viewerId: string, requestId: string, filename: string, body: Readable): Promise<void> {
    const c = this.authorizeChoice(viewerId, requestId);
    if (c.busy) throw new Error('A file is already uploading.');
    if (c.paths.length >= (c.multiple ? 10 : 1)) throw new Error('Too many files selected.');
    c.busy = true;
    const directory = path.join(c.directory, randomUUID());
    let bytes = 0;
    const operation = (async () => {
      await mkdir(directory, { mode: 0o700 });
      const target = path.join(directory, safeFilename(filename));
      const limit = new Transform({ transform: (chunk: Buffer, _encoding, done) => {
        bytes += chunk.length;
        this.retainedBytes += chunk.length;
        if (bytes > WHATSAPP_WEB_FILE_LIMIT || this.retainedBytes > TOTAL_LIMIT) done(new Error('Files are limited to 100 MB each and 200 MB per viewer session.'));
        else done(null, chunk);
      } });
      await pipeline(body, limit, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal: c.abort.signal });
      this.authorizeChoice(viewerId, requestId);
      c.paths.push(target);
      this.expire(() => { this.retainedBytes -= bytes; return rm(directory, { recursive: true, force: true }); });
    })();
    this.pending.add(operation);
    try { await operation; }
    catch (error) {
      this.retainedBytes -= bytes;
      await rm(directory, { recursive: true, force: true });
      throw error;
    } finally { c.busy = false; this.pending.delete(operation); }
  }

  async beginDrop(viewerId: string, point: { x: number; y: number }): Promise<string> {
    if (this.closed || this.controller() !== viewerId || this.choice) throw new Error('Finish the current file selection first.');
    const id = randomUUID();
    const choice: Choice = { id, viewerId, drop: point, multiple: true, accept: '', directory: path.join(this.root, id),
      paths: [], busy: false, abort: new AbortController() };
    this.choice = choice;
    try {
      await mkdir(choice.directory, { mode: 0o700 });
      this.authorizeChoice(viewerId, id);
      this.expire(async () => {
        if (this.choice === choice) { choice.abort.abort(); this.choice = null; this.changed(); }
        await rm(choice.directory, { recursive: true, force: true });
      });
      return id;
    } catch (error) {
      if (this.choice === choice) this.choice = null;
      await rm(choice.directory, { recursive: true, force: true });
      throw error;
    }
  }

  async finish(viewerId: string, requestId: string, cancel = false): Promise<void> {
    const c = this.authorizeChoice(viewerId, requestId);
    if (c.busy && !cancel) throw new Error('Wait for the upload to finish.');
    if (cancel) c.abort.abort();
    else if (!c.paths.length) throw new Error('Choose a file first.');
    try {
      if (c.node) await this.cdp.send('DOM.setFileInputFiles', { backendNodeId: c.node, files: cancel ? [] : c.paths });
      else if (c.drop && !cancel) {
        for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
          this.authorizeChoice(viewerId, requestId);
          await this.cdp.send('Input.dispatchDragEvent', { type, ...c.drop, data: { items: [], files: c.paths, dragOperationsMask: 1 } });
        }
      }
    } finally { if (this.choice === c) this.choice = null; this.changed(); }
  }

  controlChanged(): void {
    if (this.choice && this.choice.viewerId !== this.controller()) {
      const c = this.choice;
      this.choice = null;
      c.abort.abort();
      if (c.node) this.track(this.cdp.send('DOM.setFileInputFiles', { backendNodeId: c.node, files: [] }).catch(() => undefined));
      this.track(rm(c.directory, { recursive: true, force: true }));
    }
    for (const d of this.downloads.values()) if (d.viewerId !== this.controller()) this.removeDownload(d);
    this.changed();
  }

  download(viewerId: string, id: string): { name: string; body: Readable } {
    const d = this.downloadPath(viewerId, id);
    return { name: d.name, body: createReadStream(d.path) };
  }

  /** The finished download's file, for a reader in another process that shares the directory. */
  downloadPath(viewerId: string, id: string): { name: string; path: string } {
    const d = this.downloads.get(id);
    if (this.closed || !d?.ready || viewerId !== this.controller() || d.viewerId !== viewerId) throw new Error('This download is no longer available.');
    return { name: d.name, path: path.join(this.root, 'downloads', d.id) };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.choice?.abort.abort();
    this.choice = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const d of this.downloads.values()) if (!d.ready) await this.cdp.send('Browser.cancelDownload', { guid: d.id }).catch(() => undefined);
    this.downloads.clear();
    await Promise.allSettled([...this.pending]);
    await rm(this.root, { recursive: true, force: true });
  }

  private authorizeChoice(viewerId: string, id: string): Choice {
    if (this.closed || !this.choice || this.choice.id !== id || this.choice.viewerId !== viewerId || this.controller() !== viewerId) throw new Error('This file selection is no longer active.');
    return this.choice;
  }

  private async open(event: { backendNodeId?: number; mode: string }): Promise<void> {
    const viewerId = this.controller();
    if (this.closed || !viewerId || !event.backendNodeId) return;
    this.choice?.abort.abort();
    const id = randomUUID();
    const c: Choice = { id, viewerId, node: event.backendNodeId, multiple: event.mode === 'selectMultiple', accept: '', directory: path.join(this.root, id), paths: [], busy: false, abort: new AbortController() };
    this.choice = c;
    this.error = null;
    const result = await this.cdp.send('DOM.describeNode', { backendNodeId: event.backendNodeId });
    if (this.choice !== c || this.closed) return;
    const attrs = result.node.attributes ?? [];
    const index = attrs.indexOf('accept');
    c.accept = index >= 0 ? (attrs[index + 1] ?? '').slice(0, 1024) : '';
    await mkdir(c.directory, { mode: 0o700 });
    if (this.closed) return;
    this.expire(async () => {
      if (this.choice === c) { c.abort.abort(); this.choice = null; this.changed(); }
      await rm(c.directory, { recursive: true, force: true });
    });
    this.changed();
  }

  private beginDownload(event: { guid: string; suggestedFilename: string }): void {
    const viewerId = this.controller();
    if (this.closed) return;
    if (!viewerId || !/^[\da-f-]{36}$/i.test(event.guid) || this.downloads.size >= 10) {
      this.track(this.cdp.send('Browser.cancelDownload', { guid: event.guid }));
      return;
    }
    const d: Download = { id: event.guid, viewerId, name: safeFilename(event.suggestedFilename), bytes: 0, ready: false };
    this.downloads.set(d.id, d);
    this.expire(async () => { this.removeDownload(d); });
    this.changed();
  }

  private progressDownload(event: { guid: string; receivedBytes: number; totalBytes: number; state: string }): void {
    const d = this.downloads.get(event.guid);
    if (!d || this.closed) return;
    this.retainedBytes += event.receivedBytes - d.bytes;
    d.bytes = event.receivedBytes;
    if (Math.max(d.bytes, event.totalBytes) > WHATSAPP_WEB_FILE_LIMIT || this.retainedBytes > TOTAL_LIMIT) {
      this.error = 'Downloads are limited to 100 MB each and 200 MB per viewer session.';
      this.removeDownload(d);
    } else if (event.state === 'canceled') this.removeDownload(d);
    else if (event.state === 'completed') { d.ready = true; this.changed(); }
  }

  private removeDownload(d: Download): void {
    if (!this.downloads.delete(d.id)) return;
    this.retainedBytes -= d.bytes;
    this.track((async () => {
      if (!d.ready) await this.cdp.send('Browser.cancelDownload', { guid: d.id }).catch(() => undefined);
      await rm(path.join(this.root, 'downloads', d.id), { force: true });
      await rm(path.join(this.root, 'downloads', `${d.id}.crdownload`), { force: true });
    })());
    this.changed();
  }

  private expire(action: () => Promise<void>): void {
    const timer = setTimeout(() => { this.timers.delete(timer); this.track(action()); }, RETAIN_MS);
    timer.unref();
    this.timers.add(timer);
  }

  private track(operation: Promise<unknown>): void {
    this.pending.add(operation);
    void operation.catch(() => { if (!this.closed) { this.error = 'File transfer failed. Reopen the attachment or download to try again.'; this.changed(); } })
      .finally(() => this.pending.delete(operation));
  }
}

function safeFilename(value: string): string {
  return value.replace(/.*[\\/]/, '').replace(/[\x00-\x1f\x7f]/g, '').replace(/^\.+$/, '').slice(0, 180) || 'attachment';
}
