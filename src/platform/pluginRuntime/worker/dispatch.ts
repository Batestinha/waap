import { bounded, deferred } from './channel';

/** Pause only plugin dispatch. Accepted events retain their order and the caller awaits the actual result. */
export class Dispatch<T> {
  private pending = 0;
  private idle = deferred();
  private resume = deferred();
  private paused = true;
  private waiting = 0;
  private stopped = false;
  private active?: T;
  get current() { return this.active; }

  async run<R>(operation: (worker: T) => Promise<R>): Promise<R> {
    while (this.paused) {
      if (this.stopped || this.waiting >= 1024) throw new Error('Plugin dispatch unavailable');
      this.waiting++;
      try { await this.resume.promise; } finally { this.waiting--; }
    }
    if (this.stopped || !this.active) throw new Error('Plugin dispatch stopped');
    if (!this.pending++) this.idle = deferred();
    try { return await operation(this.active); }
    finally { if (!--this.pending) this.idle.resolve(); }
  }

  pause(): void {
    if (!this.paused) this.resume = deferred();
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
    this.resume.resolve();
  }

  stop(): void {
    this.stopped = true;
    this.resume.resolve();
  }
}
