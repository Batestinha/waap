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
