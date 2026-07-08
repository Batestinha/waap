import type { TranslateFn } from '../../platform/i18n';

export type ChoiceCommand = 'all' | 'none' | 'back' | 'cancel';

export type ChoiceParseResult =
  | { ok: true; kind: 'selection'; selections: number[] }
  | { ok: true; kind: 'command'; command: ChoiceCommand }
  | { ok: false; kind: 'error'; errors: string[] };

export interface ChoiceParseOptions {
  optionCount: number;
  t: TranslateFn;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
}

export function parseNumberedChoices(input: string, options: ChoiceParseOptions): ChoiceParseResult {
  const normalized = input.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) {
    return { ok: false, kind: 'error', errors: [options.t('core.flow.choice.noneProvided')] };
  }

  const command = choiceCommand(normalized);
  if (command) {
    return { ok: true, kind: 'command', command };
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
    return {
      ok: false,
      kind: 'error',
      errors: [options.t('core.flow.choice.invalidTokens', { tokens: invalid.join(', ') })]
    };
  }

  const selections = [...new Set(tokens.map(Number))];
  const errors: string[] = [];
  const outOfRange = selections.filter((selection) => selection < 1 || selection > options.optionCount);
  if (outOfRange.length > 0) {
    errors.push(options.t('core.flow.choice.outOfRange', { choices: outOfRange.join(', ') }));
  }

  const minSelections = options.minSelections ?? 1;
  if (selections.length < minSelections) {
    errors.push(options.t('core.flow.choice.minSelections', { count: String(minSelections) }));
  }
  if (options.maxSelections !== undefined && selections.length > options.maxSelections) {
    errors.push(options.t('core.flow.choice.maxSelections', { count: String(options.maxSelections) }));
  }

  if (errors.length > 0) {
    return { ok: false, kind: 'error', errors };
  }

  return { ok: true, kind: 'selection', selections };
}

function choiceCommand(input: string): ChoiceCommand | undefined {
  if (input === 'all' || input === 'none' || input === 'back') {
    return input;
  }
  if (input === '/cancel' || input === '/stop') {
    return 'cancel';
  }
  return undefined;
}
