/**
 * SMS PDUs (3GPP TS 23.040) as the modem gives them in PDU mode (`AT+CMGF=0`): SMS-DELIVER decoding
 * for what arrives, and SMS-SUBMIT encoding for the retention SMS. Text mode is not used: its
 * character handling differs per firmware, and it loses the sender type and concatenation.
 *
 * Covered: the GSM 7-bit default alphabet and its extension table, 8-bit data, UCS-2 (UTF-16BE with
 * surrogates), user data headers with 8- and 16-bit concatenation references, alphanumeric senders
 * ("WhatsApp"), and the service centre timestamp. National language shift tables (UDH 0x24/0x25)
 * are not mapped: such text decodes with the default table, which keeps digits right.
 */

/** The GSM 7-bit default alphabet; 0x1B is the escape to the extension table. */
export const GSM7_DEFAULT =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXTENSION: Record<number, string> = {
  0x0a: '\f', 0x14: '^', 0x28: '{', 0x29: '}', 0x2f: '\\', 0x3c: '[', 0x3d: '~', 0x3e: ']', 0x40: '|', 0x65: '€'
};
const GSM7_REVERSE = new Map<string, number[]>([
  ...[...GSM7_DEFAULT].map((ch, i) => [ch, [i]] as [string, number[]]).filter(([ch]) => ch !== '\u001b'),
  ...Object.entries(GSM7_EXTENSION).map(([code, ch]) => [ch, [0x1b, Number(code)]] as [string, number[]])
]);

export type Alphabet = 'gsm7' | '8bit' | 'ucs2';
export type AddressType = 'international' | 'national' | 'alphanumeric' | 'other';

export interface Concat {
  ref: number;
  total: number;
  seq: number;
}

export interface DeliverPdu {
  kind: 'deliver';
  sender: string;
  senderType: AddressType;
  /** The service centre's timestamp, as an ISO instant, or null when it does not parse. */
  sentAt: string | null;
  alphabet: Alphabet;
  text: string;
  concat: Concat | null;
}

export interface OtherPdu {
  /** A status report or a PDU type this sidecar does not read. */
  kind: 'other';
  mti: number;
}

export class PduError extends Error {}

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}
  byte(): number {
    if (this.offset >= this.bytes.length) throw new PduError('The PDU ends early.');
    return this.bytes[this.offset++]!;
  }
  take(count: number): Buffer {
    if (this.offset + count > this.bytes.length) throw new PduError('The PDU ends early.');
    const out = this.bytes.subarray(this.offset, this.offset + count);
    this.offset += count;
    return out;
  }
  rest(): Buffer {
    return this.bytes.subarray(this.offset);
  }
}

export function alphabetOf(dcs: number): Alphabet {
  const group = dcs & 0xf0;
  if ((dcs & 0xc0) === 0x00 || (dcs & 0xc0) === 0x40) {
    const bits = (dcs >> 2) & 0x03;
    return bits === 1 ? '8bit' : bits === 2 ? 'ucs2' : 'gsm7';
  }
  if (group === 0xf0) return dcs & 0x04 ? '8bit' : 'gsm7';
  if (group === 0xe0) return 'ucs2';
  return 'gsm7';
}

/** Septets packed in octets, starting `skipBits` into the buffer. */
export function unpackSeptets(bytes: Buffer, count: number, skipBits = 0): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const bit = skipBits + i * 7;
    const index = bit >> 3;
    if (index >= bytes.length) break;
    const word = bytes[index]! | ((bytes[index + 1] ?? 0) << 8);
    out.push((word >> (bit & 7)) & 0x7f);
  }
  return out;
}

export function packSeptets(septets: number[]): Buffer {
  const out = Buffer.alloc(Math.ceil((septets.length * 7) / 8));
  septets.forEach((value, i) => {
    const bit = i * 7;
    const index = bit >> 3;
    const shift = bit & 7;
    out[index] = (out[index] ?? 0) | ((value << shift) & 0xff);
    if (shift > 1) out[index + 1] = (out[index + 1] ?? 0) | (value >> (8 - shift));
  });
  return out;
}

export function gsm7Text(septets: number[]): string {
  let text = '';
  for (let i = 0; i < septets.length; i++) {
    const code = septets[i]!;
    if (code === 0x1b && i + 1 < septets.length) {
      const next = septets[++i]!;
      text += GSM7_EXTENSION[next] ?? GSM7_DEFAULT[next] ?? '';
    } else if (code !== 0x1b) {
      text += GSM7_DEFAULT[code] ?? '';
    }
  }
  return text;
}

/** The text's septets, or null when a character is not in the GSM 7-bit alphabet. */
export function gsm7Septets(text: string): number[] | null {
  const out: number[] = [];
  for (const ch of text) {
    const codes = GSM7_REVERSE.get(ch);
    if (!codes) return null;
    out.push(...codes);
  }
  return out;
}

function ucs2Text(bytes: Buffer): string {
  const even = bytes.length - (bytes.length % 2);
  const swapped = Buffer.alloc(even);
  for (let i = 0; i < even; i += 2) {
    swapped[i] = bytes[i + 1]!;
    swapped[i + 1] = bytes[i]!;
  }
  return swapped.toString('utf16le');
}

function bcdDigits(bytes: Buffer, digits: number): string {
  let out = '';
  for (const byte of bytes) {
    for (const nibble of [byte & 0x0f, byte >> 4]) {
      if (out.length >= digits || nibble === 0x0f) continue;
      out += nibble <= 9 ? String(nibble) : '*#abc'[nibble - 10] ?? '';
    }
  }
  return out;
}

function swappedDecimal(byte: number): number {
  return (byte & 0x0f) * 10 + (byte >> 4);
}

/** The service centre timestamp: yy mm dd hh mm ss and the zone in quarter hours, swapped BCD. */
export function decodeTimestamp(bytes: Buffer): string | null {
  if (bytes.length !== 7) return null;
  const [yy, mo, dd, hh, mi, ss] = [...bytes.subarray(0, 6)].map(swappedDecimal) as [number, number, number, number, number, number];
  const zone = bytes[6]!;
  const quarters = (zone & 0x07) * 10 + (zone >> 4);
  const sign = zone & 0x08 ? -1 : 1;
  if (mo < 1 || mo > 12 || dd < 1 || dd > 31 || hh > 23 || mi > 59 || ss > 59) return null;
  const local = Date.UTC(2000 + yy, mo - 1, dd, hh, mi, ss);
  return new Date(local - sign * quarters * 15 * 60_000).toISOString();
}

function readAddress(reader: Reader): { address: string; type: AddressType } {
  const digits = reader.byte();
  const toa = reader.byte();
  const octets = Math.ceil(digits / 2);
  const value = reader.take(octets);
  const ton = (toa >> 4) & 0x07;
  if (ton === 0x05) {
    const septets = Math.floor((digits * 4) / 7);
    return { address: gsm7Text(unpackSeptets(value, septets)).trim(), type: 'alphanumeric' };
  }
  const address = bcdDigits(value, digits);
  return { address, type: ton === 0x01 ? 'international' : ton === 0x02 ? 'national' : 'other' };
}

function readHeader(header: Buffer): Concat | null {
  let concat: Concat | null = null;
  for (let i = 0; i + 1 < header.length;) {
    const iei = header[i]!;
    const length = header[i + 1]!;
    const data = header.subarray(i + 2, i + 2 + length);
    if (iei === 0x00 && length === 3) concat = { ref: data[0]!, total: data[1]!, seq: data[2]! };
    if (iei === 0x08 && length === 4) concat = { ref: (data[0]! << 8) | data[1]!, total: data[2]!, seq: data[3]! };
    i += 2 + length;
  }
  return concat && concat.total > 0 && concat.seq > 0 && concat.seq <= concat.total ? concat : null;
}

/** Decodes a PDU as `AT+CMGR`/`AT+CMGL` print it: hex, the service centre address first. */
export function decodePdu(hex: string): DeliverPdu | OtherPdu {
  const clean = hex.trim();
  if (!/^(?:[0-9a-f]{2})+$/i.test(clean)) throw new PduError('The PDU is not hex.');
  const reader = new Reader(Buffer.from(clean, 'hex'));
  const smscLength = reader.byte();
  reader.take(smscLength);
  const first = reader.byte();
  const mti = first & 0x03;
  if (mti !== 0x00) return { kind: 'other', mti };
  const udhi = Boolean(first & 0x40);
  const { address, type } = readAddress(reader);
  reader.byte(); // TP-PID
  const dcs = reader.byte();
  const sentAt = decodeTimestamp(reader.take(7));
  const udl = reader.byte();
  const ud = reader.rest();
  const alphabet = alphabetOf(dcs);
  let concat: Concat | null = null;
  let text: string;
  if (alphabet === 'gsm7') {
    let skipBits = 0;
    let septets = udl;
    if (udhi && ud.length) {
      const headerOctets = ud[0]! + 1;
      concat = readHeader(ud.subarray(1, headerOctets));
      skipBits = Math.ceil((headerOctets * 8) / 7) * 7;
      septets = udl - skipBits / 7;
    }
    text = gsm7Text(unpackSeptets(ud, Math.max(0, septets), skipBits));
  } else {
    let body = ud.subarray(0, udl);
    if (udhi && body.length) {
      const headerOctets = body[0]! + 1;
      concat = readHeader(body.subarray(1, headerOctets));
      body = body.subarray(headerOctets);
    }
    text = alphabet === 'ucs2' ? ucs2Text(body) : body.toString('latin1');
  }
  return { kind: 'deliver', sender: address, senderType: type, sentAt, alphabet, text, concat };
}

export interface SubmitPdu {
  /** Hex for `AT+CMGS`, starting with "00" (the modem's own service centre). */
  hex: string;
  /** The length `AT+CMGS=<n>` takes: octets after the service centre part. */
  tpduLength: number;
}

function swappedBcd(digits: string): Buffer {
  const padded = digits.length % 2 ? `${digits}F` : digits;
  const out = Buffer.alloc(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) out[i / 2] = parseInt(`${padded[i + 1]}${padded[i]}`, 16);
  return out;
}

/**
 * One SMS-SUBMIT to an international number (E.164 digits without "+"), valid 24 hours. Text that
 * fits the GSM alphabet goes as 7-bit (≤ 160 septets), anything else as UCS-2 (≤ 70 characters);
 * longer text is refused rather than split.
 */
export function encodeSubmit(number: string, text: string): SubmitPdu {
  if (!/^[1-9]\d{6,14}$/.test(number)) throw new PduError('The destination is not an E.164 number.');
  const septets = gsm7Septets(text);
  let dcs: number;
  let udl: number;
  let ud: Buffer;
  if (septets) {
    if (septets.length > 160) throw new PduError('The text is longer than one SMS.');
    dcs = 0x00;
    udl = septets.length;
    ud = packSeptets(septets);
  } else {
    const units = Buffer.from(text, 'utf16le');
    if (units.length > 140) throw new PduError('The text is longer than one SMS.');
    for (let i = 0; i < units.length; i += 2) [units[i], units[i + 1]] = [units[i + 1]!, units[i]!];
    dcs = 0x08;
    udl = units.length;
    ud = units;
  }
  const tpdu = Buffer.concat([
    Buffer.from([0x11, 0x00, number.length, 0x91]),
    swappedBcd(number),
    Buffer.from([0x00, dcs, 0xa7, udl]),
    ud
  ]);
  return { hex: `00${tpdu.toString('hex').toUpperCase()}`, tpduLength: tpdu.length };
}

/** Joins the parts of one concatenated SMS, in order; missing parts are left out. */
export function joinParts(parts: DeliverPdu[]): DeliverPdu {
  const ordered = [...parts].sort((a, b) => (a.concat?.seq ?? 0) - (b.concat?.seq ?? 0));
  const first = ordered[0];
  if (!first) throw new PduError('No parts to join.');
  return { ...first, text: ordered.map((part) => part.text).join(''), concat: null };
}

/** The key that groups the parts of one concatenated SMS. */
export function concatKey(pdu: DeliverPdu): string | null {
  return pdu.concat && pdu.concat.total > 1 ? `${pdu.sender}|${pdu.concat.ref}|${pdu.concat.total}` : null;
}
