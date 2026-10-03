import { describe, expect, it } from 'vitest';
import {
  balancedPollOptionChunks,
  numberPollOptions,
  preparePollContent,
  validatePollContent,
  WHATSAPP_POLL_CHARACTER_LIMITS,
  WHATSAPP_POLL_MAX_OPTION_CODEPOINTS,
  WHATSAPP_POLL_MAX_OPTIONS,
  WHATSAPP_POLL_MAX_TITLE_CODEPOINTS
} from '../../src/platform/transport/pollContract';
import {
  isDefinitelyNotSentTransportError,
  isPrivateAddressUnavailableTransportError,
  TransportDeliveryError
} from '../../src/platform/transport/transportErrors';

describe('canonical WhatsApp poll contract', () => {
  it('publishes the corroborated deterministic wire limits', () => {
    expect(WHATSAPP_POLL_CHARACTER_LIMITS).toEqual({
      titleMaxCharacters: 255,
      optionMaxCharacters: 100
    });
    expect(WHATSAPP_POLL_MAX_OPTIONS).toBe(12);
  });

  it('counts Unicode code points and validates the exact numbered option', () => {
    expect(validatePollContent('😀'.repeat(WHATSAPP_POLL_MAX_TITLE_CODEPOINTS), ['Yes', 'No'])).toMatchObject({
      titleFits: true,
      optionsFit: true
    });
    expect(validatePollContent('😀'.repeat(WHATSAPP_POLL_MAX_TITLE_CODEPOINTS + 1), ['Yes', 'No']).titleFits).toBe(false);

    const prefixLength = Array.from('1) ').length;
    const exact = 'é'.repeat(WHATSAPP_POLL_MAX_OPTION_CODEPOINTS - prefixLength);
    expect(validatePollContent('Choose', [exact, 'No']).optionsFit).toBe(true);
    expect(validatePollContent('Choose', [`${exact}é`, 'No']).optionsFit).toBe(false);
  });

  it('normalizes once and fails invalid sends before delivery', () => {
    expect(preparePollContent(' Choose ', [' Alpha ', '2) Beta'])).toEqual({
      question: 'Choose',
      options: ['1) Alpha', '2) Beta']
    });
    expect(numberPollOptions(['1: Alpha', 'Beta'])).toEqual(['1: Alpha', '2) Beta']);

    try {
      preparePollContent('Choose', ['Only one']);
      throw new Error('expected preparePollContent to reject');
    } catch (error) {
      expect(error).toBeInstanceOf(TransportDeliveryError);
      expect(isDefinitelyNotSentTransportError(error)).toBe(true);
      expect(isPrivateAddressUnavailableTransportError(error)).toBe(false);
      expect((error as TransportDeliveryError).code).toBe('poll_content_invalid');
    }
  });

  it('balances large option sets without producing an invalid one-option tail', () => {
    expect(balancedPollOptionChunks(Array.from({ length: 13 }, (_, index) => index))).toEqual([
      [0, 1, 2, 3, 4, 5, 6],
      [7, 8, 9, 10, 11, 12]
    ]);
    expect(balancedPollOptionChunks(Array.from({ length: 25 }, (_, index) => index)).map((chunk) => chunk.length)).toEqual([9, 8, 8]);
    expect(balancedPollOptionChunks([1])).toEqual([[1]]);
  });
});
