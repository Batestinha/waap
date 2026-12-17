import { spawn } from 'node:child_process';

export interface AdbOptions {
  /** The adb binary. */
  binary: string;
  /** `host:port` of the device's adbd. */
  serial: string;
  /** Holds the persistent `adbkey`/`adbkey.pub` this device trusts. */
  androidHome: string;
  /** The adb server's private socket, so no other adb server on the machine is used. */
  serverSocket: string;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class AdbError extends Error {
  constructor(message: string, readonly result?: RunResult) {
    super(message);
  }
}

/**
 * A minimal adb client. Every call has a hard deadline. Text that must stay private (codes,
 * numbers) goes over stdin, never into an argument: arguments show up in process listings.
 */
export class Adb {
  constructor(private readonly options: AdbOptions) {}

  get serial(): string {
    return this.options.serial;
  }

  private env(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: this.options.androidHome,
      ANDROID_USER_HOME: this.options.androidHome,
      ADB_VENDOR_KEYS: `${this.options.androidHome}/adbkey`,
      ADB_SERVER_SOCKET: `localfilesystem:${this.options.serverSocket}`,
      ADB_MDNS_AUTO_CONNECT: '0'
    };
  }

  run(args: string[], options: { input?: string; timeoutMs?: number } = {}): Promise<RunResult> {
    const timeoutMs = options.timeoutMs ?? 20_000;
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.binary, args, { env: this.env(), stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(new AdbError(`adb ${args[0] === '-s' ? args[2] : args[0]} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (stdout.length < 8 * 1024 * 1024) stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        if (stderr.length < 64 * 1024) stderr += chunk;
      });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new AdbError(`adb could not start: ${error.message}`));
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.input ?? '');
    });
  }

  /** Connects when needed and reports whether the device answers and trusts our key. */
  async ensureConnected(): Promise<'device' | 'unauthorized' | 'offline'> {
    const state = await this.state();
    if (state === 'device' || state === 'unauthorized') return state;
    await this.run(['connect', this.options.serial], { timeoutMs: 10_000 }).catch(() => undefined);
    return this.state();
  }

  private async state(): Promise<'device' | 'unauthorized' | 'offline'> {
    const result = await this.run(['-s', this.options.serial, 'get-state'], { timeoutMs: 8_000 }).catch(() => null);
    const text = `${result?.stdout ?? ''} ${result?.stderr ?? ''}`;
    if (result?.code === 0 && /\bdevice\b/.test(result.stdout)) return 'device';
    if (/unauthorized/.test(text)) return 'unauthorized';
    return 'offline';
  }

  /** `adb shell -T <args>`; arguments are joined by adb, so callers quote anything that needs it. */
  async shell(args: string[], options: { input?: string; timeoutMs?: number } = {}): Promise<RunResult> {
    return this.run(['-s', this.options.serial, 'shell', '-T', ...args], options);
  }

  async shellOk(args: string[], options: { input?: string; timeoutMs?: number } = {}): Promise<string> {
    const result = await this.shell(args, options);
    if (result.code !== 0) {
      throw new AdbError(`adb shell ${args[0]} exited ${result.code}: ${result.stderr.trim().slice(0, 200)}`, result);
    }
    return result.stdout;
  }

  binaryShell(args: string[], signal: AbortSignal, timeoutMs: number) {
    signal.throwIfAborted();
    const child = spawn(this.options.binary, ['-s', this.options.serial, 'shell', '-T', ...args], {
      env: this.env(), stdio: ['pipe', 'pipe', 'pipe']
    });
    let failed = false;
    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, timeoutMs);
    child.stderr.on('data', () => { failed = true; });
    child.stdin.on('error', () => undefined);
    child.stdout.on('error', () => undefined);
    const done = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => {
        if (code === 0 && !failed && !signal.aborted) resolve();
        else reject(new AdbError('Android file stream failed.'));
      });
    }).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    });
    return { stdin: child.stdin, stdout: child.stdout, done, stop };
  }

  async push(local: string, remote: string): Promise<void> {
    const result = await this.run(['-s', this.options.serial, 'push', local, remote], { timeoutMs: 30_000 });
    if (result.code !== 0) throw new AdbError(`adb push failed: ${result.stderr.trim().slice(0, 200)}`, result);
  }
}

/** Single-quote a value for the device shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
