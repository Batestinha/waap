import { bounded, deferred } from './channel';

export class DispatchUnavailable extends Error {}

/** Pause only plugin dispatch. Accepted events retain their order and the caller awaits the actual result. */
export class Dispatch<T> {
  private pending = 0;
  private idle = deferred();
  private readonly waiters = new Set<() => void>();
  private paused = true;
  private stopped = false;
  private active?: T;
  get current() { return this.active; }

  async run<R>(operation: (worker: T) => Promise<R>, maxWaitMs?: number): Promise<R> {
    while (this.paused) {
      if (this.stopped || this.waiters.size >= 1024) throw new DispatchUnavailable('Plugin dispatch unavailable');
      const resume = deferred();
      this.waiters.add(resume.resolve);
      try {
        if (maxWaitMs === undefined) await resume.promise;
        else await bounded(resume.promise, maxWaitMs, 'Plugin dispatch');
      } catch {
        throw new DispatchUnavailable('Plugin dispatch unavailable');
      } finally { this.waiters.delete(resume.resolve); }
    }
    if (this.stopped || !this.active) throw new DispatchUnavailable('Plugin dispatch stopped');
    if (!this.pending++) this.idle = deferred();
    try { return await operation(this.active); }
    finally { if (!--this.pending) this.idle.resolve(); }
  }

  pause(): void {
    this.paused = true;
  }

  async drain(ms: number): Promise<void> {
    this.pause();
    if (this.pending) await bounded(this.idle.promise, ms, 'Plugin dispatch drain');
  }

  open(worker: T): void {
    if (this.stopped) throw new Error('Plugin dispatch stopped');
    this.active = worker;
    this.paused = false;
    for (const resume of this.waiters) resume();
  }

  stop(): void {
    this.stopped = true;
    for (const resume of this.waiters) resume();
  }
}
