import { describe, expect, it } from 'vitest';
import {
  assertMfaSendPathIsolated,
  mfaSendFailureDisposition,
  sealMfaTransport
} from '../src/platform/integrations/topomareMfaWhatsapp/sendPath';
import { TransportDeliveryError } from '../src/platform/transport/transportErrors';
import type { OutboundSendResult } from '../src/platform/transport/transportTypes';

process.env.NODE_ENV ??= 'test';
process.env.DATABASE_URL ??= 'postgresql://fixture:fixture@127.0.0.1:1/fixture';
process.env.REDIS_URL ??= 'redis://127.0.0.1:1';
process.env.SECRET_ENCRYPTION_KEY ??= '0'.repeat(32);
process.env.LOG_LEVEL ??= 'silent';

describe('MFA send path', () => {
  it('keeps the sealed sender after the transport method is replaced', async () => {
    let calls = 0;
    const transport = {
      async isKnownContact(): Promise<boolean> {
        return true;
      },
      async sendText(): Promise<OutboundSendResult> {
        calls += 1;
        return { messageId: 'original', remoteChatId: '1@lid', ack: 1 };
      }
    };
    const sealed = sealMfaTransport(transport);
    transport.sendText = async () => {
      throw new Error('replaced');
    };

    const result = await sealed.sendText('1@lid', 'code', { sensitiveContent: 'authentication-code' });

    expect(result.messageId).toBe('original');
    expect(calls).toBe(1);
    expect(Object.isFrozen(sealed)).toBe(true);
  });

  it('calls the provider once through the sealed sender and the routed sender', async () => {
    await expect(assertMfaSendPathIsolated()).resolves.toBeUndefined();
  });

  it('closes login only for a recursive sender and keeps an in-flight provider error uncertain', () => {
    expect(mfaSendFailureDisposition(new RangeError('x'))).toEqual({
      state: 'FAILED', failureCode: 'local_RangeError', closeLogin: true
    });
    expect(mfaSendFailureDisposition(new TypeError('x')).closeLogin).toBe(true);
    expect(mfaSendFailureDisposition(new ReferenceError('x')).closeLogin).toBe(true);
    expect(mfaSendFailureDisposition(new Error('x'))).toEqual({
      state: 'FAILED', failureCode: 'local_Error', closeLogin: false
    });
    expect(mfaSendFailureDisposition(
      new TransportDeliveryError('in flight', 'unknown', 'delivery_unknown')
    )).toEqual({ state: 'AMBIGUOUS', failureCode: 'provider_outcome_unknown', closeLogin: false });
    expect(mfaSendFailureDisposition(
      new TransportDeliveryError('rejected', 'not_sent', 'delivery_rejected')
    )).toEqual({ state: 'FAILED', failureCode: 'not_sent_delivery_rejected', closeLogin: false });
    expect(mfaSendFailureDisposition({ name: 'RangeError' }).closeLogin).toBe(false);
  });
});
