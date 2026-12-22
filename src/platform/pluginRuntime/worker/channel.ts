import { markPortableError } from '../../../../packages/plugin-sdk/src/error-identity';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';

type Failure = { kinds?: string[]; cause?: Failure; message: string; name: string; fields: Record<string, unknown> };
type Packet = { id: number; method: string; args: unknown[] } | { id: number; result?: unknown; error?: Failure };
type Handler = (...args: any[]) => unknown;
export class WorkerDisconnected extends Error {}

export function failure(error: unknown, depth = 0): Failure {
  // Native IPC serializes Error without delivery certainty, retryAt or SDK identity markers.
  if (!(error instanceof Error)) return { message: String(error), name: 'Error', fields: {} };
  const fields = Object.fromEntries(Object.entries(error));
  const kinds = Object.getOwnPropertyDescriptor(error, Symbol.for('@waaps/plugin-sdk/error-kinds/v1'))?.value;
  const result: Failure = { message: error.message, name: error.name, fields };
  if (Array.isArray(kinds)) result.kinds = kinds;
  if (error.cause instanceof Error && depth < 6) {
    delete fields.cause;
    result.cause = failure(error.cause, depth + 1);
  }
  return result;
}

export function restore(f: Failure): Error {
  const error = Object.assign(new Error(f.message), f.fields, { name: f.name });
  if (f.cause) error.cause = restore(f.cause);
  for (const kind of f.kinds ?? []) markPortableError(error, kind);
  return error;
}

/** A private duplex channel per fork. No lookup of methods on arbitrary receiver objects. */
export class Channel {
  private sequence = 0;
  private readonly callbacks = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly handlers = new Map<string, Handler>();
  private closed = false;

  constructor(private readonly port: ChildProcess | NodeJS.Process) {
    port.on('message', (message: Packet) => { void this.receive(message); });
    port.once('disconnect', () => this.close());
    port.once('error', () => this.close());
  }

  handle(name: string, handler: Handler): () => void {
    if (this.handlers.has(name)) throw new Error('Duplicate worker handler ' + name);
    // DBOS and request contexts belong to the registering call, not the IPC listener.
    const scope = AsyncLocalStorage.snapshot();
    this.handlers.set(name, (...args) => scope(handler, ...args));
    return () => this.handlers.delete(name);
  }

  private send(packet: Packet, failed: (err: Error) => void): void {
    try {
      if (this.closed || !this.port.connected || !this.port.send) throw new WorkerDisconnected('Worker disconnected');
      (this.port as ChildProcess).send(packet, (error: Error | null) => { if (error) failed(error); });
    } catch (error) { failed(error as Error); }
  }

  call<T = void>(method: string, ...args: unknown[]): Promise<T> {
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.callbacks.set(id, { resolve: value => resolve(value as T), reject });
      this.send({ id, method, args }, error => { this.callbacks.delete(id); reject(error); });
    });
  }

  private async receive(packet: Packet): Promise<void> {
    if (!packet || !Number.isSafeInteger(packet.id) || this.closed) return;
    if ('method' in packet) {
      const respond = (response: Packet) => this.send(response, () => this.close());
      try {
        const handler = this.handlers.get(packet.method);
        if (!handler) throw new Error('Unknown worker request ' + packet.method);
        respond({ id: packet.id, result: await handler(...packet.args) });
      } catch (error) { respond({ id: packet.id, error: failure(error) }); }
      return;
    }
    const callback = this.callbacks.get(packet.id);
    this.callbacks.delete(packet.id);
    if (!callback) return;
    if (packet.error) callback.reject(restore(packet.error));
    else callback.resolve(packet.result);
  }

  close(): void {
    this.closed = true;
    for (const pending of this.callbacks.values()) pending.reject(new WorkerDisconnected('Worker disconnected'));
    this.callbacks.clear();
    this.handlers.clear();
  }
}

export const workerChannel = process.send && process.env.WAAP_PLUGIN_WORKER === '1' ? new Channel(process) : undefined;
if (workerChannel) process.once('disconnect', () => {
  // The host may have died, leaving nobody to reap the worker's query engine.
  void Promise.all([import('../../db/prisma'), import('../../db/exitAfterDisconnect')])
    .then(([{ prisma }, { exitAfterDisconnect }]) => exitAfterDisconnect(prisma, 1))
    .catch(() => process.exit(1));
});

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export async function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

/** A replacement validates the current identity but never re-links the account or reruns crash recovery. */
export const stagingWorker = Boolean(workerChannel && process.env.WAAP_PLUGIN_STAGE);
