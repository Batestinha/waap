import { describe, expect, it } from 'vitest';
import {
  TransportRateLimitError,
  normalizeStructuredTransportRateLimitError
} from '../../src/platform/transport/transportErrors';

describe('structured transport rate-limit normalization', () => {
  it.each([
    { statusCode: 429 },
    { status: 429 },
    { code: 429 },
    { isBoom: true, data: 429 },
    { output: { statusCode: 429 } },
    { response: { data: { status: 429 } } }
  ])('normalizes a known numeric provider status envelope', (providerError) => {
    const normalized = normalizeStructuredTransportRateLimitError(providerError, {
      providerId: 'baileys',
      method: 'setGroupPicture'
    });

    expect(normalized).toMatchObject({
      name: 'TransportRateLimitError',
      code: 'rate_overlimit',
      statusCode: 429,
      providerId: 'baileys',
      method: 'setGroupPicture',
      source: 'provider',
      outcome: 'unknown',
      cause: providerError
    } satisfies Partial<TransportRateLimitError>);
  });

  it('does not infer throttling from messages or string status values', () => {
    const providerError = {
      message: 'HTTP 429 rate-overlimit',
      statusCode: '429',
      response: { status: '429' }
    };

    expect(normalizeStructuredTransportRateLimitError(providerError, {
      providerId: 'web',
      method: 'leaveGroup'
    })).toBe(providerError);
  });

  it('preserves a domain wrapper that already has a typed rate-limit cause', () => {
    const rateLimit = new TransportRateLimitError({
      providerId: 'baileys',
      method: 'linkCommunityGroup',
      source: 'provider',
      outcome: 'unknown'
    });
    const domainError = Object.assign(new Error('community link verification failed'), {
      cause: rateLimit,
      statusCode: 429
    });

    expect(normalizeStructuredTransportRateLimitError(domainError, {
      providerId: 'baileys',
      method: 'linkCommunityGroup'
    })).toBe(domainError);
  });

  it('handles cyclic structured envelopes without recursively scanning arbitrary payloads', () => {
    const providerError: Record<string, unknown> = { payload: { statusCode: 429 } };
    providerError.output = providerError;

    expect(normalizeStructuredTransportRateLimitError(providerError, {
      providerId: 'web',
      method: 'setGroupMemberTag'
    })).toBe(providerError);
  });

  it('preserves an error whose structured status accessor throws', () => {
    const providerError = Object.defineProperty(new Error('opaque failure'), 'statusCode', {
      get: () => {
        throw new Error('unreadable status');
      }
    });

    expect(normalizeStructuredTransportRateLimitError(providerError, {
      providerId: 'web',
      method: 'leaveGroup'
    })).toBe(providerError);
  });

  it('drops retry metadata that could produce an unsafe governor interval', () => {
    const error = new TransportRateLimitError({
      providerId: 'whatsmeow',
      method: 'createGroup',
      source: 'provider',
      outcome: 'rejected',
      retryAfterMs: Number.MAX_SAFE_INTEGER + 1,
      retryAt: new Date(-1)
    });

    expect(error.retryAfterMs).toBeUndefined();
    expect(error.retryAt).toBeUndefined();
  });

  it('copies safe retry metadata into the typed error', () => {
    const retryAt = new Date('2026-08-15T12:00:00.000Z');
    const error = new TransportRateLimitError({
      providerId: 'whatsmeow',
      method: 'createGroup',
      source: 'provider',
      outcome: 'rejected',
      retryAfterMs: 12_345,
      retryAt
    });

    expect(error.retryAfterMs).toBe(12_345);
    expect(error.retryAt).toEqual(retryAt);
    expect(error.retryAt).not.toBe(retryAt);
  });
});
