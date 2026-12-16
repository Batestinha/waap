import { hostAuthenticationCodeSend } from '../../transport/privateMessageSafety';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { markPrivateMessageRequester } from '../../transport/privateMessageSafety';
import { z } from 'zod';
import { workspaceOtpMessageSettingsSchema } from './messageSettings';
import type { AuditLogger } from '../../audit/auditLog';
import { requiredQuotePolicy } from '../../transport/transportTypes';
import type { StableIdentityAddressResolution } from '../../identity/identityAddressService';
import type { I18nService } from '../../i18n';
import type {
  OutboundSendResult,
  SendTextOptions,
  TransportStatusSnapshot
} from '../../transport/transportTypes';
import {
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
  topomareMfaWhatsappFingerprintKeyId,
  type TopomareMfaWhatsappConfig
} from './config';
import type {
  TopomareMfaReleaseBinding,
  TopomareMfaRuntimeReadiness
} from './releaseReceipt';
import {
  TopomareMfaWhatsappRateLimitError,
  TopomareMfaWhatsappReplayConflictError,
  type TopomareMfaWhatsappReceiptStore
} from './receiptStore';
import { mfaSendFailureDisposition, sealMfaTransport } from './sendPath';

export const TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE = 'TOPOMARE_REGISTRATION_OTP' as const;
export const TOPOMARE_MFA_WHATSAPP_PURPOSE = 'TOPOMARE_LOGIN_OTP' as const;
export const TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE =
  'TOPOMARE_PASSWORD_RECOVERY_OTP' as const;
export type TopomareMfaWhatsappPurpose =
  | typeof TOPOMARE_MFA_WHATSAPP_PURPOSE
  | typeof TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE
  | typeof TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE;
export type TopomareMfaWhatsappLocale = 'pt-PT' | 'en';
export const TOPOMARE_MFA_WHATSAPP_REQUEST_DEADLINE_MS = 4_500;
export const TOPOMARE_MFA_WHATSAPP_MESSAGE_LIMIT_BYTES = 512;

const LOGIN_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const RECOVERY_IDEMPOTENCY_KEY_PATTERN = /^password-recovery-[A-Za-z0-9_-]{43}$/u;
const BEARER_TOKEN_PATTERN = /^[\x21-\x7e]{16,4096}$/u;
const FINGERPRINT_KEY_PATTERN = /^[A-Za-z0-9_-]{43,128}$/u;
const PROVIDER_MUTATION_RESERVE_MS = 750;
const MINIMUM_PROVIDER_BUDGET_MS = 250;

export const topomareMfaWhatsappRequestSchema = z.object({
  schemaVersion: z.literal(2),
  purpose: z.enum([
    TOPOMARE_MFA_WHATSAPP_PURPOSE,
    TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE,
    TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE
  ]),
  locale: z.enum(['pt-PT', 'en']),
  recipient: z.string().regex(/^\+[1-9][0-9]{6,14}$/u),
  code: z.string().regex(/^[0-9]{8}$/u),
  expiresInSeconds: z.literal(300)
}).strict();

export interface TopomareMfaWhatsappIdentityResolver {
  resolveSensitiveStableIdentityReference(
    reference: string,
    providerId: 'whatsmeow'
  ): Promise<StableIdentityAddressResolution>;
}

export interface TopomareMfaWhatsappTransport {
  isKnownContact(
    wid: string,
    options: { requiredProviderId: 'whatsmeow' }
  ): Promise<boolean>;
  sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult>;
}

export interface TopomareMfaWhatsappServiceOptions {
  whatsAppAccountId: string;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  config: TopomareMfaWhatsappConfig;
  receipts: TopomareMfaWhatsappReceiptStore;
  identities: TopomareMfaWhatsappIdentityResolver;
  transport: TopomareMfaWhatsappTransport;
  i18n: Pick<I18nService, 'translator'>;
  audit: AuditLogger;
  releaseBinding: TopomareMfaReleaseBinding;
  sensitiveMessages?: { register(input: { chatId: string; idempotencyKey: string; purpose: string }): Promise<void> } | undefined;
  authorize: ReturnType<typeof import('../accountDelivery').accountPolicy>;
  websiteAccountAccess?: (() => Promise<boolean>) | undefined;
  resolveMessageSettings?: (() => Promise<unknown>) | undefined;
  now?: (() => Date) | undefined;
  monotonicNow?: (() => number) | undefined;
}

export class TopomareMfaWhatsappAuthenticationError extends Error {
  constructor() {
    super('Topomare MFA WhatsApp authentication failed.');
    this.name = 'TopomareMfaWhatsappAuthenticationError';
  }
}

export class TopomareMfaWhatsappHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly publicCode: string,
    readonly retryAfterSeconds?: number | undefined
  ) {
    super(publicCode);
    this.name = 'TopomareMfaWhatsappHttpError';
  }
}

export async function isTopomareMfaWhatsappTransportReady(input: {
  status: TransportStatusSnapshot | undefined;
  matchesExpectedAccount(userWid: string): Promise<boolean>;
}): Promise<boolean> {
  const whatsmeow = input.status?.components.find(
    (component) => component.providerId === 'whatsmeow'
  );
  return Boolean(
    whatsmeow?.ready
    && whatsmeow.connected
    && whatsmeow.state === 'ready'
    && whatsmeow.userWid
    && await input.matchesExpectedAccount(whatsmeow.userWid)
  );
}

export function hasTopomareMfaWhatsappAuthoritativeAccountIdentity(account: {
  identityId?: string | null | undefined;
  wid?: string | null | undefined;
  phoneNumber?: string | null | undefined;
} | null | undefined): boolean {
  return Boolean(account && [account.identityId, account.wid, account.phoneNumber]
    .some((value) => Boolean(value?.trim())));
}

export class TopomareMfaWhatsappService {
  private readonly whatsAppAccountId: string;
  private readonly whatsAppSessionId: string;
  private readonly runtimeBindingId: string;
  private readonly expectedBearerSha256: Buffer;
  private readonly now: () => Date;
  private readonly monotonicNow: () => number;
  private readonly transport: TopomareMfaWhatsappTransport;
  private loginOpen = true;

  constructor(private readonly options: TopomareMfaWhatsappServiceOptions) {
    this.whatsAppAccountId = options.whatsAppAccountId.trim();
    if (!this.whatsAppAccountId) {
      throw new Error('Topomare MFA WhatsApp delivery requires an account runtime identity.');
    }
    this.whatsAppSessionId = options.whatsAppSessionId.trim();
    this.runtimeBindingId = options.runtimeBindingId.trim();
    if (!this.whatsAppSessionId || !this.runtimeBindingId) {
      throw new Error('Topomare MFA WhatsApp delivery requires exact session and runtime identities.');
    }
    if (!BEARER_TOKEN_PATTERN.test(options.config.bearerToken)) {
      throw new Error('Topomare MFA WhatsApp bearer token is invalid.');
    }
    if (!FINGERPRINT_KEY_PATTERN.test(options.config.fingerprintKey)) {
      throw new Error('Topomare MFA WhatsApp fingerprint key is invalid.');
    }
    if (
      options.config.fingerprintKeyNamespace !== TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE
      || options.config.fingerprintKeyId
        !== topomareMfaWhatsappFingerprintKeyId(options.config.fingerprintKey)
    ) {
      throw new Error('Topomare MFA WhatsApp fingerprint-key namespace binding is invalid.');
    }
    this.expectedBearerSha256 = sha256(options.config.bearerToken);
    this.now = options.now ?? (() => new Date());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.transport = sealMfaTransport(options.transport);
  }

  acceptingLogin(): boolean {
    return this.loginOpen;
  }

  authenticate(header: string | string[] | undefined): void {
    const serialized = typeof header === 'string' ? header : '';
    const match = /^Bearer ([\x21-\x7e]{16,4096})$/iu.exec(serialized);
    const candidateSha256 = sha256(match?.[1] ?? 'invalid-bearer-token');
    if (!match || !timingSafeEqual(candidateSha256, this.expectedBearerSha256)) {
      throw new TopomareMfaWhatsappAuthenticationError();
    }
  }

  releaseReadiness(): TopomareMfaRuntimeReadiness {
    return this.options.releaseBinding.readiness();
  }

  beginRequestDeadline(): number {
    return this.monotonicNow() + TOPOMARE_MFA_WHATSAPP_REQUEST_DEADLINE_MS;
  }

  async transportReadyBeforeDeadline(
    check: () => Promise<boolean>,
    requestDeadlineMs: number
  ): Promise<boolean> {
    if (!this.loginOpen) return false;
    try {
      return await runBeforeDeadline(
        check,
        requestDeadlineMs - PROVIDER_MUTATION_RESERVE_MS,
        this.monotonicNow
      );
    } catch {
      return false;
    }
  }

  async auditAuthenticatedHttpRejection(
    failureCode: string,
    requestDeadlineMs?: number | undefined
  ): Promise<void> {
    if (requestDeadlineMs === undefined) {
      await this.audit({ status: 'http_rejected', failureCode });
      return;
    }
    await this.auditBefore(
      { status: 'http_rejected', failureCode },
      requestDeadlineMs
    );
  }

  async process(
    body: unknown,
    idempotencyKeyHeader: string | string[] | undefined,
    absoluteRequestDeadlineMs = this.beginRequestDeadline(),
    expectedPurpose: TopomareMfaWhatsappPurpose = TOPOMARE_MFA_WHATSAPP_PURPOSE
  ): Promise<void> {
    if (!this.loginOpen) {
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
    const requestDeadlineMs = absoluteRequestDeadlineMs;
    const providerDeadlineMs = requestDeadlineMs - PROVIDER_MUTATION_RESERVE_MS;
    const providerBudgetAtStartMs = Math.floor(providerDeadlineMs - this.monotonicNow());
    if (providerBudgetAtStartMs < MINIMUM_PROVIDER_BUDGET_MS) {
      await this.auditAuthenticatedHttpRejection(
        'delivery_deadline_exceeded',
        requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
    const providerNotAfter = new Date(
      this.now().getTime() + providerBudgetAtStartMs
    );
    const requestResult = topomareMfaWhatsappRequestSchema.safeParse(body);
    const idempotencyKey = typeof idempotencyKeyHeader === 'string'
      && idempotencyPattern(expectedPurpose).test(idempotencyKeyHeader)
      ? idempotencyKeyHeader
      : undefined;
    if (
      !requestResult.success
      || requestResult.data.purpose !== expectedPurpose
      || !idempotencyKey
    ) {
      await this.auditBefore({ status: 'failed', failureCode: 'invalid_request' }, requestDeadlineMs);
      throw new TopomareMfaWhatsappHttpError(400, 'invalid_request');
    }
    const request = requestResult.data;
    await this.requireAccountAccess(providerDeadlineMs);
    const fingerprints = this.fingerprints(request, idempotencyKey);

    let claim;
    try {
      claim = await runBeforeDeadline(() => this.options.receipts.claim({
        whatsAppAccountId: this.whatsAppAccountId,
        purpose: request.purpose,
        fingerprintKeyNamespace: this.options.config.fingerprintKeyNamespace,
        fingerprintKeyId: this.options.config.fingerprintKeyId,
        challengeHmac: fingerprints.challengeHmac,
        recipientHmac: fingerprints.recipientHmac,
        payloadHmac: fingerprints.payloadHmac,
        accountRateHmac: fingerprints.accountRateHmac,
        recipientLimit: this.options.config.recipientLimit,
        accountLimit: this.options.config.accountLimit,
        rateWindowMs: this.options.config.rateWindowMs
      }), providerDeadlineMs, this.monotonicNow);
    } catch (error) {
      if (error instanceof TopomareMfaWhatsappReplayConflictError) {
        await this.auditBefore({
          ...fingerprints,
          status: 'divergent_replay',
          failureCode: 'conflict'
        }, requestDeadlineMs);
        throw new TopomareMfaWhatsappHttpError(409, 'conflict');
      }
      if (error instanceof TopomareMfaWhatsappRateLimitError) {
        await this.auditBefore({
          ...fingerprints,
          status: 'rate_limited',
          failureCode: 'rate_limited'
        }, requestDeadlineMs);
        throw new TopomareMfaWhatsappHttpError(429, 'rate_limited', error.retryAfterSeconds);
      }
      await this.auditBefore({
        ...fingerprints,
        status: 'failed',
        failureCode: 'receipt_unavailable'
      }, requestDeadlineMs);
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }

    if (claim.status === 'SENT') {
      await this.auditBefore({
        ...fingerprints,
        status: 'replayed'
      }, requestDeadlineMs);
      return;
    }
    if (claim.status === 'IN_PROGRESS') {
      await this.auditBefore(
        { ...fingerprints, status: 'in_progress', failureCode: 'in_progress' },
        requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(425, 'in_progress');
    }
    if (claim.status === 'FAILED' || claim.status === 'AMBIGUOUS') {
      await this.auditBefore({
        ...fingerprints,
        status: claim.status === 'FAILED' ? 'failed_replay' : 'ambiguous',
        failureCode: claim.failureCode
      }, requestDeadlineMs);
      throw new TopomareMfaWhatsappHttpError(409, 'conflict');
    }

    let address: StableIdentityAddressResolution;
    try {
      address = await runBeforeDeadline(
        () => this.options.identities.resolveSensitiveStableIdentityReference(
          request.recipient,
          'whatsmeow'
        ),
        providerDeadlineMs,
        this.monotonicNow
      );
    } catch (error) {
      const deadlineExceeded = error instanceof TopomareMfaWhatsappDeadlineError;
      await this.failClaim(
        claim.claimToken,
        fingerprints,
        'FAILED',
        deadlineExceeded ? 'delivery_deadline_exceeded' : 'recipient_unavailable',
        requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(
        deadlineExceeded ? 503 : 409,
        deadlineExceeded ? 'service_unavailable' : 'recipient_unavailable'
      );
    }
    fingerprints.identityId = address.identityId;
    if (address.phoneNumber !== request.recipient.slice(1)) {
      await this.failClaim(
        claim.claimToken, fingerprints, 'FAILED', 'recipient_mismatch', requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(409, 'recipient_unavailable');
    }

    let knownContact: boolean;
    try {
      knownContact = await runBeforeDeadline(
        () => this.transport.isKnownContact(address.deliveryChatId, {
          requiredProviderId: 'whatsmeow'
        }),
        providerDeadlineMs,
        this.monotonicNow
      );
    } catch (error) {
      await this.failClaim(
        claim.claimToken,
        fingerprints,
        'FAILED',
        error instanceof TopomareMfaWhatsappDeadlineError
          ? 'delivery_deadline_exceeded'
          : 'contact_check_failed',
        requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
    if (!knownContact) {
      await this.failClaim(
        claim.claimToken, fingerprints, 'FAILED', 'recipient_not_known', requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(409, 'recipient_unavailable');
    }

    let text: string;
    let explanation: string | undefined;
    try {
      const settings = workspaceOtpMessageSettingsSchema.parse(await runBeforeDeadline(
        () => this.options.resolveMessageSettings?.() ?? Promise.resolve({}),
        providerDeadlineMs, this.monotonicNow
      ));
      const purpose = request.purpose === TOPOMARE_MFA_WHATSAPP_PURPOSE ? 'login'
        : request.purpose === TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE ? 'registration' : 'recovery';
      const authorize = this.options.authorize;
      const plan = await runBeforeDeadline(
        () => authorize(purpose, address.identityId, request.locale, settings.otpCodeSeparate),
        providerDeadlineMs, this.monotonicNow);
      if (!plan?.template) throw new Error('Account delivery declined.');
      const separate = plan.action === 'separate';
      const messageKey = plan.template;
      const translate = this.options.i18n.translator(request.locale);
      // Do not pass protected substitutions to plugin catalogs or extensions.
      const pattern = !separate ? translate(messageKey) : '';
      if (!separate && pattern.split('{code}').length !== 2) throw new Error('Invalid template');
      text = separate ? request.code : pattern.replace('{code}', request.code);
      if (
        !text
        || text === messageKey
        || occurrences(text, request.code) !== 1
        || Buffer.byteLength(text, 'utf8') > TOPOMARE_MFA_WHATSAPP_MESSAGE_LIMIT_BYTES
        || /[\0\r]/u.test(text)
      ) {
        throw new Error('Topomare MFA WhatsApp message catalog entry is unavailable.');
      }
      if (separate) {
        const key = messageKey;
        const configured = purpose === 'login' ? settings.otpLoginExplanation
          : purpose === 'registration' ? settings.otpRegistrationExplanation : settings.otpRecoveryExplanation;
        explanation = configured || (key ? translate(key) : '');
        if (!explanation || explanation === key || explanation.includes(request.code)
          || Buffer.byteLength(explanation, 'utf8') > TOPOMARE_MFA_WHATSAPP_MESSAGE_LIMIT_BYTES || /[\0\r]/u.test(explanation)) {
          throw new Error('OTP explanation is unavailable.');
        }
        text = request.code;
      }
    } catch (error) {
      await this.failClaim(
        claim.claimToken,
        fingerprints,
        'FAILED',
        error instanceof TopomareMfaWhatsappDeadlineError
          ? 'delivery_deadline_exceeded'
          : 'message_unavailable',
        requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }

    const providerBudgetMs = Math.min(
      this.options.config.sendTimeoutMs,
      Math.floor(providerDeadlineMs - this.monotonicNow())
    );
    if (providerBudgetMs < MINIMUM_PROVIDER_BUDGET_MS) {
      await this.failClaim(
        claim.claimToken,
        fingerprints,
        'FAILED',
        'delivery_deadline_exceeded',
        requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }

    const sendKey = `${providerIdempotencyPrefix(request.purpose)}:v2:${fingerprints.challengeHmac}`;
    try {
      // Persist the deterministic provider IDs before any external mutation. A send
      // timeout or process crash must never leave an echo/replay without provenance.
      if (!this.options.sensitiveMessages) throw new Error('Sensitive message provenance is unavailable.');
      for (const idempotencyKey of [sendKey, ...(explanation ? [`${sendKey}:explanation`] : [])]) {
        await runBeforeDeadline(() => this.options.sensitiveMessages!.register({
          chatId: address.deliveryChatId, idempotencyKey, purpose: request.purpose
        }), providerDeadlineMs, this.monotonicNow);
      }
    } catch {
      await this.failClaim(claim.claimToken, fingerprints, 'FAILED', 'sensitive_provenance_unavailable', requestDeadlineMs);
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
    const recheckDispatch = async () => {
      await this.requireAccountAccess(providerDeadlineMs);
      const authorize = this.options.authorize;
      const purpose = request.purpose === TOPOMARE_MFA_WHATSAPP_PURPOSE ? 'login'
        : request.purpose === TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE ? 'registration' : 'recovery';
      if (!await runBeforeDeadline(() => authorize(purpose, address.identityId, request.locale, !!explanation),
        providerDeadlineMs, this.monotonicNow)) throw new Error('Account access withdrawn');
    };
    try {
      await recheckDispatch();
    } catch (error) {
      await this.failClaim(claim.claimToken, fingerprints, 'FAILED', 'account_access_disabled', requestDeadlineMs);
      throw error;
    }
    let result: OutboundSendResult;
    // The person asked for this code on the website: it isn't an unsolicited first contact.
    await markPrivateMessageRequester(address.deliveryChatId);
    try {
      result = await runBeforeDeadline(
        () => this.transport.sendText(address.deliveryChatId, text, {
          idempotencyKey: sendKey,
          sensitiveContent: 'authentication-code',
          ...hostAuthenticationCodeSend(),
          requiredProviderId: 'whatsmeow',
          requiredRemoteChatId: address.deliveryChatId,
          waitForServerAck: true,
          deliveryAckTimeoutMs: providerBudgetMs,
          requestTimeoutMs: providerBudgetMs,
          notAfter: providerNotAfter
        }),
        providerDeadlineMs,
        this.monotonicNow
      );
    } catch (error) {
      const disposition = mfaSendFailureDisposition(error);
      if (disposition.closeLogin) this.loginOpen = false;
      await this.failClaim(
        claim.claimToken,
        fingerprints,
        disposition.state,
        disposition.failureCode,
        requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
    if (
      !result.messageId
      || result.remoteChatId !== address.deliveryChatId
      || typeof result.ack !== 'number'
      || result.ack < 1
    ) {
      await this.failClaim(
        claim.claimToken, fingerprints, 'AMBIGUOUS', 'provider_receipt_invalid', requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }

    const providerAcceptedAt = parseAcceptedAt(result.acceptedAt, this.now());
    if (!providerAcceptedAt) {
      await this.failClaim(
        claim.claimToken, fingerprints, 'AMBIGUOUS', 'provider_receipt_invalid', requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
    if (explanation) {
      try {
        const budget = Math.min(this.options.config.sendTimeoutMs, Math.floor(providerDeadlineMs - this.monotonicNow()));
        if (budget < MINIMUM_PROVIDER_BUDGET_MS) throw new TopomareMfaWhatsappDeadlineError();
        await recheckDispatch();
        const reply = await runBeforeDeadline(() => this.transport.sendText(address.deliveryChatId, explanation!, {
          idempotencyKey: `${sendKey}:explanation`,
          sensitiveContent: 'authentication-code',
          ...hostAuthenticationCodeSend(),
          requiredProviderId: 'whatsmeow', requiredRemoteChatId: address.deliveryChatId,
          quotePolicy: requiredQuotePolicy(result.messageId!, address.deliveryChatId, 'OTP explanation'),
          quotedMessageText: text,
          waitForServerAck: true, deliveryAckTimeoutMs: budget, requestTimeoutMs: budget, notAfter: providerNotAfter
        }), providerDeadlineMs, this.monotonicNow);
        if (!reply.messageId || reply.remoteChatId !== address.deliveryChatId || typeof reply.ack !== 'number' || reply.ack < 1) {
          throw new Error('OTP explanation receipt is unavailable.');
        }
      } catch (error) {
        if (mfaSendFailureDisposition(error).closeLogin) this.loginOpen = false;
        await this.failClaim(claim.claimToken, fingerprints, 'AMBIGUOUS', 'explanation_outcome_unknown', requestDeadlineMs);
        throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
      }
    }
    try {
      const providerReceiptHmac = this.hmac('provider-receipt', result.messageId);
      await runBeforeDeadline(() => this.options.receipts.complete({
        whatsAppAccountId: this.whatsAppAccountId,
        purpose: request.purpose,
        challengeHmac: fingerprints.challengeHmac,
        payloadHmac: fingerprints.payloadHmac,
        claimToken: claim.claimToken,
        providerReceiptHmac,
        providerAcceptedAt
      }), requestDeadlineMs, this.monotonicNow);
      await this.auditBefore({
        ...fingerprints,
        status: 'sent',
        providerReceiptHmac
      }, requestDeadlineMs);
    } catch {
      await this.failClaim(
        claim.claimToken,
        fingerprints,
        'AMBIGUOUS',
        'receipt_completion_failed',
        requestDeadlineMs
      );
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
  }

  private fingerprints(
    request: z.infer<typeof topomareMfaWhatsappRequestSchema>,
    idempotencyKey: string
  ): DeliveryFingerprints {
    return {
      purpose: request.purpose,
      challengeHmac: this.hmac('challenge', idempotencyKey),
      recipientHmac: this.hmac('recipient', request.recipient),
      payloadHmac: this.hmac('payload', [
        request.schemaVersion,
        request.purpose,
        request.locale,
        request.recipient,
        request.code,
        request.expiresInSeconds,
        idempotencyKey
      ].join('\0')),
      accountRateHmac: this.hmac('account-rate', this.whatsAppAccountId)
    };
  }

  private hmac(domain: string, value: string): string {
    return createHmac('sha256', this.options.config.fingerprintKey)
      .update(domain, 'utf8')
      .update('\0', 'utf8')
      .update(value, 'utf8')
      .digest('hex');
  }

  private async requireAccountAccess(deadline: number): Promise<void> {
    if (this.options.websiteAccountAccess &&
      !await runBeforeDeadline(this.options.websiteAccountAccess, deadline, this.monotonicNow).catch(() => false)) {
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
  }

  private async failClaim(
    claimToken: string,
    fingerprints: DeliveryFingerprints,
    state: 'FAILED' | 'AMBIGUOUS',
    failureCode: string,
    deadlineMs: number
  ): Promise<void> {
    await settleBeforeDeadline(() => this.options.receipts.fail({
      whatsAppAccountId: this.whatsAppAccountId,
      purpose: fingerprints.purpose,
      challengeHmac: fingerprints.challengeHmac,
      payloadHmac: fingerprints.payloadHmac,
      claimToken,
      state,
      failureCode
    }), deadlineMs, this.monotonicNow);
    await this.auditBefore({
      ...fingerprints,
      status: state === 'AMBIGUOUS' ? 'ambiguous' : 'failed',
      failureCode
    }, deadlineMs);
  }

  private async auditBefore(
    input: Parameters<TopomareMfaWhatsappService['audit']>[0],
    deadlineMs: number
  ): Promise<void> {
    await settleBeforeDeadline(() => this.audit(input), deadlineMs, this.monotonicNow);
  }

  private async audit(input: {
    status: string;
    purpose?: TopomareMfaWhatsappPurpose | undefined;
    challengeHmac?: string | undefined;
    recipientHmac?: string | undefined;
    payloadHmac?: string | undefined;
    identityId?: string | undefined;
    failureCode?: string | undefined;
    providerReceiptHmac?: string | undefined;
  }): Promise<void> {
    await this.options.audit.record({
      action: input.status === 'sent' || input.status === 'replayed'
        ? 'topomare.mfaWhatsapp.delivered'
        : 'topomare.mfaWhatsapp.deliveryRejected',
      targetJson: {
        purpose: input.purpose ?? 'UNRESOLVED',
        whatsAppAccountHmac: this.hmac('audit-whatsapp-account', this.whatsAppAccountId),
        whatsAppSessionHmac: this.hmac('audit-whatsapp-session', this.whatsAppSessionId),
        runtimeBindingHmac: this.hmac('audit-runtime-binding', this.runtimeBindingId),
        ...(input.identityId
          ? { identityHmac: this.hmac('audit-resolved-identity', input.identityId) }
          : {}),
        ...(input.challengeHmac ? { challengeHmac: input.challengeHmac } : {}),
        ...(input.recipientHmac ? { recipientHmac: input.recipientHmac } : {}),
        ...(input.payloadHmac ? { payloadHmac: input.payloadHmac } : {})
      },
      metadataJson: {
        status: input.status,
        providerId: 'whatsmeow',
        ...(input.failureCode ? { failureCode: input.failureCode } : {}),
        ...(input.providerReceiptHmac ? { providerReceiptHmac: input.providerReceiptHmac } : {})
      }
    }).catch(() => undefined);
  }
}

interface DeliveryFingerprints {
  purpose: TopomareMfaWhatsappPurpose;
  challengeHmac: string;
  recipientHmac: string;
  payloadHmac: string;
  accountRateHmac: string;
  identityId?: string | undefined;
}

function idempotencyPattern(purpose: TopomareMfaWhatsappPurpose): RegExp {
  if (purpose === TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE) return /^registration-[A-Za-z0-9_-]{43}$/u;
  return purpose === TOPOMARE_MFA_WHATSAPP_PURPOSE
    ? LOGIN_IDEMPOTENCY_KEY_PATTERN
    : RECOVERY_IDEMPOTENCY_KEY_PATTERN;
}

function providerIdempotencyPrefix(purpose: TopomareMfaWhatsappPurpose): string {
  if (purpose === TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE) return 'topomare-registration-otp';
  return purpose === TOPOMARE_MFA_WHATSAPP_PURPOSE
    ? 'topomare-login-otp'
    : 'topomare-password-recovery-otp';
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function occurrences(value: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while ((offset = value.indexOf(needle, offset)) !== -1) {
    count += 1;
    offset += needle.length;
  }
  return count;
}

class TopomareMfaWhatsappDeadlineError extends Error {}

async function runBeforeDeadline<T>(
  operation: () => Promise<T>,
  deadlineMs: number,
  monotonicNow: () => number
): Promise<T> {
  const remainingMs = Math.floor(deadlineMs - monotonicNow());
  if (remainingMs < 1) throw new TopomareMfaWhatsappDeadlineError();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      operation(),
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new TopomareMfaWhatsappDeadlineError()),
          remainingMs
        );
        timeout.unref?.();
      })
    ]);
    if (monotonicNow() >= deadlineMs) {
      throw new TopomareMfaWhatsappDeadlineError();
    }
    return value;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function settleBeforeDeadline(
  operation: () => Promise<unknown>,
  deadlineMs: number,
  monotonicNow: () => number
): Promise<void> {
  try {
    await runBeforeDeadline(operation, deadlineMs, monotonicNow);
  } catch {
    // Failure/audit persistence is best effort within the bounded caller deadline.
  }
}

function parseAcceptedAt(value: string | undefined, fallback: Date): Date | undefined {
  if (value === undefined) return fallback;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}
