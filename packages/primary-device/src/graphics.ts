import type { Adb } from './adb';

/**
 * Whether Android can still make graphics buffers (12-08). After the GPU hung at 19:16Z, the
 * buffer allocator's GPU context stayed broken: from 19:32Z every new buffer failed
 * ("GraphicBufferAllocator: Failed to allocate ... : 5"), the apps lost their windows, and the
 * console's Primary viewer showed black for hours while everything else looked healthy (Android
 * booted, WhatsApp in front, frames flowing). Only an Android restart cured it.
 *
 * Once a minute the watch reads Android's log for the allocator's failures of the last
 * GRAPHICS_WINDOW_S. A healthy Android has none (one at boot, while the display comes up: the first
 * GRAPHICS_SETTLE_S of an Android start are not judged); a broken one keeps failing at least once a
 * minute, idle or not. GRAPHICS_FAILURES failures in the window, at GRAPHICS_STREAK checks in a row,
 * make it `failing`; the first check without them makes it `ok` again.
 *
 * The sidecar cannot restart Android (it has no say over the host's units). It reports: its journal,
 * the viewer's notice (the session turns busy with the reason) and `GET /graphics`, which the host's
 * wabp-primary-graphics-watch reads to restart Android, at most once an hour.
 */
export const GRAPHICS_CHECK_MS = 60_000;
export const GRAPHICS_WINDOW_S = 300;
export const GRAPHICS_FAILURES = 3;
export const GRAPHICS_STREAK = 2;
export const GRAPHICS_SETTLE_S = 300;

export type GraphicsState = 'unknown' | 'ok' | 'failing';

export interface GraphicsStatus {
  state: GraphicsState;
  /** When the failures began (the earliest one the first failing check saw), ISO 8601; null unless failing. */
  since: string | null;
  /** Failed buffers in the last GRAPHICS_WINDOW_S at the last check. */
  failures: number;
  /** Seconds since Android started, at the last check. */
  androidSeconds: number | null;
  /** The last check that read the device, ISO 8601. */
  checkedAt: string | null;
  /** Why the last check could not read the device; null when it could. */
  error: string | null;
}

export interface GraphicsReading {
  androidSeconds: number | null;
  /** Epoch seconds of each failure in the window. */
  failures: number[];
}

/**
 * The device's side: Android's age from its init's start (both on the host kernel's boot clock: in
 * Waydroid /proc/uptime is the host's), then only the allocator's errors of the window.
 */
export const GRAPHICS_SCRIPT = [
  `echo "graphics-check up=$(cut -d' ' -f1 /proc/uptime) init=$(getprop ro.boottime.init)"`,
  `logcat -d -b main,system -v epoch -T "$(($(date +%s) - ${GRAPHICS_WINDOW_S})).000" -s GraphicBufferAllocator:E`
].join('; ');

const FAILURE = /^\s*(\d+)\.\d+\s+\d+\s+\d+\s+E\s+GraphicBufferAllocator\s*:\s+Failed to allocate\b/;

export function parseGraphicsReading(out: string): GraphicsReading {
  const head = /^graphics-check up=(\d+(?:\.\d+)?) init=(\d+)\s*$/m.exec(out);
  if (!head) throw new Error('The graphics check did not answer.');
  const up = Number(head[1]);
  const init = Number(head[2]) / 1e9;
  const androidSeconds = init > 0 && up >= init ? Math.floor(up - init) : null;
  const failures: number[] = [];
  for (const line of out.split('\n')) {
    const match = FAILURE.exec(line);
    if (match) failures.push(Number(match[1]));
  }
  return { androidSeconds, failures };
}

export class GraphicsWatch {
  private current: GraphicsStatus = { state: 'unknown', since: null, failures: 0, androidSeconds: null, checkedAt: null, error: null };
  private streak = 0;
  private timer: NodeJS.Timeout | undefined;
  private checking = false;

  constructor(
    private readonly adb: Pick<Adb, 'shell'>,
    private readonly journal: (outcome: string, detail: string) => void,
    private readonly changed: (problem: string | null) => void,
    private readonly now: () => number = Date.now
  ) {}

  start(intervalMs = GRAPHICS_CHECK_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  status(): GraphicsStatus {
    return { ...this.current };
  }

  /** What the viewer says while the buffers fail; null while they do not. */
  problem(): string | null {
    if (this.current.state !== 'failing') return null;
    const since = this.current.since ? ` since ${this.current.since.slice(11, 16)} UTC` : '';
    return `Android cannot draw its screen: its graphics buffers keep failing${since}. `
      + 'The host restarts Android within a few minutes; WhatsApp Web (Linked device) works meanwhile.';
  }

  async check(): Promise<GraphicsStatus> {
    if (this.checking) return this.status();
    this.checking = true;
    try {
      let reading: GraphicsReading;
      try {
        const out = await this.adb.shell([GRAPHICS_SCRIPT], { timeoutMs: 20_000 });
        reading = parseGraphicsReading(out.stdout);
      } catch (error) {
        // Android restarting, or adb gone: the state stays as it was until a check reads the device.
        this.current = { ...this.current, error: (error as Error).message.slice(0, 200) };
        return this.status();
      }
      const checkedAt = new Date(this.now()).toISOString();
      const young = reading.androidSeconds === null || reading.androidSeconds < GRAPHICS_SETTLE_S;
      const failingNow = !young && reading.failures.length >= GRAPHICS_FAILURES;
      this.streak = failingNow ? this.streak + 1 : 0;
      const before = this.current.state;
      const state: GraphicsState = this.streak >= GRAPHICS_STREAK ? 'failing' : 'ok';
      const since = state !== 'failing' ? null
        : before === 'failing' ? this.current.since
        : new Date(Math.min(...reading.failures) * 1000).toISOString();
      this.current = { state, since, failures: reading.failures.length, androidSeconds: reading.androidSeconds, checkedAt, error: null };
      if (state === 'failing' && before !== 'failing') {
        this.journal('failing', `${reading.failures.length} graphics buffers failed in ${GRAPHICS_WINDOW_S} s, since ${since}`);
        this.changed(this.problem());
      } else if (state === 'ok' && before === 'failing') {
        this.journal('recovered', `no graphics buffer failures now (Android up ${reading.androidSeconds ?? '?'} s)`);
        this.changed(null);
      }
      return this.status();
    } finally {
      this.checking = false;
    }
  }
}
