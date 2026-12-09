import { execFile } from 'node:child_process';
import { sameIccid } from './store';

/**
 * The eSIM card (an eUICC such as the 9eSIM): its profiles, and switching between them. Driven by
 * lpac (https://github.com/estkme-group/lpac), whose APDUs reach the card through the modem: the QMI
 * backend by default (tested on the EC25 family), the AT backend (`AT+CCHO`/`AT+CGLA`) as the
 * alternative. lpac prints JSON lines; the last one, `{"type":"lpa", "payload":{code, message, data}}`,
 * is the result.
 *
 * A modem with an ordinary SIM instead (a caller's, COLUMBARIUM_APDU=none) gets `PhysicalSim`: the same interface,
 * one profile.
 */

export interface CardProfile {
  iccid: string;
  enabled: boolean;
  nickname: string | null;
  serviceProvider: string | null;
  name: string | null;
  /** operational, test or provisioning; only operational profiles hold numbers. */
  profileClass: string | null;
}

export interface CardInfo {
  eid: string | null;
  freeBytes: number | null;
}

export interface Euicc {
  info(): Promise<CardInfo>;
  list(): Promise<CardProfile[]>;
  /** Enables the profile; the card disables the one enabled before and asks the modem to refresh. */
  enable(iccid: string): Promise<void>;
  nickname(iccid: string, nickname: string): Promise<void>;
  remove(iccid: string): Promise<void>;
  download(activationCode: string, confirmationCode?: string): Promise<void>;
  /** Sends the card's pending notifications to the SM-DP+ servers and removes them; best effort. */
  processNotifications(): Promise<void>;
}

export class EuiccError extends Error {
  constructor(message: string, readonly code: number | null = null) {
    super(message);
    this.name = 'EuiccError';
  }
}

/**
 * An ordinary SIM in the modem's slot, for a modem with no eSIM card: one profile, always enabled, which nothing
 * switches, downloads or deletes. The service keeps its nickname. Its ICCID is the modem's to read, so the service
 * passes the reader in.
 */
export class PhysicalSim implements Euicc {
  constructor(private readonly readIccid: () => Promise<string | null>) {}

  async info(): Promise<CardInfo> {
    return { eid: null, freeBytes: null };
  }

  async list(): Promise<CardProfile[]> {
    const iccid = await this.readIccid();
    if (!iccid) throw new EuiccError('No SIM answers in the modem.');
    return [{ iccid, enabled: true, nickname: null, serviceProvider: null, name: null, profileClass: null }];
  }

  async enable(iccid: string): Promise<void> {
    const current = await this.readIccid();
    if (!current || !sameIccid(current, iccid)) throw new EuiccError('An ordinary SIM cannot be switched: change it in the modem.');
  }

  async nickname(): Promise<void> {
    // Kept by the service: an ordinary SIM has nowhere to store one.
  }

  async remove(): Promise<void> {
    throw new EuiccError('An ordinary SIM cannot be deleted: take it out of the modem.');
  }

  async download(): Promise<void> {
    throw new EuiccError('This modem holds an ordinary SIM, not an eSIM card: nothing can be downloaded to it.');
  }

  async processNotifications(): Promise<void> {
    // An ordinary SIM has no notifications to send.
  }
}

export interface LpacOptions {
  binary: string;
  /** `qmi` (default), `at` or another lpac APDU backend. */
  apdu: string;
  /** The modem's QMI device for the qmi backend, its AT port for the at backend. */
  device: string;
}

export class LpacEuicc implements Euicc {
  constructor(private readonly options: LpacOptions) {}

  private env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', LPAC_APDU: this.options.apdu, LPAC_HTTP: 'curl' };
    // lpac 2.3 names: LPAC_APDU_<BACKEND>_DEVICE (docs/ENVVARS.md).
    if (this.options.apdu === 'qmi') env.LPAC_APDU_QMI_DEVICE = this.options.device;
    if (this.options.apdu === 'at') env.LPAC_APDU_AT_DEVICE = this.options.device;
    if (this.options.apdu === 'mbim') env.LPAC_APDU_MBIM_DEVICE = this.options.device;
    return env;
  }

  /** Runs lpac and returns the result's data. Activation codes pass as arguments: lpac takes them no other way. */
  async run(args: string[], timeoutMs = 60_000): Promise<unknown> {
    const output = await new Promise<string>((resolve, reject) => {
      execFile(this.options.binary, args, { env: this.env(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        // lpac exits non-zero on failure but still prints its result line: prefer that.
        if (stdout && /"type"\s*:\s*"lpa"/.test(stdout)) return resolve(stdout);
        if (error) return reject(new EuiccError(`lpac ${args.slice(0, 2).join(' ')} failed: ${error.killed ? 'timed out' : error.message.split('\n')[0]}`));
        resolve(stdout);
      });
    });
    return lpacResult(output, args.slice(0, 2).join(' '));
  }

  async info(): Promise<CardInfo> {
    const data = (await this.run(['chip', 'info'], 30_000)) as Record<string, unknown> | null;
    return parseChipInfo(data);
  }

  async list(): Promise<CardProfile[]> {
    return parseProfileList(await this.run(['profile', 'list'], 30_000));
  }

  async enable(iccid: string): Promise<void> {
    await this.run(['profile', 'enable', iccidArgument(iccid), '1'], 60_000);
  }

  async nickname(iccid: string, nickname: string): Promise<void> {
    await this.run(['profile', 'nickname', iccidArgument(iccid), nickname.slice(0, 64)], 30_000);
  }

  async remove(iccid: string): Promise<void> {
    await this.run(['profile', 'delete', iccidArgument(iccid)], 60_000);
  }

  async download(activationCode: string, confirmationCode?: string): Promise<void> {
    await this.run(['profile', 'download', '-a', activationCode, ...(confirmationCode ? ['-c', confirmationCode] : [])], 300_000);
  }

  async processNotifications(): Promise<void> {
    await this.run(['notification', 'process', '-a', '-r'], 120_000);
  }
}

function iccidArgument(iccid: string): string {
  if (!/^\d{18,20}F?$/i.test(iccid)) throw new EuiccError('Not an ICCID.');
  return iccid;
}

/** The data of lpac's result line, or an error with its message. */
export function lpacResult(output: string, what: string): unknown {
  const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]!);
    } catch {
      continue;
    }
    const record = parsed as { type?: string; payload?: { code?: number; message?: string; data?: unknown } };
    if (record.type !== 'lpa' || !record.payload) continue;
    if (record.payload.code !== 0) {
      const detail = typeof record.payload.data === 'string' && record.payload.data ? `: ${record.payload.data}` : '';
      throw new EuiccError(`lpac ${what}: ${record.payload.message ?? 'failed'}${detail}`.slice(0, 300), record.payload.code ?? null);
    }
    return record.payload.data ?? null;
  }
  throw new EuiccError(`lpac ${what} printed no result.`);
}

export function parseProfileList(data: unknown): CardProfile[] {
  if (!Array.isArray(data)) throw new EuiccError('lpac profile list returned no list.');
  return data.flatMap((entry) => {
    const p = entry as Record<string, unknown>;
    const iccid = typeof p.iccid === 'string' ? p.iccid.replace(/[^0-9]/g, '') : '';
    if (iccid.length < 18) return [];
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
    return [{
      iccid,
      enabled: p.profileState === 'enabled' || p.profileState === 1,
      nickname: text(p.profileNickname),
      serviceProvider: text(p.serviceProviderName),
      name: text(p.profileName),
      profileClass: text(p.profileClass)
    }];
  });
}

export function parseChipInfo(data: Record<string, unknown> | null): CardInfo {
  if (!data) return { eid: null, freeBytes: null };
  const eid = typeof data.eidValue === 'string' ? data.eidValue : null;
  const info2 = (data.EuiccInfo2 ?? data.euiccInfo2) as Record<string, unknown> | undefined;
  const resource = (info2?.extCardResource ?? info2?.ext_card_resource) as Record<string, unknown> | undefined;
  const free = resource?.freeNonVolatileMemory ?? resource?.free_nvram;
  return { eid, freeBytes: typeof free === 'number' && free >= 0 ? free : null };
}
