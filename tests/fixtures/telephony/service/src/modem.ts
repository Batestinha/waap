import type { Network } from '../../protocol/src';
import { AtChannel, AtError, quote } from './at';
import { alphabetOf, encodeSubmit } from './pdu';

/**
 * What the sidecar asks of the modem, as AT commands. The 3GPP ones are standard; a few differ by maker, chosen
 * by what `ATI` says: Quectel (the EG25-G, which holds the eSIM card) and SIMCom (the A76XX, an ordinary SIM in a
 * caller's modem). Reading the ICCID: `AT+QCCID` or `AT+CICCID`. The data ping (`QPING`) is Quectel's only.
 * Never `AT+CFUN=1,1`: that resets the module, which leaves and re-enters USB, and the container
 * loses its device nodes. Radio off and on (`AT+CFUN=0`/`1`) re-reads the SIM without that.
 */

export type SimState = 'ready' | 'pin' | 'puk' | 'absent' | 'busy' | 'unknown';

export interface StoredSms {
  index: number;
  pdu: string;
}

export interface ActiveCall {
  id: number;
  outgoing: boolean;
  /** 0 active, 1 held, 2 dialing, 3 alerting, 4 incoming, 5 waiting. */
  state: number;
  number: string | null;
}

export type ModemVendor = 'quectel' | 'simcom' | 'unknown';

export interface ModemInfo {
  model: string | null;
  firmware: string | null;
  vendor: ModemVendor;
}

/** Reads `ATI`: Quectel prints its name, model and `Revision:`; SIMCom prints `Manufacturer:`, `Model:`, `Revision:`. */
export function parseModemInfo(lines: string[]): ModemInfo {
  const field = (name: string) => lines.find((l) => l.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim() || null;
  const text = lines.join(' ');
  const vendor: ModemVendor = /quectel/i.test(text) ? 'quectel' : /simcom/i.test(text) ? 'simcom' : 'unknown';
  const model = field('model') ?? lines.find((l) => /^(EG|EC|EM|RM|BG|A76|SIM7)/i.test(l)) ?? lines[1] ?? null;
  return { model, firmware: field('revision'), vendor };
}

export class Modem {
  private ussdWaiter: ((text: string | null, dcs: number | null, more: boolean) => void) | null = null;
  private pingWaiter: ((line: string) => void) | null = null;
  /** Set by `info()`; until then commands that differ by maker try Quectel's first. */
  vendor: ModemVendor = 'unknown';

  constructor(readonly at: AtChannel) {
    at.onUrc((line) => {
      if (line.startsWith('+CUSD:') && this.ussdWaiter) {
        const parsed = parseCusd(line);
        const waiter = this.ussdWaiter;
        this.ussdWaiter = null;
        waiter(parsed.text, parsed.dcs, parsed.mode === 1);
      }
      if (line.startsWith('+QPING:') && this.pingWaiter) this.pingWaiter(line);
    });
  }

  /** Puts the modem in the state the sidecar expects. Optional settings may fail on some firmware. */
  async init(): Promise<void> {
    await this.at.command('ATE0');
    for (const command of ['AT+CMEE=2', 'AT+CMGF=0', 'AT+CSCS="IRA"', 'AT+CPMS="ME","ME","ME"', 'AT+CNMI=2,1,0,0,0', 'AT+CLIP=1']) {
      await this.at.command(command);
    }
    for (const optional of ['AT+CREG=1', 'AT+CEREG=1', 'AT+QCFG="nwscanmode",0,1', 'AT+QURCCFG="urcport","usbat"']) {
      await this.at.command(optional).catch(() => undefined);
    }
  }

  async info(): Promise<ModemInfo> {
    const info = parseModemInfo(await this.at.command('ATI'));
    this.vendor = info.vendor;
    return info;
  }

  async simState(): Promise<SimState> {
    try {
      const line = (await this.at.command('AT+CPIN?', { timeoutMs: 5_000 }))[0] ?? '';
      if (/READY/.test(line)) return 'ready';
      if (/SIM PIN/.test(line)) return 'pin';
      if (/SIM PUK/.test(line)) return 'puk';
      return 'unknown';
    } catch (error) {
      if (error instanceof AtError && /not inserted|\b10\b/i.test(error.result)) return 'absent';
      if (error instanceof AtError && /busy|\b14\b/i.test(error.result)) return 'busy';
      return 'unknown';
    }
  }

  /** The active profile's ICCID as the modem reads it (digits only, padding removed). */
  async iccid(): Promise<string | null> {
    // SIMCom answers AT+CICCID with +ICCID:, and AT+QCCID with ERROR.
    const commands = this.vendor === 'simcom'
      ? [['AT+CICCID', '+ICCID:']]
      : this.vendor === 'quectel' ? [['AT+QCCID', '+QCCID:']] : [['AT+QCCID', '+QCCID:'], ['AT+CICCID', '+ICCID:']];
    for (const [command, prefix] of commands) {
      const lines = await this.at.command(command!, { timeoutMs: 5_000, responsePrefix: prefix! }).catch(() => [] as string[]);
      const digits = (lines[0] ?? '').replace(/^\+[A-Z]*CCID:\s*/i, '').replace(/[^0-9]/g, '');
      if (digits.length >= 18) return digits;
    }
    return null;
  }

  async network(): Promise<Network> {
    const read = async (command: string) => (await this.at.command(command, { timeoutMs: 5_000 }).catch(() => [] as string[]))[0] ?? '';
    const stats = [await read('AT+CREG?'), await read('AT+CEREG?')]
      .map((line) => /^\+C[E]?REG:\s*\d+,(\d+)/.exec(line)?.[1])
      .filter((stat): stat is string => stat !== undefined)
      .map(Number);
    const registered = stats.some((stat) => stat === 1 || stat === 5);
    const roaming = !stats.includes(1) && stats.includes(5);
    const cops = /^\+COPS:\s*\d+(?:,\d+,"([^"]*)"(?:,(\d+))?)?/.exec(await read('AT+COPS?'));
    const act = cops?.[2] === undefined ? null : Number(cops[2]);
    const rat = act === null || !registered ? null : act === 7 || act === 9 ? 'lte' : act === 0 || act === 1 || act === 3 ? 'gsm' : 'umts';
    const csq = /^\+CSQ:\s*(\d+),/.exec(await read('AT+CSQ'));
    const rssi = csq ? Number(csq[1]) : 99;
    return {
      registered,
      roaming,
      rat,
      operator: registered ? (cops?.[1]?.trim() || null) : null,
      signal: rssi >= 0 && rssi <= 31 ? Math.round((rssi / 31) * 100) : null
    };
  }

  async setRadio(on: boolean): Promise<void> {
    await this.at.command(on ? 'AT+CFUN=1' : 'AT+CFUN=0', { timeoutMs: 20_000 });
  }

  /** Every SMS in the modem's store, read or not. */
  async storedSms(): Promise<StoredSms[]> {
    const lines = await this.at.command('AT+CMGL=4', { timeoutMs: 20_000 });
    const out: StoredSms[] = [];
    for (let i = 0; i < lines.length; i++) {
      const header = /^\+CMGL:\s*(\d+),/.exec(lines[i]!);
      const pdu = lines[i + 1];
      if (header && pdu && /^[0-9A-F]+$/i.test(pdu)) {
        out.push({ index: Number(header[1]), pdu });
        i++;
      }
    }
    return out;
  }

  async deleteSms(index: number): Promise<void> {
    await this.at.command(`AT+CMGD=${index}`, { timeoutMs: 10_000 });
  }

  /** Sends one SMS; resolves with the network's message reference. */
  async sendSms(number: string, text: string): Promise<number> {
    const pdu = encodeSubmit(number, text);
    const lines = await this.at.command(`AT+CMGS=${pdu.tpduLength}`, { timeoutMs: 60_000, payload: pdu.hex });
    return Number(/^\+CMGS:\s*(\d+)/.exec(lines[0] ?? '')?.[1] ?? -1);
  }

  /** One USSD request; resolves with the network's reply, or null when none came in time. */
  async ussd(code: string, timeoutMs = 30_000): Promise<string | null> {
    if (this.ussdWaiter) throw new Error('A USSD request is already running.');
    const reply = new Promise<{ text: string | null; dcs: number | null; more: boolean }>((resolve) => {
      const timer = setTimeout(() => {
        this.ussdWaiter = null;
        resolve({ text: null, dcs: null, more: false });
      }, timeoutMs);
      this.ussdWaiter = (text, dcs, more) => {
        clearTimeout(timer);
        resolve({ text, dcs, more });
      };
    });
    try {
      await this.at.command(`AT+CUSD=1,${quote(code)},15`, { timeoutMs: 15_000, responsePrefix: null });
    } catch (error) {
      this.ussdWaiter = null;
      throw error;
    }
    const result = await reply;
    // A menu that waits for an answer: close it, so the next request starts clean.
    if (result.more) await this.at.command('AT+CUSD=2', { timeoutMs: 5_000, responsePrefix: null }).catch(() => undefined);
    return result.text === null ? null : decodeUssd(result.text, result.dcs);
  }

  async dial(number: string): Promise<void> {
    if (!/^[1-9]\d{6,14}$/.test(number)) throw new Error('The number to call is not an E.164 number.');
    await this.at.command(`ATD+${number};`, { timeoutMs: 30_000, responsePrefix: null });
  }

  async hangUp(): Promise<void> {
    await this.at.command('AT+CHUP', { timeoutMs: 10_000 }).catch(() => this.at.command('ATH', { timeoutMs: 10_000 }));
  }

  async calls(): Promise<ActiveCall[]> {
    const lines = await this.at.command('AT+CLCC', { timeoutMs: 5_000 });
    return lines.flatMap((line) => {
      const m = /^\+CLCC:\s*(\d+),(\d),(\d),(\d),\d(?:,"([^"]*)")?/.exec(line);
      if (!m || m[4] !== '0') return [];
      return [{ id: Number(m[1]), outgoing: m[2] === '0', state: Number(m[3]), number: m[5]?.replace(/\D/g, '') || null }];
    });
  }

  /**
   * A few pings through the modem's own IP stack, on its own data context: the host's network and
   * routes are never touched. Resolves true when any reply came.
   */
  async ping(apn: string, host: string): Promise<boolean> {
    if (this.vendor !== 'quectel') throw new Error(`The data event needs a Quectel modem; this one is ${this.vendor === 'simcom' ? 'SIMCom' : 'unknown'}.`);
    await this.at.command(`AT+QICSGP=1,1,${quote(apn)},"","",1`, { timeoutMs: 10_000 });
    await this.at.command('AT+QIACT=1', { timeoutMs: 150_000 });
    try {
      const summary = new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          this.pingWaiter = null;
          resolve(null);
        }, 60_000);
        this.pingWaiter = (line) => {
          // The summary line: +QPING: <result>,<sent>,<rcvd>,<lost>,<min>,<max>,<avg>
          const m = /^\+QPING:\s*(\d+),(\d+),(\d+),(\d+)/.exec(line);
          if (m) {
            clearTimeout(timer);
            this.pingWaiter = null;
            resolve(line);
          }
        };
      });
      await this.at.command(`AT+QPING=1,${quote(host)},10,3`, { timeoutMs: 15_000, responsePrefix: null });
      const line = await summary;
      const m = line ? /^\+QPING:\s*(\d+),(\d+),(\d+)/.exec(line) : null;
      return Boolean(m && m[1] === '0' && Number(m[3]) > 0);
    } finally {
      await this.at.command('AT+QIDEACT=1', { timeoutMs: 40_000 }).catch(() => undefined);
    }
  }
}

export function parseCusd(line: string): { mode: number; text: string | null; dcs: number | null } {
  const m = /^\+CUSD:\s*(\d)(?:,"([\s\S]*)"(?:,(\d+))?)?\s*$/.exec(line);
  if (!m) return { mode: 2, text: null, dcs: null };
  return { mode: Number(m[1]), text: m[2] ?? null, dcs: m[3] === undefined ? null : Number(m[3]) };
}

/** USSD text arrives as plain IRA, or as hex UCS-2 when the network coded it so. */
export function decodeUssd(text: string, dcs: number | null): string {
  if (dcs !== null && alphabetOf(dcs) === 'ucs2' && /^(?:[0-9A-F]{4})+$/i.test(text)) {
    const bytes = Buffer.from(text, 'hex');
    for (let i = 0; i < bytes.length; i += 2) [bytes[i], bytes[i + 1]] = [bytes[i + 1]!, bytes[i]!];
    return bytes.toString('utf16le');
  }
  return text;
}
