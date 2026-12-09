import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodeExpect } from '../../protocol/src';
import type { Port } from '../src/at';
import { parseConsumers } from '../src/consumers';
import type { CardInfo, CardProfile, Euicc } from '../src/euicc';
import { packSeptets, gsm7Septets } from '../src/pdu';

/**
 * WhatsApp's verification code, as the host's consumers file has WABP watch for it (deploy/topomare/consumers.json),
 * and as WABP's registration leases expect it.
 */
export function whatsAppExpect(): CodeExpect {
  const file = JSON.parse(readFileSync(join(process.cwd(), 'deploy/topomare/consumers.json'), 'utf8'));
  return parseConsumers(file).find((c) => c.name === 'wabp')!.watch[0]!;
}

/** The card both fakes share: which profiles exist and which one is enabled. */
export class FakeCard implements Euicc {
  profiles: CardProfile[] = [];
  downloads: string[] = [];
  enables: string[] = [];
  notifications = 0;
  /** Set by the modem: what the card enabling a profile does to it. */
  onEnable: (iccid: string) => void = () => undefined;

  add(iccid: string, enabled = false, serviceProvider = 'Carrier'): void {
    this.profiles.push({ iccid, enabled, nickname: null, serviceProvider, name: serviceProvider, profileClass: 'operational' });
  }

  async info(): Promise<CardInfo> {
    return { eid: '89049032000000000000000000000001', freeBytes: 1_000_000 };
  }

  async list(): Promise<CardProfile[]> {
    return this.profiles.map((p) => ({ ...p }));
  }

  async enable(iccid: string): Promise<void> {
    this.enables.push(iccid);
    for (const p of this.profiles) p.enabled = p.iccid === iccid;
    this.onEnable(iccid);
  }

  async nickname(iccid: string, nickname: string): Promise<void> {
    const p = this.profiles.find((x) => x.iccid === iccid);
    if (p) p.nickname = nickname;
  }

  async remove(iccid: string): Promise<void> {
    this.profiles = this.profiles.filter((p) => p.iccid !== iccid);
  }

  async download(activationCode: string): Promise<void> {
    this.downloads.push(activationCode);
    const iccid = `8935101000000000${String(100 + this.profiles.length).padStart(3, '0')}`;
    this.add(iccid, false, 'Downloaded');
  }

  async processNotifications(): Promise<void> {
    this.notifications += 1;
  }
}

interface FakeCall {
  number: string;
  state: number;
  answerAt: number | null;
}

/**
 * A scripted modem behind the Port interface, Quectel's dialect or SIMCom's (`vendor`): SIM state follows the card, the network
 * registers the active profile, SMS sit in the modem's store, USSD replies come as URCs, and an
 * outgoing call is answered (or not) as the test sets.
 */
export class FakeModem implements Port {
  private listeners: Array<(chunk: string) => void> = [];
  private closeListeners: Array<(error?: Error) => void> = [];
  private input = '';
  private awaitingPayload = false;
  radio = true;
  activeIccid: string | null = null;
  registered = true;
  sms = new Map<number, string>();
  private nextIndex = 0;
  commands: string[] = [];
  sent: Array<{ length: number; pdu: string }> = [];
  /** Called with each SMS the modem sends (its SUBMIT PDU): a test may deliver it to another fake modem. */
  onSend: (pdu: string) => void = () => undefined;
  ussdReplies = new Map<string, string>();
  /** Seconds after dialing when the far end answers; null: never. */
  answerAfterMs: number | null = 0;
  call: FakeCall | null = null;
  dialed: string[] = [];
  /** ICCID as the modem prints it: an extra check digit, as real modems often do. */
  iccidSuffix = '';
  /** The SIM does not refresh on its own after a switch: only radio off/on brings it up. */
  needsRadioCycle = false;
  private pendingIccid: string | null = null;

  constructor(readonly card: FakeCard, readonly vendor: 'quectel' | 'simcom' = 'quectel') {
    card.onEnable = (iccid) => {
      if (this.needsRadioCycle) {
        this.activeIccid = null;
        this.pendingIccid = iccid;
      } else {
        this.activeIccid = iccid;
      }
    };
    this.activeIccid = card.profiles.find((p) => p.enabled)?.iccid ?? null;
  }

  // Port
  write(data: string): void {
    if (this.awaitingPayload) {
      this.input += data;
      const end = this.input.indexOf('\u001a');
      if (end >= 0) {
        const pdu = this.input.slice(0, end);
        this.input = this.input.slice(end + 1);
        this.awaitingPayload = false;
        this.sent.push({ length: this.pendingLength, pdu });
        this.reply(['+CMGS: 7', 'OK']);
        this.onSend(pdu);
      }
      return;
    }
    this.input += data;
    let end: number;
    while ((end = this.input.indexOf('\r')) >= 0) {
      const command = this.input.slice(0, end).trim();
      this.input = this.input.slice(end + 1);
      if (command) this.handle(command);
    }
  }

  onData(listener: (chunk: string) => void): void {
    this.listeners.push(listener);
  }

  onClose(listener: (error?: Error) => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    for (const l of this.closeListeners) l();
  }

  private emit(text: string): void {
    setImmediate(() => {
      for (const l of this.listeners) l(text);
    });
  }

  private reply(lines: string[]): void {
    this.emit(lines.map((l) => `\r\n${l}\r\n`).join(''));
  }

  urc(line: string): void {
    this.emit(`\r\n${line}\r\n`);
  }

  /** An SMS reaches the active profile: stored, then +CMTI. */
  deliver(pdu: string): void {
    const index = this.nextIndex++;
    this.sms.set(index, pdu);
    this.urc(`+CMTI: "ME",${index}`);
  }

  private pendingLength = 0;

  private simReady(): boolean {
    return this.radio && this.activeIccid !== null;
  }

  private handle(command: string): void {
    this.commands.push(command);
    const ok = (lines: string[] = []) => this.reply([...lines, 'OK']);
    const simcom = this.vendor === 'simcom';
    if (/^(ATE0|AT\+CMEE=2|AT\+CMGF=0|AT\+CSCS=.*|AT\+CPMS=.*|AT\+CNMI=.*|AT\+CLIP=1|AT\+CREG=1|AT\+CEREG=1)$/.test(command)) return ok();
    if (/^(AT\+QCFG=.*|AT\+QURCCFG=.*)$/.test(command)) return simcom ? this.reply(['ERROR']) : ok();
    if (command === 'ATI') {
      return ok(simcom
        ? ['Manufacturer: SIMCOM INCORPORATED', 'Model: A7670E-FASE', 'Revision: A7670M7_V1.11.1', 'IMEI: 860000000000000']
        : ['Quectel', 'EG25', 'Revision: EG25GGBR07A08M2G']);
    }
    if (command === 'AT+CPIN?') return this.simReady() ? ok(['+CPIN: READY']) : this.reply(['+CME ERROR: 10']);
    if (command === (simcom ? 'AT+CICCID' : 'AT+QCCID')) {
      return this.simReady() ? ok([`${simcom ? '+ICCID' : '+QCCID'}: ${this.activeIccid}${this.iccidSuffix}`]) : this.reply(['+CME ERROR: 10']);
    }
    if (command === 'AT+CREG?') return ok([`+CREG: 1,${this.simReady() && this.registered ? 1 : 0}`]);
    if (command === 'AT+CEREG?') return ok([`+CEREG: 1,${this.simReady() && this.registered ? 1 : 2}`]);
    if (command === 'AT+COPS?') return ok([this.simReady() && this.registered ? '+COPS: 0,0,"MEO",7' : '+COPS: 0']);
    if (command === 'AT+CSQ') return ok(['+CSQ: 20,99']);
    if (command === 'AT+CFUN=0') {
      this.radio = false;
      return ok();
    }
    if (command === 'AT+CFUN=1') {
      this.radio = true;
      if (this.pendingIccid) {
        this.activeIccid = this.pendingIccid;
        this.pendingIccid = null;
      }
      return ok();
    }
    if (command === 'AT+CMGL=4') {
      return ok([...this.sms.entries()].flatMap(([index, pdu]) => [`+CMGL: ${index},0,,${pdu.length / 2 - 1}`, pdu]));
    }
    const del = /^AT\+CMGD=(\d+)$/.exec(command);
    if (del) {
      this.sms.delete(Number(del[1]));
      return ok();
    }
    const cmgs = /^AT\+CMGS=(\d+)$/.exec(command);
    if (cmgs) {
      this.pendingLength = Number(cmgs[1]);
      this.awaitingPayload = true;
      this.emit('\r\n> ');
      return;
    }
    const cusd = /^AT\+CUSD=1,"([^"]+)",15$/.exec(command);
    if (cusd) {
      ok();
      const reply = this.ussdReplies.get(cusd[1]!);
      setTimeout(() => this.urc(reply === undefined ? '+CUSD: 4' : `+CUSD: 0,"${reply}",15`), 5);
      return;
    }
    if (command === 'AT+CUSD=2') return ok();
    const atd = /^ATD\+(\d+);$/.exec(command);
    if (atd) {
      this.dialed.push(atd[1]!);
      this.call = { number: atd[1]!, state: 2, answerAt: this.answerAfterMs === null ? null : Date.now() + this.answerAfterMs };
      return ok();
    }
    if (command === 'AT+CLCC') {
      const call = this.call;
      if (call && call.answerAt !== null && Date.now() >= call.answerAt) call.state = 0;
      return ok(call ? [`+CLCC: 1,0,${call.state},0,0,"${call.number}",145`] : []);
    }
    if (command === 'AT+CHUP' || command === 'ATH') {
      this.call = null;
      return ok();
    }
    this.reply(['ERROR']);
  }
}

/** Packs GSM text into an SMS-DELIVER PDU (test builder; the decoder is what is tested). */
export function deliverPdu(options: { sender: string; text: string; alphanumeric?: boolean; sentAt?: Date; ucs2?: boolean; concat?: { ref: number; total: number; seq: number } }): string {
  const parts: string[] = ['00'];
  const first = options.concat ? 0x44 : 0x04;
  parts.push(hex(first));
  if (options.alphanumeric) {
    const septets = gsm7Septets(options.sender)!;
    const packed = packSeptets(septets);
    parts.push(hex(Math.ceil((septets.length * 7) / 4)), 'D0', packed.toString('hex'));
  } else {
    const digits = options.sender;
    const padded = digits.length % 2 ? `${digits}F` : digits;
    let bcd = '';
    for (let i = 0; i < padded.length; i += 2) bcd += `${padded[i + 1]}${padded[i]}`;
    parts.push(hex(digits.length), '91', bcd);
  }
  parts.push('00', options.ucs2 ? '08' : '00', timestamp(options.sentAt ?? new Date()));
  const udh = options.concat ? Buffer.from([5, 0, 3, options.concat.ref, options.concat.total, options.concat.seq]) : null;
  if (options.ucs2) {
    const text = Buffer.from(options.text, 'utf16le');
    for (let i = 0; i < text.length; i += 2) [text[i], text[i + 1]] = [text[i + 1]!, text[i]!];
    const ud = udh ? Buffer.concat([udh, text]) : text;
    parts.push(hex(ud.length), ud.toString('hex'));
  } else {
    const septets = gsm7Septets(options.text)!;
    if (udh) {
      // The header takes 6 octets = 48 bits; the text starts at the next septet boundary (bit 49).
      const fill = 7 - ((udh.length * 8) % 7);
      const bits: number[] = [];
      for (const byte of udh) for (let b = 0; b < 8; b++) bits.push((byte >> b) & 1);
      for (let f = 0; f < fill % 7; f++) bits.push(0);
      for (const s of septets) for (let b = 0; b < 7; b++) bits.push((s >> b) & 1);
      const bytes = Buffer.alloc(Math.ceil(bits.length / 8));
      bits.forEach((bit, i) => (bytes[i >> 3] = (bytes[i >> 3] ?? 0) | (bit << (i & 7))));
      parts.push(hex(Math.ceil((udh.length * 8) / 7) + septets.length), bytes.toString('hex'));
    } else {
      parts.push(hex(septets.length), packSeptets(septets).toString('hex'));
    }
  }
  return parts.join('').toUpperCase();
}

function hex(n: number): string {
  return n.toString(16).padStart(2, '0');
}

function timestamp(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const fields = [date.getUTCFullYear() % 100, date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()];
  return fields.map((n) => { const s = two(n); return `${s[1]}${s[0]}`; }).join('') + '00';
}
