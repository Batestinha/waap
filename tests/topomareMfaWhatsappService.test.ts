import { describe, expect, it, vi } from 'vitest';
import type { AuditRecordInput } from '../src/platform/audit/auditLog';
import type { StableIdentityAddressResolution } from '../src/platform/identity/identityAddressService';
import type { TransportStatusSnapshot } from '../src/platform/transport/transportTypes';
import { TransportDeliveryError } from '../src/platform/transport/transportErrors';
import {
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
  topomareMfaWhatsappFingerprintKeyId
} from '../src/platform/integrations/topomareMfaWhatsapp/config';
import type {
  TopomareMfaWhatsappClaim,
  TopomareMfaWhatsappReceiptStore
} from '../src/platform/integrations/topomareMfaWhatsapp/receiptStore';
import {
  TopomareMfaWhatsappRateLimitError,
  TopomareMfaWhatsappReplayConflictError
} from '../src/platform/integrations/topomareMfaWhatsapp/receiptStore';
import {
  TOPOMARE_MFA_WHATSAPP_PURPOSE,
  TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE,
  hasTopomareMfaWhatsappAuthoritativeAccountIdentity,
  isTopomareMfaWhatsappTransportReady,
  TopomareMfaWhatsappAuthenticationError,
  TopomareMfaWhatsappService
} from '../src/platform/integrations/topomareMfaWhatsapp/service';

const BEARER = 'receiver-token-with-enough-entropy-123456';
const FINGERPRINT_KEY = 'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz';
const RECIPIENT = '+351900000001';
const CODE = '01234567';
const CHALLENGE = 'a'.repeat(43);

describe('Topomare MFA WhatsApp service', () => {
  it('inserts the secret only after policy selection and rechecks authorization before sending', async () => {
    const authorize = vi.fn(async () => ({ action:'combined', template:'official.integration-manager.otp.loginCode', independentScope:undefined }));
    const fixture = serviceFixture({ authorize, renderedText:'Sign in with {code}' });
    await fixture.service.process(validRequest(), CHALLENGE);
    expect(fixture.sendText).toHaveBeenCalledWith(expect.anything(), 'Sign in with ' + CODE, expect.anything());
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(authorize.mock.calls)).not.toContain(CODE);
    expect(JSON.stringify(authorize.mock.calls)).not.toContain(RECIPIENT);
    let allowed = true;
    const revoked = serviceFixture({ renderedText:'Sign in with {code}', authorize:async () => {
      if (!allowed) return;
      allowed = false;
      return { action:'combined', template:'official.integration-manager.otp.loginCode', independentScope:undefined };
    } });
    await expect(revoked.service.process(validRequest(), CHALLENGE)).rejects.toThrow();
    expect(revoked.sendText).not.toHaveBeenCalled();
  });

  it('blocks new and replayed sensitive codes once the last participating scope is disabled', async () => {
    let enabled = true;
    const fixture = serviceFixture({ websiteAccountAccess: async () => enabled });
    await fixture.service.process(validRequest(), CHALLENGE);
    enabled = false;
    await expect(fixture.service.process(validRequest(), CHALLENGE)).rejects.toMatchObject({ statusCode: 503 });
    await expect(fixture.service.process({ ...validRequest(), purpose: TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE },
      `password-recovery-${CHALLENGE}`, fixture.service.beginRequestDeadline(), TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE)).rejects.toMatchObject({ statusCode: 503 });
    await expect(fixture.service.process({ ...validRequest(), purpose: 'TOPOMARE_REGISTRATION_OTP' },
      `registration-${CHALLENGE}`, undefined, 'TOPOMARE_REGISTRATION_OTP')).rejects.toMatchObject({ statusCode: 503 });
    expect(fixture.sendText).toHaveBeenCalledTimes(1);
  });

  it('sends registration OTP with durable sensitivity provenance before each provider mutation', async () => {
    const fixture = serviceFixture({ messageSettings: { otpCodeSeparate: true, otpRegistrationExplanation: 'Registration explanation' } });
    await fixture.service.process({ ...validRequest(), purpose: 'TOPOMARE_REGISTRATION_OTP' }, `registration-${CHALLENGE}`, undefined, 'TOPOMARE_REGISTRATION_OTP' as never);
    expect(fixture.sendText).toHaveBeenCalledTimes(2);
    expect(fixture.sendText).toHaveBeenNthCalledWith(1, '900000000001@lid', CODE, expect.objectContaining({ sensitiveContent: 'authentication-code' }));
    expect(fixture.sendText).toHaveBeenNthCalledWith(2, '900000000001@lid', 'Registration explanation', expect.objectContaining({ sensitiveContent: 'authentication-code', quotedMessageText: CODE }));
    expect(fixture.registerSuppression).toHaveBeenCalledTimes(2);
    expect(fixture.registerSuppression.mock.invocationCallOrder[0]).toBeLessThan(fixture.sendText.mock.invocationCallOrder[0]!);
    expect(fixture.registerSuppression.mock.invocationCallOrder[1]).toBeLessThan(fixture.sendText.mock.invocationCallOrder[1]!);
    expect(JSON.stringify(fixture.registerSuppression.mock.calls)).not.toContain(CODE);
  });

  it('withholds the isolated code if no plugin owns the explanation and none is configured', async () => {
    const fixture = serviceFixture({ messageSettings: { otpCodeSeparate: true }, withoutExplanationOwner: true });
    await expect(fixture.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    expect(fixture.sendText).not.toHaveBeenCalled();
    expect(fixture.receipts.failed).toEqual([
      expect.objectContaining({ state: 'FAILED', failureCode: 'message_unavailable' })
    ]);
  });

  it('sends an isolated code followed by a required quote and never repeats either message on replay', async () => {
    const fixture = serviceFixture({ messageSettings: { otpCodeSeparate: true } });
    await fixture.service.process(validRequest(), CHALLENGE);
    expect(fixture.sendText).toHaveBeenCalledTimes(2);
    expect(fixture.sendText).toHaveBeenNthCalledWith(1, '900000000001@lid', CODE, expect.any(Object));
    expect(fixture.sendText).toHaveBeenNthCalledWith(2, '900000000001@lid',
      'Topomare sign-in code. Expires in 5 minutes. If you did not request this code, ignore this message.',
      expect.objectContaining({ quotePolicy: expect.objectContaining({ messageId: 'provider-message-id', mode: 'required' }),
        quotedMessageText: CODE,
        idempotencyKey: expect.stringMatching(/:explanation$/), requiredProviderId: 'whatsmeow' }));
    await fixture.service.process(validRequest(), CHALLENGE);
    expect(fixture.sendText).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(fixture.auditRecords)).not.toContain(CODE);
  });

  it('retains an ambiguous receipt when the explanation fails after the OTP is accepted', async () => {
    const fixture = serviceFixture({ messageSettings: { otpCodeSeparate: true, otpLoginExplanation: 'Configured explanation' } });
    fixture.sendText.mockResolvedValueOnce({ messageId: 'code-id', remoteChatId: '900000000001@lid', acceptedAt: '2026-08-21T10:00:00.000Z', ack: 1 })
      .mockRejectedValueOnce(new Error('timeout'));
    await expect(fixture.service.process(validRequest(), CHALLENGE)).rejects.toMatchObject({ statusCode: 503 });
    await expect(fixture.service.process(validRequest(), CHALLENGE)).rejects.toMatchObject({ statusCode: 409 });
    expect(fixture.sendText).toHaveBeenCalledTimes(2);
    expect(fixture.receipts.completed).toHaveLength(0);
    expect(JSON.stringify(fixture.auditRecords)).not.toContain(CODE);
  });

  it('does not send an explanation if the code has no authoritative acknowledgement', async () => {
    const fixture = serviceFixture({ messageSettings: { otpCodeSeparate: true } });
    fixture.sendText.mockResolvedValueOnce({ messageId: 'code-id', remoteChatId: '900000000001@lid', acceptedAt: '2026-08-21T10:00:00.000Z', ack: 0 });
    await expect(fixture.service.process(validRequest(), CHALLENGE)).rejects.toMatchObject({ statusCode: 503 });
    expect(fixture.sendText).toHaveBeenCalledTimes(1);
  });

  it('requires the exact ready whatsmeow component and expected linked account', async () => {
    const matchesExpectedAccount = vi.fn(async (wid: string) => wid === 'expected@s.whatsapp.net');
    const status: TransportStatusSnapshot = {
      mode: 'hybrid',
      activeProviderId: 'baileys',
      fallbackActive: false,
      components: [
        { providerId: 'baileys', role: 'primary', ready: true, connected: true, state: 'ready' },
        {
          providerId: 'whatsmeow',
          role: 'feature',
          ready: true,
          connected: true,
          state: 'ready',
          userWid: 'expected@s.whatsapp.net'
        }
      ]
    };

    await expect(isTopomareMfaWhatsappTransportReady({ status, matchesExpectedAccount }))
      .resolves.toBe(true);
    await expect(isTopomareMfaWhatsappTransportReady({
      status: {
        ...status,
        components: status.components.map((component) => component.providerId === 'whatsmeow'
          ? { ...component, userWid: 'different@s.whatsapp.net' }
          : component)
      },
      matchesExpectedAccount
    })).resolves.toBe(false);
    await expect(isTopomareMfaWhatsappTransportReady({
      status: { ...status, components: status.components.filter(({ providerId }) => providerId !== 'whatsmeow') },
      matchesExpectedAccount
    })).resolves.toBe(false);
    expect(hasTopomareMfaWhatsappAuthoritativeAccountIdentity({
      identityId: null,
      wid: null,
      phoneNumber: null
    })).toBe(false);
    expect(hasTopomareMfaWhatsappAuthoritativeAccountIdentity({
      identityId: 'identity-owner',
      wid: null,
      phoneNumber: null
    })).toBe(true);
  });

  it('accepts only the dedicated bearer and never treats the broad admin token as authorization', () => {
    const fixture = serviceFixture();

    expect(() => fixture.service.authenticate(`Bearer ${BEARER}`)).not.toThrow();
    expect(() => fixture.service.authenticate('Bearer broad-runtime-admin-token')).toThrow(
      TopomareMfaWhatsappAuthenticationError
    );
    expect(() => fixture.service.authenticate([`Bearer ${BEARER}`])).toThrow(
      TopomareMfaWhatsappAuthenticationError
    );
  });

  it('resolves the exact phone identity and performs one acknowledged whatsmeow-pinned send', async () => {
    const fixture = serviceFixture();

    await expect(fixture.service.process(validRequest(), CHALLENGE)).resolves.toBeUndefined();

    expect(fixture.resolveSensitiveStableIdentityReference).toHaveBeenCalledWith(
      RECIPIENT,
      'whatsmeow'
    );
    expect(fixture.isKnownContact).toHaveBeenCalledWith('900000000001@lid', {
      requiredProviderId: 'whatsmeow'
    });
    expect(fixture.sendText).toHaveBeenCalledWith(
      '900000000001@lid',
      `Topomare sign-in code: ${CODE}\n\nIt expires in 5 minutes.`,
      expect.objectContaining({
        requiredProviderId: 'whatsmeow',
        requiredRemoteChatId: '900000000001@lid',
        waitForServerAck: true,
        deliveryAckTimeoutMs: 2_500,
        requestTimeoutMs: 2_500,
        notAfter: new Date('2026-08-21T10:00:04.750Z'),
        idempotencyKey: expect.stringMatching(/^topomare-login-otp:v2:[a-f0-9]{64}$/u)
      })
    );
    expect(fixture.receipts.completed).toHaveLength(1);
    expect(fixture.auditRecords.at(-1)).toMatchObject({
      action: 'topomare.mfaWhatsapp.delivered',
      targetJson: expect.objectContaining({
        whatsAppAccountHmac: expect.stringMatching(/^[a-f0-9]{64}$/u),
        whatsAppSessionHmac: expect.stringMatching(/^[a-f0-9]{64}$/u),
        runtimeBindingHmac: expect.stringMatching(/^[a-f0-9]{64}$/u),
        identityHmac: expect.stringMatching(/^[a-f0-9]{64}$/u)
      }),
      metadataJson: expect.objectContaining({ status: 'sent', providerId: 'whatsmeow' })
    });

    const protectedPersistence = JSON.stringify({
      claims: fixture.receipts.claimInputs,
      completions: fixture.receipts.completed,
      audits: fixture.auditRecords
    });
    expect(protectedPersistence).not.toContain(RECIPIENT);
    expect(protectedPersistence).not.toContain(CODE);
    expect(protectedPersistence).not.toContain(BEARER);
    expect(protectedPersistence).not.toContain('provider-message-id');
    expect(protectedPersistence).not.toContain('Topomare sign-in code');
  });

  it('returns an exact completed replay without sending or consuming a new admission', async () => {
    const fixture = serviceFixture();

    await fixture.service.process(validRequest(), CHALLENGE);
    await fixture.service.process(validRequest(), CHALLENGE);

    expect(fixture.sendText).toHaveBeenCalledOnce();
    expect(fixture.receipts.newAdmissions).toBe(1);
    expect(fixture.auditRecords.at(-1)).toMatchObject({
      metadataJson: expect.objectContaining({ status: 'replayed' })
    });
  });

  it('preserves dedupe across bearer rotation by using the stable fingerprint key', async () => {
    const receipts = new MemoryReceiptStore();
    const first = serviceFixture({ receipts, bearerToken: 'first_receiver_bearer_abcdefghijklmnopqrstuvwxyz' });
    const rotated = serviceFixture({ receipts, bearerToken: 'rotated_receiver_bearer_abcdefghijklmnopqrstuvwxyz' });

    await first.service.process(validRequest(), CHALLENGE);
    await rotated.service.process(validRequest(), CHALLENGE);

    expect(first.sendText).toHaveBeenCalledOnce();
    expect(rotated.sendText).not.toHaveBeenCalled();
    expect(receipts.newAdmissions).toBe(1);
  });

  it('does not claim or mutate after preflight consumes the arrival-derived deadline', async () => {
    let monotonicMs = 0;
    const fixture = serviceFixture({ monotonicNow: () => monotonicMs });
    const requestDeadlineMs = fixture.service.beginRequestDeadline();
    const transportReady = await fixture.service.transportReadyBeforeDeadline(async () => {
      monotonicMs = 3_750;
      return true;
    }, requestDeadlineMs);

    expect(transportReady).toBe(false);
    monotonicMs = 4_000;

    await expect(fixture.service.process(validRequest(), CHALLENGE, requestDeadlineMs))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });

    expect(fixture.sendText).not.toHaveBeenCalled();
    expect(fixture.receipts.claimInputs).toHaveLength(0);
    expect(fixture.receipts.failed).toHaveLength(0);
  });

  it('rejects a changed code under one challenge without another provider send', async () => {
    const fixture = serviceFixture();
    await fixture.service.process(validRequest(), CHALLENGE);

    await expect(fixture.service.process({ ...validRequest(), code: '76543210' }, CHALLENGE))
      .rejects.toMatchObject({ statusCode: 409, publicCode: 'conflict' });
    expect(fixture.sendText).toHaveBeenCalledOnce();
  });

  it('uses the request locale and purpose for password recovery delivery', async () => {
    const fixture = serviceFixture();
    const request = {
      ...validRequest(),
      purpose: TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE,
      locale: 'pt-PT' as const
    };

    await fixture.service.process(
      request,
      `password-recovery-${CHALLENGE}`,
      fixture.service.beginRequestDeadline(),
      TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE
    );

    expect(fixture.translator).toHaveBeenCalledWith('pt-PT');
    expect(fixture.sendText).toHaveBeenCalledWith(
      '900000000001@lid',
      `Código de recuperação da palavra-passe do Topomare: ${CODE}\n\nExpira dentro de 5 minutos.`,
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(
          /^topomare-password-recovery-otp:v2:[a-f0-9]{64}$/u
        )
      })
    );
    expect(fixture.receipts.claimInputs[0]?.purpose).toBe(
      TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE
    );
  });

  it('rejects v1, a route-purpose mismatch, and a locale-changing replay', async () => {
    const fixture = serviceFixture();
    await expect(fixture.service.process(
      { ...validRequest(), schemaVersion: 1 },
      CHALLENGE
    )).rejects.toMatchObject({ statusCode: 400, publicCode: 'invalid_request' });
    await expect(fixture.service.process(
      validRequest(),
      `password-recovery-${CHALLENGE}`,
      fixture.service.beginRequestDeadline(),
      TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE
    )).rejects.toMatchObject({ statusCode: 400, publicCode: 'invalid_request' });

    await fixture.service.process(validRequest(), CHALLENGE);
    await expect(fixture.service.process(
      { ...validRequest(), locale: 'pt-PT' },
      CHALLENGE
    )).rejects.toMatchObject({ statusCode: 409, publicCode: 'conflict' });
  });

  it('makes an uncertain provider outcome terminal instead of replaying it', async () => {
    const fixture = serviceFixture({
      sendError: new TransportDeliveryError('provider unavailable', 'unknown', 'delivery_unknown')
    });

    await expect(fixture.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    await expect(fixture.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 409, publicCode: 'conflict' });

    expect(fixture.service.acceptingLogin()).toBe(true);
    expect(fixture.sendText).toHaveBeenCalledOnce();
    expect(fixture.receipts.failed).toEqual([
      expect.objectContaining({ state: 'AMBIGUOUS', failureCode: 'provider_outcome_unknown' })
    ]);
  });

  it('records a local send failure and closes login only when the sender itself recurses', async () => {
    const local = serviceFixture({ sendError: new Error('provider unavailable') });
    await expect(local.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    expect(local.service.acceptingLogin()).toBe(true);
    expect(local.receipts.failed).toEqual([
      expect.objectContaining({ state: 'FAILED', failureCode: 'local_Error' })
    ]);

    const rejected = serviceFixture({
      sendError: new TransportDeliveryError('recipient rejected', 'not_sent', 'delivery_rejected')
    });
    await expect(rejected.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    expect(rejected.service.acceptingLogin()).toBe(true);
    expect(rejected.receipts.failed).toEqual([
      expect.objectContaining({ state: 'FAILED', failureCode: 'not_sent_delivery_rejected' })
    ]);

    const broken = serviceFixture({ sendError: new RangeError('Maximum call stack size exceeded') });
    await expect(broken.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    expect(broken.service.acceptingLogin()).toBe(false);
    await expect(broken.service.transportReadyBeforeDeadline(
      async () => true,
      broken.service.beginRequestDeadline()
    )).resolves.toBe(false);
    await expect(broken.service.process(validRequest(), 'b'.repeat(43)))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    expect(broken.sendText).toHaveBeenCalledOnce();
    expect(broken.receipts.failed).toEqual([
      expect.objectContaining({ state: 'FAILED', failureCode: 'local_RangeError' })
    ]);
  });

  it('closes login when the explanation sender recurses and keeps that receipt uncertain', async () => {
    const fixture = serviceFixture({ messageSettings: { otpCodeSeparate: true } });
    fixture.sendText
      .mockResolvedValueOnce({
        messageId: 'code-id',
        remoteChatId: '900000000001@lid',
        acceptedAt: '2026-08-21T10:00:00.000Z',
        ack: 1
      })
      .mockRejectedValueOnce(new RangeError('Maximum call stack size exceeded'));

    await expect(fixture.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });

    expect(fixture.service.acceptingLogin()).toBe(false);
    expect(fixture.receipts.failed).toEqual([
      expect.objectContaining({ state: 'AMBIGUOUS', failureCode: 'explanation_outcome_unknown' })
    ]);
    await expect(fixture.service.process(validRequest(), 'b'.repeat(43)))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    expect(fixture.sendText).toHaveBeenCalledTimes(2);
  });

  it('fails closed on a mismatched or unknown authoritative recipient', async () => {
    const mismatch = serviceFixture({ resolvedPhoneNumber: '351900000002' });
    await expect(mismatch.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 409, publicCode: 'recipient_unavailable' });
    expect(mismatch.sendText).not.toHaveBeenCalled();

    const unknown = serviceFixture({ knownContact: false });
    await expect(unknown.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 409, publicCode: 'recipient_unavailable' });
    expect(unknown.sendText).not.toHaveBeenCalled();
  });

  it('requires one bounded single-message rendering containing the code exactly once', async () => {
    const repeated = serviceFixture({ renderedText: `${CODE} and again ${CODE}` });
    await expect(repeated.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    expect(repeated.sendText).not.toHaveBeenCalled();
    expect(repeated.receipts.failed).toEqual([
      expect.objectContaining({ state: 'FAILED', failureCode: 'message_unavailable' })
    ]);

    const oversized = serviceFixture({ renderedText: `${CODE}${'é'.repeat(253)}` });
    await expect(oversized.service.process(validRequest(), CHALLENGE))
      .rejects.toMatchObject({ statusCode: 503, publicCode: 'service_unavailable' });
    expect(oversized.sendText).not.toHaveBeenCalled();
  });

  it('maps atomic admission denial to 429 with Retry-After metadata', async () => {
    const receipts = new MemoryReceiptStore();
    receipts.claimError = new TopomareMfaWhatsappRateLimitError(37);
    const fixture = serviceFixture({ receipts });

    await expect(fixture.service.process(validRequest(), CHALLENGE)).rejects.toMatchObject({
      statusCode: 429,
      publicCode: 'rate_limited',
      retryAfterSeconds: 37
    });
    expect(fixture.sendText).not.toHaveBeenCalled();
  });

  it('rejects unknown body fields and malformed idempotency before receipt work', async () => {
    const phoneBearingId = 'runtime-wa-351900000009';
    const fixture = serviceFixture({
      whatsAppAccountId: `account-${phoneBearingId}`,
      whatsAppSessionId: `session-${phoneBearingId}`,
      runtimeBindingId: `binding-${phoneBearingId}`
    });
    await fixture.service.auditAuthenticatedHttpRejection('invalid_request', 4_500);

    await expect(fixture.service.process({ ...validRequest(), deviceName: 'browser' }, CHALLENGE))
      .rejects.toMatchObject({ statusCode: 400, publicCode: 'invalid_request' });
    await expect(fixture.service.process(validRequest(), 'short'))
      .rejects.toMatchObject({ statusCode: 400, publicCode: 'invalid_request' });
    expect(fixture.receipts.claimInputs).toHaveLength(0);
    expect(fixture.auditRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({
        targetJson: expect.objectContaining({
          whatsAppAccountHmac: expect.stringMatching(/^[a-f0-9]{64}$/u),
          whatsAppSessionHmac: expect.stringMatching(/^[a-f0-9]{64}$/u),
          runtimeBindingHmac: expect.stringMatching(/^[a-f0-9]{64}$/u)
        })
      })
    ]));
    expect(JSON.stringify(fixture.auditRecords)).not.toContain(phoneBearingId);
  });
});

function validRequest() {
  return {
    schemaVersion: 2,
    purpose: TOPOMARE_MFA_WHATSAPP_PURPOSE,
    locale: 'en' as const,
    recipient: RECIPIENT,
    code: CODE,
    expiresInSeconds: 300
  };
}

function serviceFixture(options: {
  authorize?: ReturnType<typeof import('../src/platform/integrations/accountDelivery').accountPolicy>;
  websiteAccountAccess?: () => Promise<boolean>;
  withoutExplanationOwner?: boolean;
  messageSettings?: Record<string, unknown> | undefined;
  receipts?: MemoryReceiptStore | undefined;
  resolvedPhoneNumber?: string | undefined;
  knownContact?: boolean | undefined;
  sendError?: Error | undefined;
  bearerToken?: string | undefined;
  renderedText?: string | undefined;
  monotonicNow?: (() => number) | undefined;
  whatsAppAccountId?: string | undefined;
  whatsAppSessionId?: string | undefined;
  runtimeBindingId?: string | undefined;
} = {}) {
  const registerSuppression = vi.fn(async () => undefined);
  const receipts = options.receipts ?? new MemoryReceiptStore();
  const auditRecords: AuditRecordInput[] = [];
  const resolveSensitiveStableIdentityReference = vi.fn(async () => identityResolution(
    options.resolvedPhoneNumber ?? RECIPIENT.slice(1)
  ));
  const isKnownContact = vi.fn(async () => options.knownContact ?? true);
  const sendText = vi.fn(async () => {
    if (options.sendError) throw options.sendError;
    return {
      messageId: 'provider-message-id',
      remoteChatId: '900000000001@lid',
      acceptedAt: '2026-08-21T10:00:00.000Z',
      ack: 1
    };
  });
  const translator = vi.fn((locale: string) => (
    key: string
  ) => {
    if (options.renderedText !== undefined) return options.renderedText;
    if (key === 'official.integration-manager.otp.registrationCode') return `Registration code: {code}`;
    if (key === 'official.integration-manager.otp.loginCode') {
      return locale === 'pt-PT'
        ? `Código de início de sessão no Topomare: {code}\n\nExpira dentro de 5 minutos.`
        : `Topomare sign-in code: {code}\n\nIt expires in 5 minutes.`;
    }
    if (key === 'official.integration-manager.otp.recoveryCode') {
      return locale === 'pt-PT'
        ? `Código de recuperação da palavra-passe do Topomare: {code}\n\nExpira dentro de 5 minutos.`
        : `Topomare password recovery code: {code}\n\nIt expires in 5 minutes.`;
    }
    if (key === 'official.integration-manager.otp.loginExplanation') return 'Topomare sign-in code. Expires in 5 minutes. If you did not request this code, ignore this message.';
    if (key === 'official.integration-manager.otp.recoveryExplanation') return 'Topomare password-recovery code. Expires in 5 minutes.';
    return key;
  });
  const service = new TopomareMfaWhatsappService({
    whatsAppAccountId: options.whatsAppAccountId ?? 'account-1',
    whatsAppSessionId: options.whatsAppSessionId ?? 'session-1',
    runtimeBindingId: options.runtimeBindingId ?? 'runtime-1',
    config: {
      bearerToken: options.bearerToken ?? BEARER,
      fingerprintKey: FINGERPRINT_KEY,
      fingerprintKeyNamespace: TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
      fingerprintKeyId: topomareMfaWhatsappFingerprintKeyId(FINGERPRINT_KEY),
      recipientLimit: 5,
      accountLimit: 60,
      rateWindowMs: 600_000,
      sendTimeoutMs: 2_500
    },
    receipts, authorize: options.authorize ?? (async (purpose, _id, _locale, separate) =>
      options.withoutExplanationOwner ? undefined : {
        action: separate ? 'separate' : 'combined', independentScope: undefined,
        template: 'official.integration-manager.otp.' + purpose + (separate ? 'Explanation' : 'Code')
      }), websiteAccountAccess: options.websiteAccountAccess,
    sensitiveMessages: { register: registerSuppression },
    resolveMessageSettings: async () => options.messageSettings ?? {},
    identities: { resolveSensitiveStableIdentityReference },
    transport: { isKnownContact, sendText },
    i18n: { translator },
    audit: {
      record: vi.fn(async (record) => {
        auditRecords.push(record);
      })
    },
    releaseBinding: {
      readiness: () => ({
        schemaVersion: 1,
        kind: 'topomare-external-runtime-readiness',
        component: 'wabp-mfa-sender',
        releaseReceiptSha256: 'a'.repeat(64),
        artifactSha256: 'b'.repeat(64),
        configurationSha256: 'c'.repeat(64),
        componentEvidenceSha256: 'd'.repeat(64)
      })
    },
    now: () => new Date('2026-08-21T10:00:01.000Z'),
    monotonicNow: options.monotonicNow ?? (() => 0)
  });
  return {
    service,
    registerSuppression,
    receipts,
    resolveSensitiveStableIdentityReference,
    isKnownContact,
    sendText,
    translator,
    auditRecords
  };
}

function identityResolution(phoneNumber: string): StableIdentityAddressResolution {
  return {
    identityId: 'identity-1',
    originalWid: `${phoneNumber}@c.us`,
    deliveryChatId: '900000000001@lid',
    canonicalWid: `${phoneNumber}@c.us`,
    mentionWid: `${phoneNumber}@s.whatsapp.net`,
    addressBookWid: `${phoneNumber}@c.us`,
    phoneWid: `${phoneNumber}@c.us`,
    phoneNumber,
    lidWid: '900000000001@lid',
    phoneWids: [`${phoneNumber}@c.us`],
    lidWids: ['900000000001@lid'],
    aliases: [`${phoneNumber}@c.us`, '900000000001@lid'],
    dedupeKey: 'identity:identity-1'
  };
}

class MemoryReceiptStore implements TopomareMfaWhatsappReceiptStore {
  private readonly rows = new Map<string, {
    fingerprintKeyNamespace: string;
    fingerprintKeyId: string;
    recipientHmac: string;
    payloadHmac: string;
    state: 'PROCESSING' | 'SENT' | 'FAILED' | 'AMBIGUOUS';
    claimToken: string;
    failureCode?: string | undefined;
    providerReceiptHmac?: string | undefined;
  }>();
  claimInputs: Array<Parameters<TopomareMfaWhatsappReceiptStore['claim']>[0]> = [];
  completed: Array<Parameters<TopomareMfaWhatsappReceiptStore['complete']>[0]> = [];
  failed: Array<Parameters<TopomareMfaWhatsappReceiptStore['fail']>[0]> = [];
  newAdmissions = 0;
  claimError: Error | undefined;

  async claim(input: Parameters<TopomareMfaWhatsappReceiptStore['claim']>[0]): Promise<TopomareMfaWhatsappClaim> {
    this.claimInputs.push(input);
    if (this.claimError) throw this.claimError;
    const existing = this.rows.get(input.challengeHmac);
    if (existing) {
      if (
        existing.fingerprintKeyNamespace !== input.fingerprintKeyNamespace
        || existing.fingerprintKeyId !== input.fingerprintKeyId
        || existing.recipientHmac !== input.recipientHmac
        || existing.payloadHmac !== input.payloadHmac
      ) {
        throw new TopomareMfaWhatsappReplayConflictError();
      }
      if (existing.state === 'SENT' && existing.providerReceiptHmac) {
        return { status: 'SENT' };
      }
      if (existing.state === 'FAILED' || existing.state === 'AMBIGUOUS') {
        return { status: existing.state, failureCode: existing.failureCode ?? 'failed' };
      }
      return { status: 'IN_PROGRESS' };
    }
    const claimToken = `claim-${this.rows.size + 1}`;
    this.rows.set(input.challengeHmac, {
      fingerprintKeyNamespace: input.fingerprintKeyNamespace,
      fingerprintKeyId: input.fingerprintKeyId,
      recipientHmac: input.recipientHmac,
      payloadHmac: input.payloadHmac,
      state: 'PROCESSING',
      claimToken
    });
    this.newAdmissions += 1;
    return { status: 'CLAIMED', claimToken };
  }

  async complete(input: Parameters<TopomareMfaWhatsappReceiptStore['complete']>[0]): Promise<void> {
    this.completed.push(input);
    const row = this.rows.get(input.challengeHmac);
    if (!row || row.claimToken !== input.claimToken || row.payloadHmac !== input.payloadHmac) {
      throw new Error('claim mismatch');
    }
    row.state = 'SENT';
    row.providerReceiptHmac = input.providerReceiptHmac;
  }

  async fail(input: Parameters<TopomareMfaWhatsappReceiptStore['fail']>[0]): Promise<void> {
    this.failed.push(input);
    const row = this.rows.get(input.challengeHmac);
    if (!row || row.claimToken !== input.claimToken || row.payloadHmac !== input.payloadHmac) return;
    row.state = input.state;
    row.failureCode = input.failureCode;
  }
}
