import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  normalizedMessagePayloadSchema,
  parseNormalizedMessagePayload,
  validateNormalizedMessagePayload
} from '../../src/platform/transport/transportTypes';

describe('normalized message payload contract', () => {
  it('validates the payload fixtures emitted by the Go normalizer', () => {
    const fixtures = JSON.parse(readFileSync(
      resolve(process.cwd(), 'tests/fixtures/normalized-message-payloads.json'),
      'utf8'
    )) as unknown[];

    expect(fixtures.map(parseNormalizedMessagePayload)).toHaveLength(5);
  });

  it.each([
    {
      version: 1,
      kind: 'poll',
      poll: {
        question: 'Dinner?',
        options: [{ id: 'option-1', name: 'Yes', ordinal: 1 }],
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: false
      }
    },
    {
      version: 1,
      kind: 'event',
      event: {
        title: 'Morning walk',
        startsAt: '2026-08-03T09:30:00.000Z',
        location: { latitude: 38.7223, longitude: -9.1393, name: 'Riverside' },
        cancelled: false,
        extraGuestsAllowed: true
      }
    },
    {
      version: 1,
      kind: 'location',
      location: { latitude: 38.7223, longitude: -9.1393, live: true, sequenceNumber: 4 }
    },
    {
      version: 1,
      kind: 'contacts',
      contacts: [{ displayName: 'Alice', phones: ['+351900000001'], selfContact: false }]
    },
    {
      version: 1,
      kind: 'interactive_response',
      response: { controlType: 'button', selectedId: 'confirm', selectedLabel: 'Confirm' }
    }
  ])('accepts canonical $kind payloads', (payload) => {
    expect(parseNormalizedMessagePayload(payload)).toEqual(payload);
    expect(validateNormalizedMessagePayload(payload)).toBe(true);
  });

  it.each([
    {
      version: 2,
      kind: 'location',
      location: { live: false }
    },
    {
      version: 1,
      kind: 'poll',
      poll: {
        question: 'Unsafe poll',
        options: [],
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: false,
        encKey: 'secret'
      }
    },
    {
      version: 1,
      kind: 'location',
      location: { latitude: 100, live: false, jpegThumbnail: 'preview' }
    },
    {
      version: 1,
      kind: 'event',
      event: {
        title: 'Unsafe link',
        joinLink: 'file:///private/message-secret',
        cancelled: false,
        extraGuestsAllowed: false
      }
    },
    {
      version: 1,
      kind: 'interactive_response',
      response: { controlType: 'unknown' }
    }
  ])('rejects invalid, unversioned, or unsafe provider output', (payload) => {
    expect(normalizedMessagePayloadSchema.safeParse(payload).success).toBe(false);
    expect(validateNormalizedMessagePayload(payload)).toBe(false);
    expect(() => parseNormalizedMessagePayload(payload)).toThrow();
  });
});
