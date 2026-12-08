import type { CodeExpect } from '../../protocol/src';

/**
 * WhatsApp's verification SMS. WhatsApp and WhatsApp Business send the 6-digit code as "123-456"
 * (and again inside a link), from the alphanumeric sender "WhatsApp" or a short number, in the
 * phone's language:
 *   "<#> Your WhatsApp code: 123-456 … Don't share this code with others"
 *   "<#> O seu código do WhatsApp: 123-456 … Não partilhe este código"
 *   "<#> Tu código de WhatsApp Business: 123-456 …"
 * A message counts only when its sender or text names WhatsApp, so a carrier's balance or a date
 * is never read as a code.
 */
const WHATSAPP = /whats\s?app/i;
const DASHED = /(?<!\d)(\d{3})[-‐‑–  ](\d{3})(?!\d)/;
const KEYWORD_PLAIN = /(?:code|c[oó]digo|codice|kod|verification)\D{0,24}?(?<!\d)(\d{6})(?!\d)/i;

export function mentionsWhatsApp(sender: string, body: string): boolean {
  return WHATSAPP.test(sender) || WHATSAPP.test(body);
}

/** The 6-digit code of a WhatsApp verification SMS, or null. */
export function whatsAppCode(sender: string, body: string): string | null {
  if (!mentionsWhatsApp(sender, body)) return null;
  const dashed = DASHED.exec(body);
  if (dashed) return `${dashed[1]}${dashed[2]}`;
  const plain = KEYWORD_PLAIN.exec(body);
  return plain ? plain[1]! : null;
}

/** The text with every code-shaped run masked, for storing and showing a code SMS. */
export function maskCodes(body: string): string {
  return body.replace(/(?<!\d)\d{3}[-‐‑–  ]?\d{3}(?!\d)/g, '•••-•••');
}

export type MessageKind = 'whatsapp-code' | 'carrier' | 'other';

/** A carrier's own message: from one of its listed senders, or matching its pattern. */
export function isCarrierMessage(sender: string, body: string, senders: readonly string[], pattern: string | null): boolean {
  const from = sender.trim().toLowerCase();
  if (senders.some((s) => s.trim().toLowerCase() === from)) return true;
  if (!pattern) return false;
  try {
    return new RegExp(pattern, 'iu').test(body);
  } catch {
    return false;
  }
}

/** A code as an expectation found it: the code (separators removed) and the text with it masked. */
export interface CodeMatch {
  code: string;
  masked: string;
  preset: 'whatsapp' | null;
}

/** Without a pattern: 4 to 8 digits, optionally split once by a dash or a space, not inside a longer run. */
const DEFAULT_CODE = /(?<![\p{L}\p{N}])(?<code>\d{2,4}[-‐‑– ]\d{2,4}|\d{4,8})(?![\p{L}\p{N}])/du;
const SEPARATORS = /[\s\-‐‑–]/g;

function sameSender(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/^\+/, '').replace(/\s+/g, '');
  return norm(a) === norm(b);
}

/**
 * Whether an SMS carries the code an expectation waits for (protocol 2's `expect`, or a consumer's watch).
 * `preset: whatsapp` is whatsAppCode(). Otherwise the sender must be one of `senders` (when given) and the code is
 * the pattern's named group `code`, else its first group, else its match; the default pattern when none is given.
 */
export function matchCode(expect: CodeExpect, sender: string, body: string): CodeMatch | null {
  if (expect.preset === 'whatsapp') {
    const code = whatsAppCode(sender, body);
    return code ? { code, masked: maskCodes(body), preset: 'whatsapp' } : null;
  }
  if (expect.senders && !expect.senders.some((s) => sameSender(s, sender))) return null;
  let pattern: RegExp;
  try {
    pattern = expect.pattern ? new RegExp(expect.pattern, 'diu') : DEFAULT_CODE;
  } catch {
    return null;
  }
  const match = pattern.exec(body);
  if (!match) return null;
  const span = match.indices?.groups?.code ?? match.indices?.[1] ?? match.indices?.[0];
  if (!span) return null;
  const [start, end] = span;
  const code = body.slice(start, end).replace(SEPARATORS, '');
  if (!/^[A-Za-z0-9]{4,12}$/.test(code)) return null;
  return { code, masked: `${body.slice(0, start)}${'•'.repeat(end - start)}${body.slice(end)}`, preset: null };
}
