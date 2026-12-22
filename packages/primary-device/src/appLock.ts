import type { App } from '../../primary-device-protocol/src';
import type { Adb } from './adb';
import { APPS } from './ui';

/*
 * Keeps the display inside one WhatsApp app while a person controls it from the console.
 *
 * Android's screen pinning (`am task lock <task>`, what the shell can start; only a device owner's
 * allowlist gives the stricter LOCKED mode) refuses every new task: another app, the home screen and
 * Recents, and it disables the notification shade. An activity of another app that WhatsApp opens
 * INSIDE its own task (a settings page, a picker) is not refused, so a guard checks what is in front
 * while the person controls and takes the display back to WhatsApp.
 */

export type LockTaskMode = 'none' | 'pinned' | 'locked';

/** The resumed activity: its Android user, package, component and task, and the lock task mode. */
export interface Foreground {
  user: number;
  pkg: string;
  component: string;
  task: number;
  lock: LockTaskMode | null;
}

/** Heights in pixels of the status bar (top) and the navigation bar (bottom). */
export interface SystemBars {
  top: number;
  bottom: number;
}

/** What the guard does about what is in front. */
export type GuardAction =
  | { kind: 'none' }
  | { kind: 'repin'; task: number }
  | { kind: 'back'; pkg: string }
  | { kind: 'stop'; pkg: string; user: number }
  | { kind: 'reopen'; pkg: string }
  | { kind: 'lost'; pkg: string };

/**
 * Screens that show over WhatsApp during its own flows, inside its task: permission prompts, the
 * share sheet, the document picker and the notification tone picker (seen inside the pinned task on
 * the device, 12-06). What they open next is checked like anything else.
 */
export const PASSING_PACKAGES: ReadonlySet<string> = new Set([
  'android',
  'com.android.soundpicker',
  'com.android.intentresolver',
  'com.android.permissioncontroller',
  'com.google.android.permissioncontroller',
  'de.topomare.waap.remote', // The optional file share target stays within the WhatsApp task.
  'com.android.documentsui',
  'com.google.android.documentsui'
]);

export function isPinnedDocumentPicker(front: Foreground | null, user: number, task: number): front is Foreground {
  return front !== null && front.user === user && front.task === task &&
    (front.lock === 'pinned' || front.lock === 'locked') &&
    (front.pkg === 'com.android.documentsui' || front.pkg === 'com.google.android.documentsui');
}

/** Never force-stopped: Android itself and its system interface. */
const PROTECTED_PACKAGES: ReadonlySet<string> = new Set(['android', 'com.android.systemui', 'com.android.phone']);

const FOREGROUND = /topResumedActivity=ActivityRecord\{\S+ u(\d+) ([^\s/]+)\/(\S+)\} t(\d+)\}/;
const LOCK_STATE = /mLockTaskModeState=(NONE|PINNED|LOCKED)\b/;
/**
 * Inset sources of Android 13 (`ITYPE_*`) and later (`statusBars`, `navigationBars`). The launcher's
 * taskbar, which replaces the navigation bar on displays 600 dp wide or more, is an extra navigation
 * bar. Hidden bars count too: an edge swipe shows them again.
 */
const INSET_SOURCE = /InsetsSource\b[^\n]*?type=(ITYPE_STATUS_BAR|ITYPE_NAVIGATION_BAR|ITYPE_EXTRA_NAVIGATION_BAR|statusBars|navigationBars) frame=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/g;

/** From `dumpsys activity activities`. */
export function parseForeground(text: string): Foreground | null {
  const top = FOREGROUND.exec(text);
  if (!top) return null;
  const lock = LOCK_STATE.exec(text)?.[1];
  return {
    user: Number(top[1]),
    pkg: top[2]!,
    component: `${top[2]}/${top[3]}`,
    task: Number(top[4]),
    lock: lock ? (lock.toLowerCase() as LockTaskMode) : null
  };
}

/**
 * From `dumpsys window displays`: the status bar along the top and the deepest navigation bar or
 * taskbar along the bottom. A bar on a side (landscape) leaves both free.
 */
export function parseSystemBars(text: string): SystemBars | null {
  let found = false;
  let top = 0;
  let bottom = 0;
  for (const m of text.matchAll(INSET_SOURCE)) {
    const [l, t, r, b] = [Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
    found = true;
    if (r - l <= b - t || b <= t) continue;
    if (/STATUS|status/.test(m[1]!)) {
      if (t <= 0) top = Math.max(top, b);
    } else if (t > 0) {
      bottom = Math.max(bottom, b - t);
    }
  }
  return found ? { top, bottom } : null;
}

/**
 * What to do about what is in front, while the display should show `want` in task `pinnedTask`.
 * `strikes` counts the repairs in a row that did not bring WhatsApp back yet.
 */
export function guardAction(front: Foreground | null, want: { user: number; pkg: string }, pinnedTask: number | null, strikes: number): GuardAction {
  if (!front) return { kind: 'none' };
  if (front.user === want.user && front.pkg === want.pkg) {
    return front.lock === 'none' || (pinnedTask !== null && front.task !== pinnedTask) ? { kind: 'repin', task: front.task } : { kind: 'none' };
  }
  const inside = pinnedTask !== null && front.task === pinnedTask && front.lock !== 'none';
  if (inside && PASSING_PACKAGES.has(front.pkg)) return { kind: 'none' };
  if (strikes >= 2) return { kind: 'lost', pkg: front.pkg };
  if (!inside) return { kind: 'reopen', pkg: front.pkg };
  if (strikes === 0 || PROTECTED_PACKAGES.has(front.pkg)) return { kind: 'back', pkg: front.pkg };
  return { kind: 'stop', pkg: front.pkg, user: front.user };
}

const PIN_SETTLE_MS = 1_500;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The device side of the lock, over adb as the shell user. */
export class AppLock {
  constructor(private readonly adb: Pick<Adb, 'shell' | 'shellOk'>) {}

  async foreground(): Promise<Foreground | null> {
    const out = await this.adb.shell(['dumpsys', 'activity', 'activities', '|', 'grep', '-E', "'topResumedActivity|mLockTaskModeState'"], { timeoutMs: 10_000 });
    return parseForeground(out.stdout);
  }

  /** Pins the task of the user's app, which must be in front. Returns the task. */
  async pin(androidUser: number, app: App): Promise<number> {
    const pkg = APPS[app].pkg;
    const front = await this.foreground();
    if (!front || front.user !== androidUser || front.pkg !== pkg) {
      throw new Error(`${APPS[app].label} of Android user ${androidUser} is not in front${front ? ` (${front.pkg} is)` : ''}.`);
    }
    if (front.lock === 'pinned' || front.lock === 'locked') return front.task;
    await this.adb.shellOk(['am', 'task', 'lock', String(front.task)], { timeoutMs: 10_000 });
    // Android pins a moment after the command answers.
    const end = Date.now() + PIN_SETTLE_MS;
    for (;;) {
      const now = await this.foreground();
      if (now?.lock === 'pinned' && now.task === front.task) return front.task;
      if (Date.now() > end) throw new Error('Android did not pin the app.');
      await sleep(150);
    }
  }

  /** Ends the pinning; nothing happens when no task is pinned. */
  async unpin(): Promise<void> {
    await this.adb.shellOk(['am', 'task', 'lock', 'stop'], { timeoutMs: 10_000 });
    const end = Date.now() + PIN_SETTLE_MS;
    for (;;) {
      const now = await this.foreground();
      if (!now || now.lock === 'none' || now.lock === null) return;
      if (Date.now() > end) throw new Error('Android kept the app pinned.');
      await sleep(150);
    }
  }

  /** system_server's pid: a new one means Android restarted (a soft reboot ends every task). */
  async systemServer(): Promise<number | null> {
    const out = await this.adb.shell(['pidof', 'system_server'], { timeoutMs: 10_000 });
    const pid = Number(out.stdout.trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  async systemBars(): Promise<SystemBars | null> {
    const out = await this.adb.shell(['dumpsys', 'window', 'displays'], { timeoutMs: 10_000 });
    return parseSystemBars(out.stdout);
  }

  /** Carries out a repair the guard chose; 'repin' and 'lost' are the caller's. */
  async repair(action: GuardAction, androidUser: number, app: App): Promise<void> {
    switch (action.kind) {
      case 'back':
        await this.adb.shellOk(['input', 'keyevent', 'KEYCODE_BACK']);
        break;
      case 'stop':
        await this.adb.shellOk(['am', 'force-stop', '--user', String(action.user), action.pkg], { timeoutMs: 15_000 });
        break;
      case 'reopen':
        await this.adb.shellOk(['am', 'start', '--user', String(androidUser), '-n', APPS[app].launcher], { timeoutMs: 15_000 });
        break;
      default:
        break;
    }
  }
}
