import type { TranslateFn } from './i18n';

export interface ChoiceReplyOption {
  label: string;
  number: number;
  replyAliases?: string[] | undefined;
  exclusive?: true | undefined;
}

export type ChoiceReplyError =
  | { code: 'none_provided' }
  | { code: 'unrecognized' }
  | { code: 'ambiguous_label' }
  | { code: 'out_of_range'; choices: number[]; optionCount: number }
  | { code: 'exclusive_selection'; choice: number }
  | { code: 'min_selections'; count: number }
  | { code: 'max_selections'; count: number };

export type ChoiceReplyParseResult =
  | { ok: true; selections: number[] }
  | { ok: false; error: ChoiceReplyError };

export interface ChoiceReplyParseOptions {
  options: ChoiceReplyOption[];
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
}

/**
 * Parses one complete choice submission. A label or alias must match exactly.
 */
export function parseChoiceReply(
  input: string,
  options: ChoiceReplyParseOptions
): ChoiceReplyParseResult {
  const submitted = input.trim();
  if (!submitted) {
    return { ok: false, error: { code: 'none_provided' } };
  }

  const numericSelections = parseNumericSelections(submitted);
  if (numericSelections) {
    const outOfRange = numericSelections.filter((selection) => (
      selection < 1 || selection > options.options.length
    ));
    if (outOfRange.length > 0) {
      return {
        ok: false,
        error: {
          code: 'out_of_range',
          choices: outOfRange,
          optionCount: options.options.length
        }
      };
    }
    return validateSelectionCount(numericSelections, options);
  }

  const matchingOptions = (value: string) => options.options.filter((option) =>
    normalizeChoiceLabel(option.label) === normalizeChoiceLabel(value) || matchesChoiceReplyAlias(value, option));
  const labelMatches = matchingOptions(submitted);
  if (labelMatches.length > 1) {
    return { ok: false, error: { code: 'ambiguous_label' } };
  }
  if (labelMatches.length === 1) {
    return validateSelectionCount([labelMatches[0]!.number], options);
  }

  if ((options.maxSelections ?? options.options.length) > 1) {
    const parts = submitted.split(/\s*[,;+/&]\s*|\s+(?:and|e|y)\s+/iu);
    if (parts.length > 1) {
      const matches = parts.map(matchingOptions);
      if (matches.every((choices) => choices.length === 1)) {
        return validateSelectionCount([...new Set(matches.map((choices) => choices[0]!.number))], options);
      }
    }
  }
  return { ok: false, error: { code: 'unrecognized' } };
}

export function renderChoiceReplyError(error: ChoiceReplyError, t: TranslateFn): string {
  switch (error.code) {
    case 'none_provided':
      return t('core.flow.choice.noneProvided');
    case 'unrecognized':
      return t('core.flow.choice.unrecognized');
    case 'ambiguous_label':
      return t('core.flow.choice.ambiguousLabel');
    case 'out_of_range':
      return t('core.flow.choice.outOfRange', {
        choices: error.choices.join(', '),
        count: String(error.optionCount)
      });
    case 'exclusive_selection':
      return t('core.flow.choice.exclusiveSelection', {
        choice: String(error.choice)
      });
    case 'min_selections':
      return t('core.flow.choice.minSelections', { count: String(error.count) });
    case 'max_selections':
      return t('core.flow.choice.maxSelections', { count: String(error.count) });
  }
}

function parseNumericSelections(input: string): number[] | undefined {
  const token = String.raw`\d+[).]?`;
  const separator = String.raw`(?:\s*(?:[,;:/|\\+&]|\band\b|\be\b|\by\b)\s*|\s+)`;
  if (!new RegExp(String.raw`^\s*${token}(?:${separator}${token})*\s*$`, 'iu').test(input)) {
    return undefined;
  }
  const numbers = input.match(/\d+/g)?.map(Number) ?? [];
  return [...new Set(numbers)];
}

function validateSelectionCount(
  selections: number[],
  options: ChoiceReplyParseOptions
): ChoiceReplyParseResult {
  const exclusiveSelection = selections
    .map((selection) => options.options.find((option) => option.number === selection))
    .find((option) => option?.exclusive === true);
  if (exclusiveSelection) {
    if (selections.length === 1) {
      return { ok: true, selections };
    }
    return {
      ok: false,
      error: {
        code: 'exclusive_selection',
        choice: exclusiveSelection.number
      }
    };
  }
  const minSelections = options.minSelections ?? 1;
  const maxSelections = options.maxSelections
    ?? options.options.filter((option) => option.exclusive !== true).length;
  if (selections.length < minSelections) {
    return { ok: false, error: { code: 'min_selections', count: minSelections } };
  }
  if (selections.length > maxSelections) {
    return { ok: false, error: { code: 'max_selections', count: maxSelections } };
  }
  return { ok: true, selections };
}

export function matchesChoiceReplyAlias(input: string, option: Pick<ChoiceReplyOption, 'replyAliases'>): boolean {
  const normalized = normalizeChoiceLabel(input);
  return option.replyAliases?.some((alias) => normalizeChoiceLabel(alias) === normalized) ?? false;
}

function normalizeChoiceLabel(value: string): string {
  return value
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase();
}
