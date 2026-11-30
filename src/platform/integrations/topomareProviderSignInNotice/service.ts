import { createHash } from 'node:crypto';
import { markPrivateMessageRequester } from '../../transport/privateMessageSafety';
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
export const TOPOMARE_AI_AGENT_UNAVAILABLE_NOTICE_PURPOSE = 'ai_agent_unavailable' as const;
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

/** Fixed task labels; no caller-supplied text reaches the AI-agent-unavailable message. */
export const TOPOMARE_AI_AGENT_UNAVAILABLE_TASK_LABELS = {
  topo_extraction: { en: 'topo extraction', pt: 'extração de topo' },
  topo_verification: { en: 'topo verification', pt: 'verificação de topo' },
  runtime_review: { en: 'source review', pt: 'revisão da fonte' },
  candidate_review: { en: 'candidate review', pt: 'revisão de candidatos' },
  fact_correction: { en: 'fact correction', pt: 'correção de factos' },
  parser_repair: { en: 'parser repair', pt: 'reparação do extrator' },
  targeted_repair: { en: 'targeted repair', pt: 'reparação dirigida' }
} as const;
export type TopomareAiAgentUnavailableTask = keyof typeof TOPOMARE_AI_AGENT_UNAVAILABLE_TASK_LABELS;
const AI_AGENT_UNAVAILABLE_TASKS = Object.keys(TOPOMARE_AI_AGENT_UNAVAILABLE_TASK_LABELS) as [
  TopomareAiAgentUnavailableTask, ...TopomareAiAgentUnavailableTask[]
];

const recipientSchema = z.object({
  wabpIdentityId: z.string().min(1).max(255).nullable(),
  whatsappNumber: z.string().regex(/^\+[1-9][0-9]{6,14}$/u)
}).strict();

export const topomareProviderSignInRequiredRequestSchema = z.object({
  schemaVersion: z.literal(1),
  purpose: z.literal(TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PURPOSE),
  app: z.literal('rockingest'),
  idempotencyKey: z.string().regex(UUID_PATTERN),
  recipient: recipientSchema,
  providerName: z.string().regex(PROVIDER_NAME_PATTERN),
  accountName: z.string().refine(isSafeAccountName)
}).strict();

export const topomareAiAgentUnavailableRequestSchema = z.object({
  schemaVersion: z.literal(1),
  purpose: z.literal(TOPOMARE_AI_AGENT_UNAVAILABLE_NOTICE_PURPOSE),
  app: z.literal('rockingest'),
  idempotencyKey: z.string().regex(UUID_PATTERN),
  recipient: recipientSchema,
  task: z.enum(AI_AGENT_UNAVAILABLE_TASKS)
}).strict();

export const topomareProviderSignInNoticeRequestSchema = z.discriminatedUnion('purpose', [
  topomareProviderSignInRequiredRequestSchema,
  topomareAiAgentUnavailableRequestSchema
]);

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

export function renderTopomareAiAgentUnavailableNotice(input: { task: TopomareAiAgentUnavailableTask }): string {
  const label = TOPOMARE_AI_AGENT_UNAVAILABLE_TASK_LABELS[input.task];
  return `Rockingest: nenhuma conta de IA configurada consegue fazer ${label.pt} neste momento. `
    + 'O trabalho continua, mas termina sem verificação por IA e os factos ficam marcados como incertos. '
    + `Abra ${SETTINGS_URL} para iniciar sessão numa conta ou escolher outro modelo.\n\n`
    + `Rockingest: no configured AI account can do ${label.en} right now. `
    + 'Work continues, but finishes without AI verification and its facts are marked uncertain. '
    + `Open ${SETTINGS_URL} to sign in to an account or choose another model.`;
}

interface NoticeAuditTarget {
  purpose: TopomareProviderSignInNoticeRequest['purpose'];
  task?: TopomareAiAgentUnavailableTask | undefined;
  recipientSha256: string;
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
    // The rate limit is per recipient across every purpose, so this hash must not include the purpose.
    const recipientSha256 = sha256Hex(`recipient\0${request.recipient.whatsappNumber}`);
    const requestFields = [
      request.schemaVersion, request.purpose, request.app, idempotencyKey,
      request.recipient.wabpIdentityId, request.recipient.whatsappNumber
    ];
    // The purpose sits in the hashed tuple, so reusing a key for another purpose is a conflict.
    const requestSha256 = sha256Hex(JSON.stringify(request.purpose === TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PURPOSE
      ? [...requestFields, request.providerName, request.accountName]
      : [...requestFields, request.task]));
    const target: NoticeAuditTarget = {
      purpose: request.purpose,
      ...(request.purpose === TOPOMARE_AI_AGENT_UNAVAILABLE_NOTICE_PURPOSE ? { task: request.task } : {}),
      recipientSha256
    };
    const text = request.purpose === TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PURPOSE
      ? renderTopomareProviderSignInNotice(request)
      : renderTopomareAiAgentUnavailableNotice(request);
    const sendKeyPrefix = request.purpose === TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PURPOSE
      ? 'topomare-provider-sign-in:v1'
      : 'topomare-ai-agent-unavailable:v1';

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
      await this.audit('failed', target, 'receipt_unavailable');
      throw new TopomareProviderSignInNoticeHttpError(503, 'failed');
    }
    if (claim.status === 'SENT') {
      await this.audit('replayed', target);
      return { outcome: 'sent' };
    }
    if (claim.status === 'CONFLICT') {
      await this.audit('conflict', target, 'idempotency_conflict');
      throw new TopomareProviderSignInNoticeHttpError(409, 'conflict');
    }
    if (claim.status === 'RATE_LIMITED') {
      await this.audit('rate_limited', target, 'rate_limited');
      throw new TopomareProviderSignInNoticeHttpError(429, 'rate_limited');
    }
    if (claim.status === 'IN_PROGRESS') {
      throw new TopomareProviderSignInNoticeHttpError(503, 'failed');
    }
    const claimToken = claim.claimToken;
    const release = async (statusCode: number, outcome: TopomareProviderSignInNoticeOutcome, failureCode: string) => {
      await this.input.receipts.release({ idempotencyKey, claimToken }).catch(() => undefined);
      await this.audit('failed', target, failureCode);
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
    // The notice answers the person's own sign-in: it isn't an unsolicited first contact.
    await markPrivateMessageRequester(address.deliveryChatId);
    try {
      result = await this.input.transport.sendText(address.deliveryChatId, text, {
        idempotencyKey: `${sendKeyPrefix}:${idempotencyKey}`,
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
      await this.audit('failed', target, 'receipt_completion_failed');
      throw new TopomareProviderSignInNoticeHttpError(503, 'failed');
    }
    await this.audit('sent', target);
    return { outcome: 'sent' };
  }

  private async audit(status: string, target: NoticeAuditTarget, failureCode?: string): Promise<void> {
    await this.input.audit?.record({
      action: status === 'sent' || status === 'replayed'
        ? 'topomare.providerSignInNotice.delivered'
        : 'topomare.providerSignInNotice.deliveryRejected',
      targetJson: {
        purpose: target.purpose,
        ...(target.task ? { task: target.task } : {}),
        app: 'rockingest',
        recipientSha256: target.recipientSha256
      },
      metadataJson: { status, providerId: 'whatsmeow', ...(failureCode ? { failureCode } : {}) }
    }).catch(() => undefined);
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
