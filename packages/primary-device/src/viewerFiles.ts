import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Transform, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { Adb, shellQuote } from './adb';

const bridge = 'content://de.topomare.waap.remote.bridge';
const fileLimit = 100 * 1024 ** 2;
const totalLimit = 200 * 1024 ** 2;
const items = z.array(z.object({ id: z.string().uuid(), name: z.string().min(1).max(150) })).max(10);

function limited(maximum: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      done(total > maximum ? new Error('Viewer transfer size limit exceeded.') : null, chunk);
    }
  });
}

export class AndroidViewerFiles {
  private sessions = new Map<string, { user: number; app: string; lease: string; abort: AbortController; opened: number; listening: boolean;
    batch: { id: string; bytes: number; count: number; uploading: boolean } | null; retained: number; retainedCount: number }>();

  private commands = Promise.resolve();

  constructor(private readonly adb: Adb) {}

  private command(user: number, method: string, arg?: string, id?: string, app?: string): Promise<string> {
    const operation = this.commands.then(() => this.runCommand(user, method, arg, id, app));
    this.commands = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async runCommand(user: number, method: string, arg?: string, id?: string, app?: string): Promise<string> {
    const reply = await this.adb.shell(['content', 'call', '--user', String(user), '--uri', bridge, '--method', method,
      ...(arg ? ['--arg', shellQuote(arg)] : []), ...(id ? ['--extra', 'id:s:' + id] : []), ...(app ? ['--extra', 'app:s:' + app] : [])], { timeoutMs: 5000 });
    if (reply.code !== 0 || reply.stderr || !reply.stdout.includes('Result: Bundle[')) {
      throw new Error('Android file helper unavailable.');
    }
    return reply.stdout;
  }

  async listen(id: string, user: number, app: string, link: (url: string) => void): Promise<void> {
    const session = await this.active(id, user, app);
    if (session.listening) return;
    session.listening = true;
    try {
      while (!session.abort.signal.aborted) {
        const child = this.adb.binaryShell(['content', 'read', '--user', String(user), '--uri',
          bridge + '/' + session.lease + '/links'], session.abort.signal, 140_000);
        child.stdin.end();
        const lines = createInterface({ input: child.stdout });
        lines.on('line', line => {
          if (session.abort.signal.aborted || line.length > 3000) return;
          try {
            const url = z.object({ url: z.string().url().max(2048) }).parse(JSON.parse(line)).url;
            const target = new URL(url);
            if ((target.protocol === 'http:' || target.protocol === 'https:') && !target.username && !target.password) link(target.href);
          } catch {
            // Heartbeat or invalid message.
          }
        });
        try { await child.done; } finally { lines.close(); child.stop(); }
        // Android ends each stream before its file lease expires. Renew it before reopening
        // the stream so an active controller can keep sharing and opening links.
        if (!session.abort.signal.aborted) await this.active(id, user, app);
      }
    } finally { session.listening = false; }
  }

  private async active(id: string, user: number, app: string) {
    let session = this.sessions.get(id);
    if (!session) {
      session = { user, app, lease: randomUUID(), abort: new AbortController(), opened: 0, listening: false, batch: null, retained: 0, retainedCount: 0 };
      this.sessions.set(id, session);
    }
    if (session.user !== user || session.app !== app) throw new Error('The active Android profile changed.');
    if (Date.now() - session.opened > 60_000) {
      await this.command(user, 'open', session.lease, undefined, app);
      if (session.abort.signal.aborted) {
        await this.command(user, 'end', session.lease).catch(() => undefined);
        throw new Error('Android file control expired.');
      }
      session.opened = Date.now();
    }
    return session;
  }

  async begin(id: string, user: number, app: string): Promise<{ id: string }> {
    const session = await this.active(id, user, app);
    if (session.batch) await this.finish(id, user, session.batch.id, true);
    const batch = { id: randomUUID(), bytes: 0, count: 0, uploading: false };
    session.batch = batch;
    return { id: batch.id };
  }

  async upload(id: string, user: number, batchId: string, name: string, body: Readable): Promise<void> {
    const session = this.sessions.get(id);
    const batch = session?.batch;
    if (!session || session.user !== user || !batch || batch.id !== batchId || batch.uploading || batch.count >= 10 || session.retainedCount + batch.count >= 30) {
      throw new Error('Android file selection expired.');
    }
    const filename = Array.from(name.replace(/[\/\\\u0000-\u001f\u007f]/g, '_').trim()).slice(0, 75).join('');
    if (!filename || ['.', '..', '.ready'].includes(filename)) throw new Error('Invalid filename.');
    batch.uploading = true;
    const uri = [session.lease, 'to-android', batch.id, randomUUID(), filename].map(encodeURIComponent).join('/');
    const child = this.adb.binaryShell(['content', 'write', '--user', String(user), '--uri', shellQuote(bridge + '/' + uri)],
      session.abort.signal, 90_000);
    let bytes = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        done(bytes > fileLimit || batch.bytes + session.retained + bytes > totalLimit ? new Error('Viewer transfer size limit exceeded.') : null, chunk);
      }
    });
    try {
      child.stdout.resume();
      await Promise.all([pipeline(body, count, child.stdin, { signal: session.abort.signal }), child.done]);
      batch.count++;
      batch.bytes += bytes;
    } catch (error) {
      child.stop();
      await this.command(user, 'discard', session.lease, batch.id).catch(() => undefined);
      if (session.batch === batch) session.batch = null;
      throw error;
    } finally {
      batch.uploading = false;
    }
  }

  async finish(id: string, user: number, batchId: string, cancel: boolean): Promise<void> {
    const session = this.sessions.get(id);
    const batch = session?.batch;
    if (!session || !batch || session.user !== user || batch.id !== batchId || batch.uploading) {
      throw new Error('Android file selection expired.');
    }
    if (!cancel && !batch.count) throw new Error('Choose a file first.');
    try {
      await this.command(user, cancel ? 'discard' : 'publish', session.lease, batchId);
      if (!cancel) {
        session.retained += batch.bytes;
        session.retainedCount += batch.count;
      }
    } finally {
      if (session.batch === batch) session.batch = null;
    }
  }

  async list(id: string, user: number, app: string) {
    const session = await this.active(id, user, app);
    const data = await this.adb.shell(['content', 'read', '--user', String(user), '--uri',
      bridge + '/' + session.lease + '/list'], { timeoutMs: 5000 });
    if (session.abort.signal.aborted || data.code !== 0 || data.stderr) throw new Error('Android file control expired.');
    return items.parse(JSON.parse(data.stdout));
  }

  async download(id: string, user: number, fileId: string, output: Writable) {
    const session = this.sessions.get(id);
    if (!session || session.user !== user || session.abort.signal.aborted) throw new Error('Android file control expired.');
    const child = this.adb.binaryShell(['content', 'read', '--user', String(user), '--uri',
      bridge + '/' + session.lease + '/from-android/' + fileId], session.abort.signal, 90_000);
    child.stdin.end();
    try {
      await Promise.all([pipeline(child.stdout, limited(fileLimit), output, { signal: session.abort.signal }), child.done]);
    } finally {
      child.stop();
    }
  }

  async close(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    session.abort.abort();
    await this.command(session.user, 'end', session.lease).catch(() => undefined);
  }
}
