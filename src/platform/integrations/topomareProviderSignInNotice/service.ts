import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AuditLogger } from '../../audit/auditLog';
import type { StableIdentityAddressResolution } from '../../identity/identityAddressService';
import type { OutboundSendResult, SendTextOptions } from '../../transport/transportTypes';
import type {
  PiwigoGalleryCallbackPrincipal,
  PiwigoGalleryCallbackTokenVerifier
} from '../piwigoGalleryCallback/tokenVerifier';
import type { TopomareRegistrationLinkOidcConfig } from '../topomareRegistrationLink/config';
import type { TopomareProviderSignInNoticeReceiptStore } from './receiptStore';

export const TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PATH =
  '/v1/internal/topomare-notifications/provider-sign-in';
export const TOPOMARE_PROVIDER_SIGN_IN_NOTICE_BODY_LIMIT_BYTES = 2_048;
export const TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PURPOSE = 'provider_sign_in_required' as const;
export const TOPOMARE_PROVIDER_SIGN_IN_NOTICE_RECIPIENT_LIMIT = 6;
export const TOPOMARE_PROVIDER_SIGN_IN_NOTICE_RATE_WINDOW_MS = 24 * 60 * 60_000;
export const TOPOMARE_PROVIDER_SIGN_IN_NOTICE_SEND_TIMEOUT_MS = 10_000;
const SETTINGS_URL = 'https://rockingest.topomare.de/?view=settings';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PROVIDER_NAME_PATTERN = /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,38}[A-Za-z0-9._-])?$/u;
// Printable only: no control, format, line/paragraph separator characters.
const ACCOUNT_NAME_FORBIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/u;
const URL_SCHEME_PATTERN = /[A-Za-z][A-Za-z0-9+.-]*:\/\/|\bwww\.|[\\/]/iu;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/u;
const DOMAIN_LIKE_PATTERN = /[A-Za-z0-9-]\.[A-Za-z]{2,}/u;

function isSafeAccountName(value: string): boolean {
  if ([...value].length > 60 || value !== value.trim()) return false;
  if (ACCOUNT_NAME_FORBIDDEN_CHARACTERS.test(value) || URL_SCHEME_PATTERN.test(value)) return false;
  // An e-mail address is a common account label; any other domain-like token
  // would be auto-linked by WhatsApp and is rejected.
  return value.split(/\s+/u).every((token) => EMAIL_PATTERN.test(token) || !DOMAIN_LIKE_PATTERN.test(token));
}

export const topomareProviderSignInNoticeRequestSchema = z.object({
  schemaVersion: z.literal(1),
  purpose: z.literal(TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PURPOSE),
  app: z.literal('rockingest'),
  idempotencyKey: z.string().regex(UUID_PATTERN),
  recipient: z.object({
    wabpIdentityId: z.string().min(1).max(255).nullable(),
    whatsappNumber: z.string().regex(/^\+[1-9][0-9]{6,14}$/u)
  }).strict(),
  providerName: z.string().regex(PROVIDER_NAME_PATTERN),
  accountName: z.string().refine(isSafeAccountName)
}).strict();

export type TopomareProviderSignInNoticeRequest = z.infer<typeof topomareProviderSignInNoticeRequestSchema>;
export type TopomareProviderSignInNoticeOutcome =
  | 'sent' | 'invalid' | 'forbidden' | 'conflict' | 'recipient_unavailable' | 'rate_limited' | 'failed';

export class TopomareProviderSignInNoticeHttpError extends Error {
  constructor(readonly statusCode: number, readonly outcome: TopomareProviderSignInNoticeOutcome) {
    super(outcome);
    this.name = 'TopomareProviderSignInNoticeHttpError';
  }
}

export interface TopomareProviderSignInNoticeTransport {
  isKnownContact(wid: string, options: { requiredProviderId: 'whatsmeow' }): Promise<boolean>;
  sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult>;
}

export function renderTopomareProviderSignInNotice(input: {
  providerName: string;
  accountName: string;
}): string {
  const account = input.accountName === '' ? '' : ` “${input.accountName}”`;
  return `Rockingest: a sua conta ${input.providerName}${account} precisa de voltar a iniciar sessão. `
    + `Abra ${SETTINGS_URL} e escolha Iniciar sessão.\n\n`
    + `Rockingest: your ${input.providerName} account${account} needs signing in again. `
    + `Open ${SETTINGS_URL} and choose Sign in.`;
}

export class TopomareProviderSignInNoticeService {
  constructor(private readonly input: {
    config: TopomareRegistrationLinkOidcConfig;
    tokenVerifier: Pick<PiwigoGalleryCallbackTokenVerifier, 'authenticateAuthorizationHeader'>;
    receipts: TopomareProviderSignInNoticeReceiptStore;
    resolveNumber(number: string): Promise<StableIdentityAddressResolution>;
    transport: TopomareProviderSignInNoticeTransport;
    transportReady?: (() => Promise<boolean>) | undefined;
    audit?: AuditLogger | undefined;
    sendTimeoutMs?: number | undefined;
  }) {}

  async authenticate(header: string | undefined): Promise<PiwigoGalleryCallbackPrincipal> {
    return await this.input.tokenVerifier.authenticateAuthorizationHeader(header);
  }

  async process(
    rawRequest: unknown,
    rawIdempotencyKey: string | undefined,
    principal: PiwigoGalleryCallbackPrincipal
  ): Promise<{ outcome: 'sent' }> {
    if (principal.issuer !== this.input.config.issuer || principal.clientId !== this.input.config.clientId) {
      throw new TopomareProviderSignInNoticeHttpError(403, 'forbidden');
    }
    const parsed = topomareProviderSignInNoticeRequestSchema.safeParse(rawRequest);
    if (!parsed.success || rawIdempotencyKey !== parsed.data.idempotencyKey) {
      throw new TopomareProviderSignInNoticeHttpError(400, 'invalid');
    }
    const request = parsed.data;
    const idempotencyKey = request.idempotencyKey.toLowerCase();
    const recipientSha256 = sha256Hex(`recipient\0${request.recipient.whatsappNumber}`);
    const requestSha256 = sha256Hex(JSON.stringify([
      request.schemaVersion, request.purpose, request.app, idempotencyKey,
      request.recipient.wabpIdentityId, request.recipient.whatsappNumber,
      request.providerName, request.accountName
    ]));

    let claim;
    try {
      claim = await this.input.receipts.claim({
        idempotencyKey,
        requestSha256,
        recipientSha256,
        recipientLimit: TOPOMARE_PROVIDER_SIGN_IN_NOTICE_RECIPIENT_LIMIT,
        rateWindowMs: TOPOMARE_PROVIDER_SIGN_IN_NOTICE_RATE_WINDOW_MS
      });
    } catch {
      await this.audit('failed', recipientSha256, 'receipt_unavailable');
      throw new TopomareProviderSignInNoticeHttpError(503, 'failed');
    }
    if (claim.status === 'SENT') {
      await this.audit('replayed', recipientSha256);
      return { outcome: 'sent' };
    }
    if (claim.status === 'CONFLICT') {
      await this.audit('conflict', recipientSha256, 'idempotency_conflict');
      throw new TopomareProviderSignInNoticeHttpError(409, 'conflict');
    }
    if (claim.status === 'RATE_LIMITED') {
      await this.audit('rate_limited', recipientSha256, 'rate_limited');
      throw new TopomareProviderSignInNoticeHttpError(429, 'rate_limited');
    }
    if (claim.status === 'IN_PROGRESS') {
      throw new TopomareProviderSignInNoticeHttpError(503, 'failed');
    }
    const claimToken = claim.claimToken;
    const release = async (statusCode: number, outcome: TopomareProviderSignInNoticeOutcome, failureCode: string) => {
      await this.input.receipts.release({ idempotencyKey, claimToken }).catch(() => undefined);
      await this.audit('failed', recipientSha256, failureCode);
      return new TopomareProviderSignInNoticeHttpError(statusCode, outcome);
    };

    try {
      if (this.input.transportReady && !await this.input.transportReady()) throw new Error('transport not ready');
    } catch {
      throw await release(503, 'failed', 'transport_unavailable');
    }
    let address: StableIdentityAddressResolution;
    try {
      address = await this.input.resolveNumber(request.recipient.whatsappNumber);
    } catch {
      throw await release(409, 'recipient_unavailable', 'recipient_unavailable');
    }
    if (
      address.phoneNumber?.replace(/^\+/u, '') !== request.recipient.whatsappNumber.slice(1)
      || (request.recipient.wabpIdentityId !== null && address.identityId !== request.recipient.wabpIdentityId)
    ) {
      throw await release(409, 'recipient_unavailable', 'recipient_mismatch');
    }
    let known: boolean;
    try {
      known = await this.input.transport.isKnownContact(address.deliveryChatId, { requiredProviderId: 'whatsmeow' });
    } catch {
      throw await release(503, 'failed', 'contact_check_failed');
    }
    if (!known) throw await release(409, 'recipient_unavailable', 'recipient_not_known');

    const timeoutMs = this.input.sendTimeoutMs ?? TOPOMARE_PROVIDER_SIGN_IN_NOTICE_SEND_TIMEOUT_MS;
    let result: OutboundSendResult;
    try {
      result = await this.input.transport.sendText(address.deliveryChatId, renderTopomareProviderSignInNotice(request), {
        idempotencyKey: `topomare-provider-sign-in:v1:${idempotencyKey}`,
        requiredProviderId: 'whatsmeow',
        requiredRemoteChatId: address.deliveryChatId,
        waitForServerAck: true,
        deliveryAckTimeoutMs: timeoutMs,
        requestTimeoutMs: timeoutMs
      });
    } catch {
      throw await release(503, 'failed', 'send_failed');
    }
    if (!result.messageId || result.remoteChatId !== address.deliveryChatId || typeof result.ack !== 'number' || result.ack < 1) {
      throw await release(503, 'failed', 'provider_receipt_invalid');
    }
    try {
      await this.input.receipts.complete({ idempotencyKey, claimToken, providerMessageId: result.messageId });
    } catch {
      // The message was delivered. Leave the claim to expire: a retry re-claims it
      // and reuses the deterministic provider send key instead of a fresh send.
      await this.audit('failed', recipientSha256, 'receipt_completion_failed');
      throw new TopomareProviderSignInNoticeHttpError(503, 'failed');
    }
    await this.audit('sent', recipientSha256);
    return { outcome: 'sent' };
  }

  private async audit(status: string, recipientSha256: string, failureCode?: string): Promise<void> {
    await this.input.audit?.record({
      action: status === 'sent' || status === 'replayed'
        ? 'topomare.providerSignInNotice.delivered'
        : 'topomare.providerSignInNotice.deliveryRejected',
      targetJson: { purpose: TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PURPOSE, app: 'rockingest', recipientSha256 },
      metadataJson: { status, providerId: 'whatsmeow', ...(failureCode ? { failureCode } : {}) }
    }).catch(() => undefined);
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
