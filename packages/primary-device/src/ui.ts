import type { App } from '../../primary-device-protocol/src';
import { Adb, AdbError, shellQuote } from './adb';

export interface UiNode {
  id: string;
  text: string;
  desc: string;
  cls: string;
  pkg: string;
  enabled: boolean;
  clickable: boolean;
  editable: boolean;
  password: boolean;
  checkable: boolean;
  checked: boolean;
  depth: number;
  bounds: [number, number, number, number];
}

export type SelectorKind = 'id' | 'desc' | 'text';

export class UiError extends Error {
  constructor(message: string, readonly code: string = 'ui') {
    super(message);
  }
}

const HELPER_CLASS = 'de.topomare.primarydevice.UiHelper';
export const WHATSAPP = 'com.whatsapp';

/** One of the two WhatsApp apps: its package, the prefix of its view ids and its launcher activity. */
export interface AppSpec {
  app: App;
  pkg: string;
  ids: string;
  launcher: string;
  label: string;
}

export const APPS: Record<App, AppSpec> = {
  whatsapp: { app: 'whatsapp', pkg: WHATSAPP, ids: 'com.whatsapp:id/', launcher: 'com.whatsapp/.Main', label: 'WhatsApp' },
  // Business keeps WhatsApp's class names: its launcher is com.whatsapp.Main, not .Main of its own package (12-06).
  business: { app: 'business', pkg: 'com.whatsapp.w4b', ids: 'com.whatsapp.w4b:id/', launcher: 'com.whatsapp.w4b/com.whatsapp.Main', label: 'WhatsApp Business' }
};

/**
 * Screen access through the accessibility helper. Every step re-reads the screen: WhatsApp
 * animates between screens, and a snapshot taken mid-transition misses nodes or shows them
 * below the display. Nothing here retries an action that may have happened.
 */
export class Ui {
  private helperReady = false;

  constructor(
    private readonly adb: Adb,
    private readonly helperLocal: string,
    private readonly helperRemote: string,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  ) {}

  private async helper(): Promise<string> {
    if (!this.helperReady) {
      await this.adb.push(this.helperLocal, this.helperRemote);
      this.helperReady = true;
    }
    return this.helperRemote;
  }

  /** Forget the pushed helper, e.g. after Android restarted (`/data/local/tmp` survives, but be sure). */
  reset(): void {
    this.helperReady = false;
  }

  async snapshot(activeOnly = false): Promise<UiNode[]> {
    const remote = await this.helper();
    const result = await this.adb.shell([`CLASSPATH=${remote}`, 'app_process', '/', HELPER_CLASS, activeOnly ? 'snapshot-active' : 'snapshot'], { timeoutMs: 20_000 });
    const parsed = parseHelperLine(result.stdout);
    if (!parsed.ok) {
      if (parsed.error === 'failed' && /ClassNotFound|No such file/.test(parsed.message ?? '')) this.helperReady = false;
      throw new UiError(`Snapshot failed: ${parsed.message ?? parsed.error}`);
    }
    return (parsed.nodes as UiNode[]) ?? [];
  }

  /**
   * One accessibility action on the single node that matches. `stdin` carries text for `set`.
   * `done`: Android performed it. `refused`: the node exists but Android declined the action.
   * `no-match` / `ambiguous`: nothing, or more than one node, matched; nothing was done.
   */
  async act(pkg: string, kind: SelectorKind, value: string, action: 'inspect' | 'click' | 'set', stdin?: string, activeOnly = false): Promise<ActResult> {
    if (value.length > 200 || /[\n\r]/.test(value)) throw new UiError('Selector value is not usable.');
    if (!/^(\*|[a-z][a-z0-9_]*(\.[a-z0-9_]+)+)$/.test(pkg)) throw new UiError('Package is not usable.');
    if (stdin !== undefined && (stdin.length > 64 || /[\n\r]/.test(stdin))) throw new UiError('Text for a field must be one short line.');
    const remote = await this.helper();
    const result = await this.adb.shell(
      // adb runs this through the device's shell: quoted, '*' (any package) is not a file glob (12-06).
      [`CLASSPATH=${remote}`, 'app_process', '/', HELPER_CLASS, activeOnly ? 'act-active' : 'act', shellQuote(pkg), kind, shellQuote(value), action],
      { input: stdin === undefined ? '' : `${stdin}\n`, timeoutMs: 20_000 }
    );
    const parsed = parseHelperLine(result.stdout);
    if (!parsed.error) return parsed.ok === true ? 'done' : 'refused';
    if (parsed.error === 'no-match' || parsed.error === 'ambiguous') return parsed.error;
    if (parsed.error === 'not-clickable' || parsed.error === 'not-editable') return 'refused';
    throw new UiError(`${action} on ${kind} failed: ${parsed.message ?? parsed.error}`);
  }

  /** `act` that must succeed. */
  async actOk(pkg: string, kind: SelectorKind, value: string, action: 'click' | 'set', stdin?: string): Promise<void> {
    const outcome = await this.act(pkg, kind, value, action, stdin);
    if (outcome !== 'done') throw new UiError(`Could not ${action} ${kind} "${shortSelector(value)}": ${outcome}.`);
  }

  async key(key: string): Promise<void> {
    if (!/^KEYCODE_[A-Z0-9_]+$/.test(key)) throw new UiError('Invalid key code.');
    await this.adb.shellOk(['input', 'keyevent', key]);
  }

  async tap(node: UiNode): Promise<void> {
    const [x1, y1, x2, y2] = node.bounds;
    if (x2 <= x1 || y2 <= y1) throw new UiError('Node has no area to tap.');
    await this.adb.shellOk(['input', 'tap', String(Math.floor((x1 + x2) / 2)), String(Math.floor((y1 + y2) / 2))]);
  }

  /** Scrolls the screen's content up by about half a display (a finger moving from y1 to y2). */
  async swipe(x: number, y1: number, y2: number): Promise<void> {
    await this.adb.shellOk(['input', 'swipe', String(x), String(y1), String(x), String(y2), '400']);
  }

  async startApp(androidUser: number, app: AppSpec = APPS.whatsapp): Promise<void> {
    await this.adb.shellOk(['am', 'start', '--user', String(androidUser), '-n', app.launcher], { timeoutMs: 15_000 });
  }

  /** Stops the app's process. Started again, WhatsApp checks its registration with the server. */
  async stopApp(androidUser: number, app: AppSpec): Promise<void> {
    await this.adb.shellOk(['am', 'force-stop', '--user', String(androidUser), app.pkg], { timeoutMs: 15_000 });
  }

  /** Grants runtime permissions (names after `android.permission.`); one the app does not ask for is skipped. */
  async grant(androidUser: number, app: AppSpec, permissions: readonly string[]): Promise<void> {
    for (const permission of permissions) {
      await this.adb.shell(['pm', 'grant', '--user', String(androidUser), app.pkg, `android.permission.${permission}`], { timeoutMs: 15_000 })
        .catch(() => undefined);
    }
  }

  /** The resumed activity's Android user and component, e.g. `{ user: 10, component: 'com.whatsapp/.HomeActivity' }`. */
  async topActivity(): Promise<{ user: number; component: string } | null> {
    const out = await this.adb.shell(['dumpsys', 'activity', 'activities'], { timeoutMs: 15_000 });
    const match = /topResumedActivity=ActivityRecord\{\S+ u(\d+) (\S+)/.exec(out.stdout);
    return match && match[2] ? { user: Number(match[1]), component: match[2] } : null;
  }

  /** Android's lock screen: whether it shows and whether it asks for a PIN, pattern or password. Null: not reported. */
  async lockScreen(): Promise<LockScreen | null> {
    const out = await this.adb.shell(['dumpsys', 'window', 'policy'], { timeoutMs: 15_000 });
    return parseLockScreen(out.stdout);
  }

  /** Dismisses a lock screen that asks for nothing. Never call it on one that does: Android would ask for its PIN. */
  async dismissLockScreen(): Promise<void> {
    await this.adb.shellOk(['wm', 'dismiss-keyguard'], { timeoutMs: 15_000 });
  }

  /**
   * Re-reads the screen until `probe` returns a value or the deadline passes. Probes see the
   * whole snapshot; a snapshot that fails (screen changing) counts as "not yet".
   */
  async waitFor<T>(probe: (nodes: UiNode[]) => T | null | undefined | Promise<T | null | undefined>, timeoutMs: number, what: string, activeOnly = false): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown = null;
    for (;;) {
      let nodes: UiNode[] | undefined;
      try {
        nodes = await this.snapshot(activeOnly);
      } catch (error) {
        if (error instanceof AdbError) throw error;
        lastError = error;
      }
      if (nodes) {
        const value = await probe(nodes);
        if (value !== null && value !== undefined) return value;
      }
      if (Date.now() >= deadline) {
        throw new UiError(`Timed out waiting for ${what}${lastError ? ` (${(lastError as Error).message})` : ''}.`, 'timeout');
      }
      await this.sleep(700);
    }
  }

  pause(ms: number): Promise<void> {
    return this.sleep(ms);
  }
}

export type ActResult = 'done' | 'refused' | 'no-match' | 'ambiguous';

export interface LockScreen {
  showing: boolean;
  /** It asks for a PIN, pattern or password before it goes. */
  secure: boolean;
}

/** The keyguard's state from `dumpsys window policy` (its KeyguardServiceDelegate section). */
export function parseLockScreen(dump: string): LockScreen | null {
  const section = /^( *)KeyguardServiceDelegate\n((?:\1 +\S.*\n?)*)/m.exec(dump);
  if (!section) return null;
  const value = (name: string) => new RegExp(`^ *${name}=(true|false)$`, 'm').exec(section[2] ?? '')?.[1];
  const showing = value('showing');
  const secure = value('secure');
  return showing && secure ? { showing: showing === 'true', secure: secure === 'true' } : null;
}

function shortSelector(value: string): string {
  const tail = value.includes(':id/') ? value.split(':id/')[1] ?? value : value;
  return tail.length > 40 ? `${tail.slice(0, 40)}…` : tail;
}

function parseHelperLine(stdout: string): { ok: boolean; error?: string; message?: string; nodes?: unknown } {
  const line = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
  if (!line) return { ok: false, error: 'failed', message: 'The helper printed nothing.' };
  try {
    return JSON.parse(line) as { ok: boolean; error?: string; message?: string; nodes?: unknown };
  } catch {
    return { ok: false, error: 'failed', message: 'The helper printed something that is not JSON.' };
  }
}

export function byId(nodes: UiNode[], id: string): UiNode | undefined {
  return nodes.find((n) => n.id === id);
}

export function allById(nodes: UiNode[], id: string): UiNode[] {
  return nodes.filter((n) => n.id === id);
}

export function byText(nodes: UiNode[], text: string): UiNode | undefined {
  return nodes.find((n) => n.text === text);
}

export function byDesc(nodes: UiNode[], desc: string): UiNode | undefined {
  return nodes.find((n) => n.desc === desc);
}

/** True when the node lies inside the visible display (not mid-animation below or beside it). */
export function onScreen(node: UiNode, width = 720, height = 1600): boolean {
  const [x1, y1, x2, y2] = node.bounds;
  return x1 >= 0 && y1 >= 0 && x2 <= width && y2 <= height && x2 > x1 && y2 > y1;
}
