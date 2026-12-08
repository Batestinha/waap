import { TransportDeliveryError } from './transport-errors';
import { WHATSAPP_TEXT_SURFACES } from './text-surfaces';
import type { PollCharacterLimits, PollContentValidation } from './transport';

export const WHATSAPP_POLL_MIN_OPTIONS = 2;
export const WHATSAPP_POLL_MAX_OPTIONS = 12;
export const WHATSAPP_POLL_MAX_TITLE_CODEPOINTS = WHATSAPP_TEXT_SURFACES['poll-question'].maxCodepoints;
export const WHATSAPP_POLL_MAX_OPTION_CODEPOINTS = WHATSAPP_TEXT_SURFACES['poll-option'].maxCodepoints;

/**
 * Canonical WhatsApp poll wire limits.
 *
 * Evidence: WhatsApp Web build 2.3000.1044331290-alpha exposes 255, 100, and
 * 12 through WAWebABPropsConfigs/WAWebPollsGatingUtils. Its character-limit
 * plugin counts Unicode code points. Current mautrix/whatsapp independently
 * exposes 100 option code points and 12 options.
 */
export const WHATSAPP_POLL_CHARACTER_LIMITS: Readonly<Required<PollCharacterLimits>> = Object.freeze({
  titleMaxCharacters: WHATSAPP_POLL_MAX_TITLE_CODEPOINTS,
  optionMaxCharacters: WHATSAPP_POLL_MAX_OPTION_CODEPOINTS
});

const pollOptionNumberPattern = /^\d+[).:-]\s+/;

export interface PreparedPollContent {
  question: string;
  options: string[];
}

export function numberPollOptions(options: readonly string[]): string[] {
  return options.map((option, index) => {
    const trimmed = option.trim();
    return pollOptionNumberPattern.test(trimmed) ? trimmed : `${index + 1}) ${trimmed}`;
  });
}

/** Validate the exact strings that will be rendered, including numeric prefixes. */
export function validatePollContent(question: string, options: readonly string[]): PollContentValidation {
  const normalizedQuestion = question.trim();
  const renderedOptions = numberPollOptions(options);
  return {
    titleFits: normalizedQuestion.length > 0
      && codePointLength(normalizedQuestion) <= WHATSAPP_POLL_MAX_TITLE_CODEPOINTS,
    optionsFit: options.length > 0
      && options.every((option) => option.trim().length > 0)
      && renderedOptions.every((option) => codePointLength(option) <= WHATSAPP_POLL_MAX_OPTION_CODEPOINTS),
    limits: { ...WHATSAPP_POLL_CHARACTER_LIMITS }
  };
}

/** Normalize and reject invalid payloads before any transport can attempt a send. */
export function preparePollContent(question: string, options: readonly string[]): PreparedPollContent {
  const normalizedQuestion = question.trim();
  const renderedOptions = numberPollOptions(options);
  const validation = validatePollContent(normalizedQuestion, options);

  if (!validation.titleFits) {
    throw pollContractError(
      `WhatsApp poll title must contain 1-${WHATSAPP_POLL_MAX_TITLE_CODEPOINTS} Unicode code points.`
    );
  }
  if (options.length < WHATSAPP_POLL_MIN_OPTIONS || options.length > WHATSAPP_POLL_MAX_OPTIONS) {
    throw pollContractError(
      `WhatsApp polls require ${WHATSAPP_POLL_MIN_OPTIONS}-${WHATSAPP_POLL_MAX_OPTIONS} options.`
    );
  }
  if (!validation.optionsFit) {
    throw pollContractError(
      `Every rendered WhatsApp poll option must contain 1-${WHATSAPP_POLL_MAX_OPTION_CODEPOINTS} Unicode code points.`
    );
  }
  if (new Set(renderedOptions).size !== renderedOptions.length) {
    throw pollContractError('WhatsApp poll options must be unique after rendering.');
  }

  return { question: normalizedQuestion, options: renderedOptions };
}

/**
 * Split choices without creating a one-option tail (13 becomes 7 + 6, not
 * 12 + 1). A zero- or one-item input remains a single non-poll chunk so the
 * caller can choose its text fallback.
 */
export function balancedPollOptionChunks<T>(items: readonly T[]): T[][] {
  if (items.length === 0) {
    return [];
  }
  if (items.length <= WHATSAPP_POLL_MAX_OPTIONS) {
    return [[...items]];
  }
  const chunkCount = Math.ceil(items.length / WHATSAPP_POLL_MAX_OPTIONS);
  const baseSize = Math.floor(items.length / chunkCount);
  const largerChunkCount = items.length % chunkCount;
  const chunks: T[][] = [];
  let offset = 0;
  for (let index = 0; index < chunkCount; index += 1) {
    const size = baseSize + (index < largerChunkCount ? 1 : 0);
    chunks.push(items.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function pollContractError(message: string): TransportDeliveryError {
  return new TransportDeliveryError(message, 'not_sent', 'poll_content_invalid');
}
