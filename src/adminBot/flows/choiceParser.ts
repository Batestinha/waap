export type ChoiceCommand = 'all' | 'none' | 'back' | 'cancel';

export type ChoiceParseResult =
  | { ok: true; kind: 'selection'; selections: number[] }
  | { ok: true; kind: 'command'; command: ChoiceCommand }
  | { ok: false; kind: 'error'; errors: string[] };

export interface ChoiceParseOptions {
  optionCount: number;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
}

export function parseNumberedChoices(input: string, options: ChoiceParseOptions): ChoiceParseResult {
  const normalized = input.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) {
    return { ok: false, kind: 'error', errors: ['No choice provided.'] };
  }

  if (isChoiceCommand(normalized)) {
    return { ok: true, kind: 'command', command: normalized };
  }

  const expandedRanges = normalized.replace(/\b(\d+)\s*-\s*(\d+)\b/g, (_match, startRaw: string, endRaw: string) => {
    const start = Number(startRaw);
    const end = Number(endRaw);
    if (start > end) {
      return `${start} ${end}`;
    }
    return Array.from({ length: end - start + 1 }, (_unused, index) => String(start + index)).join(' ');
  });

  const tokenText = expandedRanges
    .replace(/\band\b/g, ' ')
    .replace(/[,+./;|]/g, ' ')
    .replace(/\s*\+\s*/g, ' ');

  const tokens = tokenText.split(/\s+/).filter(Boolean);
  const invalid = tokens.filter((token) => !/^\d+$/.test(token));
  if (invalid.length > 0) {
    return { ok: false, kind: 'error', errors: [`Invalid choice token(s): ${invalid.join(', ')}.`] };
  }

  const selections = [...new Set(tokens.map(Number))];
  const errors: string[] = [];
  const outOfRange = selections.filter((selection) => selection < 1 || selection > options.optionCount);
  if (outOfRange.length > 0) {
    errors.push(`Out-of-range choice(s): ${outOfRange.join(', ')}.`);
  }

  const minSelections = options.minSelections ?? 1;
  if (selections.length < minSelections) {
    errors.push(`Select at least ${minSelections} option(s).`);
  }
  if (options.maxSelections !== undefined && selections.length > options.maxSelections) {
    errors.push(`Select at most ${options.maxSelections} option(s).`);
  }

  if (errors.length > 0) {
    return { ok: false, kind: 'error', errors };
  }

  return { ok: true, kind: 'selection', selections };
}

function isChoiceCommand(input: string): input is ChoiceCommand {
  return input === 'all' || input === 'none' || input === 'back' || input === 'cancel';
}
