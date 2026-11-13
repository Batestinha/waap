import type { RemotePoint } from './remoteInput';

export interface RemoteTouchEvent {
  kind: 'touch';
  type: 'start' | 'move' | 'end' | 'cancel' | 'context';
  x?: number;
  y?: number;
  elapsed: number;
  samples?: Array<RemotePoint & { elapsed: number }>;
}

/** Preserve gesture boundaries, but replace unsent motion with the latest position.
 * At most one request is active. A slow connection can retain two gestures, never
 * an unbounded history of finger positions or taps.
 */
export class RemoteTouch {
  private pending: RemoteTouchEvent[] = [];
  private sending = false;
  private touching = false;
  private resetting = false;
  private motion: Array<RemotePoint & { elapsed: number }> = [];
  private motionTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly send: (event: RemoteTouchEvent) => Promise<unknown>) {}

  start(point: RemotePoint): boolean {
    if (this.touching || this.resetting || this.pending.filter(event => event.type === 'start').length >= 1) return false;
    this.touching = true;
    this.enqueue({ kind: 'touch', type: 'start', ...point, elapsed: 0 });
    return true;
  }

  move(point: RemotePoint, elapsed: number): void {
    if (!this.touching) return;
    // Reserve the last two samples for the release packet. Sending the last
    // movement and lift in separate round trips suppresses Chromium's fling.
    this.motion.push({ ...point, elapsed });
    if (this.motion.length > 2) this.queueMove(this.motion.shift()!);
    clearTimeout(this.motionTimer);
    this.motionTimer = setTimeout(() => {
      for (const sample of this.takeMotion()) this.queueMove(sample);
    }, 50);
  }

  private queueMove(sample: RemotePoint & { elapsed: number }): void {
    const event: RemoteTouchEvent = { kind: 'touch', type: 'move', ...sample };
    if (this.pending.at(-1)?.type === 'move') this.pending[this.pending.length - 1] = event;
    else this.pending.push(event);
    void this.flush();
  }

  end(elapsed: number): void {
    if (!this.touching) return;
    this.touching = false;
    const samples = this.takeMotion();
    this.enqueue({ kind: 'touch', type: 'end', elapsed, samples });
  }

  context(point: RemotePoint, elapsed: number): void {
    if (!this.touching) return;
    this.touching = false;
    this.takeMotion();
    this.enqueue({ kind: 'touch', type: 'context', ...point, elapsed });
  }

  cancel(): void {
    this.touching = false;
    this.takeMotion();
    this.resetting = true;
    // Cancel replaces unsent motion and taps when control/visibility is lost.
    this.pending = [{ kind: 'touch', type: 'cancel', elapsed: 0 }];
    void this.flush();
  }

  private enqueue(event: RemoteTouchEvent): void {
    this.pending.push(event);
    void this.flush();
  }

  private takeMotion(): Array<RemotePoint & { elapsed: number }> {
    clearTimeout(this.motionTimer);
    const motion = this.motion;
    this.motion = [];
    return motion;
  }

  private async flush(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.pending.length) {
        const event = this.pending.shift()!;
        try { await this.send(event); }
        catch {
          this.resetting = true;
          this.touching = false;
          this.takeMotion();
          this.pending = [];
          // The request may have reached Chromium even if its response was lost.
          if (event.type !== 'cancel') await this.send({ kind: 'touch', type: 'cancel', elapsed: 0 }).catch(() => undefined);
          break;
        }
      }
    } finally {
      this.sending = false;
      this.resetting = false;
    }
  }
}
