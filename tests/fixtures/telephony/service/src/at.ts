import { execFile } from 'node:child_process';
import { closeSync, openSync, write } from 'node:fs';
import { ReadStream } from 'node:tty';

/**
 * The modem's AT port: one command at a time, and the unsolicited result codes (URCs) the modem
 * sends between and during commands. A URC is told from a response by its prefix: a line starting
 * with the running command's own response prefix belongs to the command, anything in URC_PREFIXES
 * otherwise is a URC.
 */

/** A byte stream to the modem. The serial port in production, a scripted fake in tests. */
export interface Port {
  write(data: string): void;
  onData(listener: (chunk: string) => void): void;
  onClose(listener: (error?: Error) => void): void;
  close(): void;
}

/** Lines the modem sends on its own. `+CPIN:` and `+CREG:` are also responses to their queries. */
const URC_PREFIXES = [
  '+CMTI:', '+CMT:', '+CDS:', '+CDSI:', 'RING', '+CRING:', '+CLIP:', '+CUSD:', '+CREG:', '+CEREG:', '+CGREG:',
  '+CPIN:', '+QIND:', '+QUSIM:', '+QSIMSTAT:', 'NO CARRIER', '+QPING:', '+QIURC:', 'RDY', '+CFUN:', '+CCWA:', '+CSSU:', '+CSSI:'
];
const FINAL_OK = /^OK$/;
const FINAL_ERROR = /^(ERROR|\+CME ERROR:.*|\+CMS ERROR:.*|NO CARRIER|BUSY|NO ANSWER|NO DIALTONE)$/;

export class AtError extends Error {
  constructor(readonly command: string, readonly result: string, readonly lines: string[]) {
    super(`${command.split('=')[0]} failed: ${result}`);
    this.name = 'AtError';
  }
}

export class AtTimeoutError extends Error {
  constructor(readonly command: string) {
    super(`${command.split('=')[0]} timed out`);
    this.name = 'AtTimeoutError';
  }
}

export interface CommandOptions {
  timeoutMs?: number;
  /**
   * Lines starting with this belong to the command even when they look like a URC. Default: the
   * command's own (`AT+CPIN?` → `+CPIN:`); null for commands whose answer comes as a URC (`AT+CUSD`).
   */
  responsePrefix?: string | null;
  /** Sent after the modem's "> " prompt, then Ctrl-Z (SMS submit). */
  payload?: string;
}

interface Pending {
  command: string;
  lines: string[];
  responsePrefix: string | null;
  payload?: string;
  resolve: (lines: string[]) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export type UrcListener = (line: string, next: () => Promise<string | null>) => void;

export class AtChannel {
  private buffer = '';
  private pending: Pending | null = null;
  private readonly queue: Array<() => void> = [];
  private readonly urcListeners: UrcListener[] = [];
  /** URCs whose data comes on the next line (+CMT, +CDS): the listener asks for it. */
  private nextLineWaiters: Array<(line: string | null) => void> = [];
  private closed = false;
  /** A +CUSD line whose quoted text continues on the next lines. */
  private partial: string | null = null;

  constructor(private readonly port: Port, private readonly defaultTimeoutMs = 10_000) {
    port.onData((chunk) => this.receive(chunk));
    port.onClose((error) => {
      this.closed = true;
      this.pending?.reject(error ?? new Error('The modem port closed.'));
      this.pending = null;
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onUrc(listener: UrcListener): void {
    this.urcListeners.push(listener);
  }

  /** Sends one command (without "\r") and resolves with its response lines, without the final OK. */
  command(command: string, options: CommandOptions = {}): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const start = () => {
        if (this.closed) {
          reject(new Error('The modem port is closed.'));
          this.next();
          return;
        }
        const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
        const timer = setTimeout(() => {
          if (this.pending?.timer !== timer) return;
          this.pending = null;
          if (options.payload !== undefined) this.port.write('\u001b');
          reject(new AtTimeoutError(command));
          this.next();
        }, timeoutMs);
        this.pending = {
          command,
          lines: [],
          responsePrefix: options.responsePrefix === undefined ? responsePrefixOf(command) : options.responsePrefix,
          ...(options.payload !== undefined ? { payload: options.payload } : {}),
          resolve: (lines) => {
            clearTimeout(timer);
            resolve(lines);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
          timer
        };
        this.port.write(`${command}\r`);
      };
      if (this.pending || this.queue.length) this.queue.push(start);
      else start();
    });
  }

  close(): void {
    this.port.close();
  }

  private next(): void {
    const start = this.queue.shift();
    if (start) start();
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    // The SMS submit prompt has no line end.
    if (this.pending?.payload !== undefined && /(^|\r\n)> ?$/.test(this.buffer)) {
      this.buffer = '';
      this.port.write(`${this.pending.payload}\u001a`);
      delete this.pending.payload;
      return;
    }
    let end: number;
    while ((end = this.buffer.search(/\r\n|\n|\r/)) >= 0) {
      const raw = this.buffer.slice(0, end);
      const separator = this.buffer.slice(end, end + 2) === '\r\n' ? 2 : 1;
      this.buffer = this.buffer.slice(end + separator);
      // A USSD reply may hold line breaks inside its quoted text: keep its lines together.
      if (this.partial !== null) {
        this.partial += `\n${raw}`;
        if (quotesBalanced(this.partial)) {
          const whole = this.partial;
          this.partial = null;
          this.line(whole.trim());
        }
        continue;
      }
      const line = raw.trim();
      if (line.startsWith('+CUSD:') && !quotesBalanced(line)) {
        this.partial = line;
        continue;
      }
      if (line) this.line(line);
    }
  }

  private line(line: string): void {
    const waiter = this.nextLineWaiters.shift();
    if (waiter) return waiter(line);
    const pending = this.pending;
    // Echo, in case ATE0 has not run yet.
    if (pending && line === pending.command) return;
    if (pending && pending.responsePrefix && line.startsWith(pending.responsePrefix)) {
      pending.lines.push(line);
      return;
    }
    if (pending && FINAL_OK.test(line)) {
      this.pending = null;
      pending.resolve(pending.lines);
      this.next();
      return;
    }
    // NO CARRIER ends a dial; between commands it is the end of a call (a URC).
    if (pending && FINAL_ERROR.test(line) && !(line === 'NO CARRIER' && !pending.command.startsWith('ATD'))) {
      this.pending = null;
      pending.reject(new AtError(pending.command, line, pending.lines));
      this.next();
      return;
    }
    if (URC_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      for (const listener of this.urcListeners) listener(line, () => this.nextLine());
      return;
    }
    if (pending) pending.lines.push(line);
  }

  private nextLine(): Promise<string | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.nextLineWaiters = this.nextLineWaiters.filter((w) => w !== waiter);
        resolve(null);
      }, 2_000);
      const waiter = (line: string | null) => {
        clearTimeout(timer);
        resolve(line);
      };
      this.nextLineWaiters.push(waiter);
    });
  }
}

function quotesBalanced(text: string): boolean {
  return (text.match(/"/g)?.length ?? 0) % 2 === 0;
}

/** `AT+CPIN?` → `+CPIN:`; `AT+QCCID` → `+QCCID:`; `ATI` and the like have none. */
export function responsePrefixOf(command: string): string | null {
  const match = /^AT([+$&#][A-Z0-9]+)/i.exec(command);
  return match ? `${match[1]!.toUpperCase()}:` : null;
}

/** Quotes a string argument for AT commands (IRA character set: no quotes inside). */
export function quote(value: string): string {
  if (/["\r\n\u001a\u001b]/.test(value)) throw new Error('The value cannot be sent as an AT string.');
  return `"${value}"`;
}

/**
 * The serial port of a USB modem (cdc-acm or the option driver: no baud rate to set). The terminal
 * goes raw via `stty` once, then a tty stream reads it; writes go straight to the descriptor.
 */
export async function openSerialPort(path: string): Promise<Port> {
  await new Promise<void>((resolve, reject) => {
    execFile('stty', ['-F', path, 'raw', '-echo', '-echoe', '-echok', '-ixon', '-ixoff', '-crtscts', 'clocal'], { timeout: 5_000 },
      (error) => (error ? reject(new Error(`The modem port could not be set up: ${error.message}`)) : resolve()));
  });
  const fd = openSync(path, 'r+');
  const stream = new ReadStream(fd);
  stream.setEncoding('latin1');
  const closeListeners: Array<(error?: Error) => void> = [];
  let closed = false;
  const finish = (error?: Error) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(error);
  };
  stream.on('error', (error) => finish(error));
  stream.on('close', () => finish());
  return {
    write(data) {
      if (closed) return;
      write(fd, Buffer.from(data, 'latin1'), (error) => {
        if (error) finish(error);
      });
    },
    onData(listener) {
      stream.on('data', (chunk) => listener(String(chunk)));
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    close() {
      stream.destroy();
      try {
        closeSync(fd);
      } catch {
        // Already closed with the stream.
      }
      finish();
    }
  };
}
