import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  normalizedMessagePayloadSchema,
  parseNormalizedMessagePayload,
  parseObjectStateUpdate,
  validateObjectStateUpdate,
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
    },
    {
      version: 1,
      kind: 'prompt',
      prompt: { controlType: 'list', title: 'Dinner', text: 'Pick a dish', actionLabel: 'See dishes', options: ['Soup'] }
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

describe('object state update contract', () => {
  it.each([
    {
      sourceWaMsgId: 'false_group@g.us_response-1_member@lid',
      targetWaMsgId: 'true_group@g.us_event-1_bot@lid',
      chatId: 'group@g.us',
      actorWid: 'member@lid',
      occurredAt: '2026-08-04T10:05:00.000Z',
      removed: false,
      payload: {
        version: 1,
        kind: 'event_response',
        response: 'maybe',
        guestCount: 2
      }
    },
    {
      sourceWaMsgId: 'false_group@g.us_location-2_member@lid',
      targetWaMsgId: 'false_group@g.us_location-1_member@lid',
      chatId: 'group@g.us',
      actorWid: 'member@lid',
      occurredAt: '2026-08-04T11:00:00.000Z',
      removed: false,
      payload: {
        version: 1,
        kind: 'live_location',
        location: {
          latitude: 38.7223,
          longitude: -9.1393,
          accuracyMeters: 4,
          sequenceNumber: 7
        }
      }
    },
    {
      sourceWaMsgId: 'false_group@g.us_location-3',
      targetWaMsgId: 'false_group@g.us_location-1_member@lid',
      chatId: 'group@g.us',
      occurredAt: '2026-08-04T11:01:00.000Z',
      removed: false,
      payload: {
        version: 1,
        kind: 'live_location',
        location: {
          latitude: 38.7224,
          longitude: -9.1394,
          sequenceNumber: 8
        }
      }
    }
  ])('validates safe $payload.kind updates and converts timestamps', (input) => {
    const update = parseObjectStateUpdate(input);
    expect(update.occurredAt).toBeInstanceOf(Date);
    expect(update.occurredAt.toISOString()).toBe(input.occurredAt);
    expect(validateObjectStateUpdate(input)).toBe(true);
  });

  it.each([
    {
      sourceWaMsgId: 'response-1',
      targetWaMsgId: 'event-1',
      chatId: 'group@g.us',
      actorWid: 'member@lid',
      occurredAt: '2026-08-04T10:05:00.000Z',
      removed: false,
      payload: {
        version: 1,
        kind: 'event_response',
        response: 'going',
        encPayload: 'ciphertext'
      }
    },
    {
      sourceWaMsgId: 'location-2',
      targetWaMsgId: 'location-1',
      chatId: 'group@g.us',
      actorWid: 'member@lid',
      occurredAt: 'not-a-date',
      removed: false,
      payload: {
        version: 1,
        kind: 'live_location',
        location: { latitude: 91, longitude: -9.1393, jpegThumbnail: 'preview' }
      }
    },
    {
      sourceWaMsgId: 'response-without-actor',
      targetWaMsgId: 'event-1',
      chatId: 'group@g.us',
      occurredAt: '2026-08-04T10:05:00.000Z',
      removed: false,
      payload: {
        version: 1,
        kind: 'event_response',
        response: 'going'
      }
    }
  ])('rejects unsafe or malformed state provider output', (input) => {
    expect(validateObjectStateUpdate(input)).toBe(false);
    expect(() => parseObjectStateUpdate(input)).toThrow();
  });
});
