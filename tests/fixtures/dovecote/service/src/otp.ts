import type { CodeExpect } from '../../protocol/src';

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
}

/** Without a pattern: 4 to 8 digits, optionally split once by a dash or a space, not inside a longer run. */
const DEFAULT_CODE = /(?<![\p{L}\p{N}])(?<code>\d{2,4}[-‐‑– ]\d{2,4}|\d{4,8})(?![\p{L}\p{N}])/du;
const SEPARATORS = /[\s\-‐‑–]/g;

function sameSender(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/^\+/, '').replace(/\s+/g, '');
  return norm(a) === norm(b);
}

/**
 * Whether an SMS carries the code an expectation waits for (a lease's `expect`, or a consumer's watch). The sender must
 * be one of `senders` (when given) and the code is the pattern's named group `code`, else its first group, else its
 * match; the default pattern when none is given. The code is masked where it was found and wherever else it appears:
 * senders often repeat it inside a link.
 */
export function matchCode(expect: CodeExpect, sender: string, body: string): CodeMatch | null {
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
  return { code, masked: maskElsewhere(`${body.slice(0, start)}${'•'.repeat(end - start)}${body.slice(end)}`, code) };
}

/** Every other run of the code's characters, separators allowed between them, that is not part of a longer number. */
function maskElsewhere(text: string, code: string): string {
  const spread = [...code].join(`${SEPARATORS.source}?`);
  return text.replace(new RegExp(`(?<!\\p{N})${spread}(?!\\p{N})`, 'giu'), (run) => '•'.repeat(run.length));
}
