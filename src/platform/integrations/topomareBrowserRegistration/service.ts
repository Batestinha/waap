import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { TopomareRegistrationLinkOidcConfig } from '../topomareRegistrationLink/config';
import type { PiwigoGalleryCallbackPrincipal, PiwigoGalleryCallbackTokenVerifier } from '../piwigoGalleryCallback/tokenVerifier';
import { TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE, TopomareMfaWhatsappHttpError, type TopomareMfaWhatsappIdentityResolver, type TopomareMfaWhatsappService } from '../topomareMfaWhatsapp/service';

export const TOPOMARE_BROWSER_MEMBERSHIP_PATH = '/v1/internal/topomare-registration/membership';
export const TOPOMARE_BROWSER_OTP_PATH = '/v1/internal/topomare-registration/otp';
export const TOPOMARE_WHATSAPP_READINESS_PATH = '/v1/internal/topomare-registration/whatsapp-readiness';
export const TOPOMARE_BROWSER_READINESS_PATH = '/v1/internal/topomare-registration/browser-readiness';
export const TOPOMARE_BROWSER_BODY_LIMIT_BYTES = 2_048;
const MEMBERSHIP_HANDOFF_TTL_MS = 30_000;
const MEMBERSHIP_HANDOFF_LIMIT = 1_024;
const membershipRequest = z.object({ schemaVersion: z.literal(1), whatsappNumber: z.string().regex(/^\+[1-9][0-9]{6,14}$/u) }).strict();
const otpRequest = membershipRequest.extend({
  idempotencyKey: z.string().trim().min(1).max(512), draftId: z.string().trim().min(1).max(255),
  code: z.string().regex(/^[0-9]{8}$/u), locale: z.enum(['pt-PT', 'en']), expiresAt: z.string().datetime()
}).strict();
export interface TopomareRegistrationScope { installationId: string; scopeId: string; label: string }
interface TopomareRegistrationMembership {
  schemaVersion: 1;
  providerNamespace: string;
  identityId: string;
  whatsappNumber: string;
  capturedAt: string;
  scopes: TopomareRegistrationScope[];
}

export class TopomareBrowserRegistrationService {
  private readonly membershipHandoffs = new Map<string, {
    expiresAt: number;
    membership: TopomareRegistrationMembership;
  }>();

  constructor(private readonly options: {
    config: TopomareRegistrationLinkOidcConfig;
    tokenVerifier: PiwigoGalleryCallbackTokenVerifier;
    identities: TopomareMfaWhatsappIdentityResolver;
    isKnownContact(chatId: string): Promise<boolean>;
    eligibleScopes(identityId: string): Promise<TopomareRegistrationScope[]>;
    configuredScopes(): Promise<TopomareRegistrationScope[]>;
    otp: TopomareMfaWhatsappService;
    transportReady(): Promise<boolean>;
    now?: (() => Date) | undefined;
  }) {}

  authenticate(header: string | undefined): Promise<PiwigoGalleryCallbackPrincipal> {
    return this.options.tokenVerifier.authenticateAuthorizationHeader(header);
  }

  async assertReady(principal: PiwigoGalleryCallbackPrincipal): Promise<void> {
    this.assertPrincipal(principal);
    this.options.otp.releaseReadiness();
    if (!await this.options.otp.transportReadyBeforeDeadline(this.options.transportReady, this.options.otp.beginRequestDeadline())) {
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
  }

  async membership(raw: unknown, principal: PiwigoGalleryCallbackPrincipal) {
    this.assertPrincipal(principal);
    const input = membershipRequest.parse(raw);
    const membership = await this.resolveMembership(input.whatsappNumber);
    this.rememberMembership(membership);
    return membership;
  }

  private async resolveMembership(whatsappNumber: string): Promise<TopomareRegistrationMembership> {
    const capturedAt = this.now().toISOString();
    const address = await this.options.identities.resolveSensitiveStableIdentityReference(whatsappNumber, 'whatsmeow');
    if (address.phoneNumber?.replace(/^\+/u, '') !== whatsappNumber.slice(1)
      || !await this.options.isKnownContact(address.deliveryChatId)) {
      throw new TopomareMfaWhatsappHttpError(409, 'identity_unavailable');
    }
    const scopes = z.array(z.object({ installationId: z.string().min(1).max(255), scopeId: z.string().min(1).max(255), label: z.string().min(1).max(512) }).strict()).max(500)
      .parse(await this.options.eligibleScopes(address.identityId));
    return { schemaVersion: 1 as const, providerNamespace: this.options.config.providerNamespace,
      identityId: address.identityId, whatsappNumber, capturedAt, scopes };
  }

  async browserReadiness(principal: PiwigoGalleryCallbackPrincipal) {
    await this.assertReady(principal);
    const scopes = await this.options.configuredScopes();
    if (!scopes.length) throw new TopomareMfaWhatsappHttpError(503, 'registration_scope_unavailable');
    return { schemaVersion: 1 as const, ready: true as const, scopes };
  }

  async deliver(raw: unknown, idempotencyKey: string | undefined, principal: PiwigoGalleryCallbackPrincipal) {
    this.assertPrincipal(principal);
    const input = otpRequest.parse(raw);
    const remaining = Date.parse(input.expiresAt) - this.now().getTime();
    if (input.idempotencyKey !== idempotencyKey || remaining <= 0 || remaining > 300_000) {
      throw new TopomareMfaWhatsappHttpError(400, 'invalid_request');
    }
    // Platform obtains authoritative membership immediately before reserving a
    // send. Consume that one-time handoff instead of repeating the same live
    // group refresh inside the send deadline. A direct caller still performs
    // the complete membership check here.
    const membership = this.consumeMembership(input.whatsappNumber)
      ?? await this.resolveMembership(input.whatsappNumber);
    if (!membership.scopes.length) throw new TopomareMfaWhatsappHttpError(403, 'membership_required');

    // Provider delivery gets its complete budget after the eligibility read.
    // Live group refresh can legitimately take longer than the delivery ACK
    // budget and must not consume it before a send is attempted.
    const deadline = this.options.otp.beginRequestDeadline();
    this.options.otp.releaseReadiness();
    if (!await this.options.otp.transportReadyBeforeDeadline(this.options.transportReady, deadline)) {
      throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
    }
    await this.options.otp.process({ schemaVersion: 2, purpose: TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE,
      recipient: input.whatsappNumber, code: input.code, locale: input.locale, expiresInSeconds: 300
    }, `registration-${createHash('sha256').update(input.idempotencyKey).digest('base64url')}`, deadline, TOPOMARE_REGISTRATION_WHATSAPP_PURPOSE);
    return { schemaVersion: 1 as const, deliveryStatus: 'sent' as const, sensitive: true as const, archiveExcluded: true as const };
  }

  private rememberMembership(membership: TopomareRegistrationMembership): void {
    const now = this.now().getTime();
    for (const [number, handoff] of this.membershipHandoffs) {
      if (handoff.expiresAt <= now) this.membershipHandoffs.delete(number);
    }
    this.membershipHandoffs.delete(membership.whatsappNumber);
    while (this.membershipHandoffs.size >= MEMBERSHIP_HANDOFF_LIMIT) {
      const oldest = this.membershipHandoffs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.membershipHandoffs.delete(oldest);
    }
    this.membershipHandoffs.set(membership.whatsappNumber, {
      expiresAt: now + MEMBERSHIP_HANDOFF_TTL_MS,
      membership
    });
  }

  private consumeMembership(whatsappNumber: string): TopomareRegistrationMembership | undefined {
    const handoff = this.membershipHandoffs.get(whatsappNumber);
    this.membershipHandoffs.delete(whatsappNumber);
    return handoff && handoff.expiresAt > this.now().getTime() ? handoff.membership : undefined;
  }

  private now(): Date { return this.options.now?.() ?? new Date(); }
  private assertPrincipal(principal: PiwigoGalleryCallbackPrincipal): void {
    if (principal.issuer !== this.options.config.issuer || principal.clientId !== this.options.config.clientId) {
      throw new TopomareMfaWhatsappHttpError(403, 'registration_scope_denied');
    }
  }
}
