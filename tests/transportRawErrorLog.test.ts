import { describe, expect, it } from 'vitest';
import { serializeTransportRawError } from '../src/platform/transport/rawErrorLog';

describe('transport raw error logging', () => {
  it('serializes errors with causes, cycles, and redacted sensitive fields', () => {
    const cause = new Error('inner failure for child@g.us');
    const nested: Record<string, unknown> = {
      chatId: 'group@g.us',
      content: 'message text',
      type: {
        value: {
          text: 'rate-overlimit',
          code: 429
        }
      }
    };
    nested.self = nested;
    const error = Object.assign(new Error('send failed for +351 912 345 678 and user@c.us'), {
      accessToken: 'secret-token',
      body: 'private message body',
      cause,
      nested
    });

    const snapshot = serializeTransportRawError(error, { mode: 'redacted', maxBytes: 20000 });
    const json = JSON.stringify(snapshot.value);

    expect(snapshot.truncated).toBe(false);
    expect(snapshot.value).toMatchObject({
      constructorName: 'Error',
      name: 'Error',
      message: 'send failed for [number] and [wid]',
      accessToken: '[redacted]',
      body: '[redacted]',
      cause: {
        message: 'inner failure for [wid]'
      },
      nested: {
        chatId: '[wid]',
        content: '[redacted]',
        type: {
          value: {
            text: 'rate-overlimit',
            code: 429
          }
        }
      }
    });
    expect(json).toContain('[Circular: $.nested]');
    expect(json).not.toContain('351 912 345 678');
    expect(json).not.toContain('user@c.us');
    expect(json).not.toContain('private message body');
  });

  it('preserves diagnostic strings in raw mode', () => {
    const snapshot = serializeTransportRawError({
      chatId: 'user@c.us',
      content: 'private message body',
      token: 'secret-token'
    }, { mode: 'raw', maxBytes: 20000 });

    expect(snapshot.value).toMatchObject({
      chatId: 'user@c.us',
      content: 'private message body',
      token: 'secret-token'
    });
  });

  it('caps oversized serialized payloads', () => {
    const snapshot = serializeTransportRawError({
      message: 'x'.repeat(10_000)
    }, { mode: 'raw', maxBytes: 1024 });

    expect(snapshot.truncated).toBe(true);
    expect(snapshot.maxBytes).toBe(1024);
    expect(typeof snapshot.value).toBe('string');
    expect(Buffer.byteLength(String(snapshot.value), 'utf8')).toBeLessThanOrEqual(1024);
  });
});
