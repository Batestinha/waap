import { federatedAccountColumns, federatedAccountWhere, federatedLinkAccountId } from '../../identity/federatedSubjectLink';
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import type {
  PiwigoGalleryCallbackPrincipal,
  PiwigoGalleryCallbackTokenVerifier
} from '../piwigoGalleryCallback/tokenVerifier';
import type { TopomareRegistrationLinkOidcConfig } from './config';


const requestSchema = z.object({
  schemaVersion: z.literal(1),
  idempotencyKey: z.string().trim().min(1).max(512),
  providerNamespace: z.string().min(1).max(255),
  wabpIdentityId: z.string().min(1).max(255),
  topomareUserId: z.string().uuid(),
  keycloakIssuer: z.string().url(),
  keycloakSubject: z.string().uuid()
}).strict();

export class TopomareRegistrationLinkHttpError extends Error {
  constructor(readonly statusCode: number, readonly publicCode: string) {
    super(publicCode);
    this.name = 'TopomareRegistrationLinkHttpError';
  }
}

export class TopomareRegistrationLinkService {
  constructor(private readonly input: {
    config: TopomareRegistrationLinkOidcConfig;
    tokenVerifier: PiwigoGalleryCallbackTokenVerifier;
    db?: PrismaClient | undefined;
    authorize?: ReturnType<typeof import('../accountDelivery').accountPolicy> | undefined;
    websiteAccountAccess?: () => Promise<boolean>;
    resolveNumber?: ((number: string) => Promise<{ identityId: string; phoneNumber?: string | null | undefined; deliveryChatId: string }>) | undefined;
    isKnownContact?: ((chatId: string) => Promise<boolean>) | undefined;
  }) {}

  async authenticate(header: string | undefined): Promise<PiwigoGalleryCallbackPrincipal> {
    return await this.input.tokenVerifier.authenticateAuthorizationHeader(header);
  }

  async resolveWhatsapp(raw: unknown, principal: PiwigoGalleryCallbackPrincipal) {
    if (this.input.websiteAccountAccess && !await this.input.websiteAccountAccess()) throw new TopomareRegistrationLinkHttpError(403, 'link_scope_denied');
    const input = z.object({ schemaVersion: z.literal(1), whatsappNumber: z.string().regex(/^\+[1-9][0-9]{7,14}$/u),
      idempotencyKey: z.string().min(1).max(512) }).strict().parse(raw);
    if (principal.issuer !== this.input.config.issuer || principal.clientId !== this.input.config.clientId) {
      throw new TopomareRegistrationLinkHttpError(403, 'link_scope_denied');
    }
    if (!this.input.resolveNumber || !this.input.isKnownContact) throw new TopomareRegistrationLinkHttpError(503, 'service_unavailable');
    const address = await this.input.resolveNumber(input.whatsappNumber);
    if (address.phoneNumber?.replace(/^\+/u, '') !== input.whatsappNumber.slice(1)
      || !await this.input.isKnownContact(address.deliveryChatId)) throw new TopomareRegistrationLinkHttpError(409, 'identity_unavailable');
    if (this.input.authorize && !await this.input.authorize('resolve', address.identityId))
      throw new TopomareRegistrationLinkHttpError(403, 'link_scope_denied');
    return { schemaVersion: 1, identityId: address.identityId, whatsappNumber: input.whatsappNumber };
  }

  async process(
    rawRequest: unknown,
    rawIdempotencyKey: string | undefined,
    principal: PiwigoGalleryCallbackPrincipal
  ): Promise<void> {
    if (this.input.websiteAccountAccess && !await this.input.websiteAccountAccess()) throw new TopomareRegistrationLinkHttpError(403, 'link_scope_denied');
    const request = requestSchema.parse(rawRequest);
    if (rawIdempotencyKey !== request.idempotencyKey) {
      throw new TopomareRegistrationLinkHttpError(400, 'invalid_request');
    }
    if (
      request.providerNamespace !== this.input.config.providerNamespace
      || request.keycloakIssuer !== this.input.config.issuer
      || principal.issuer !== this.input.config.issuer
      || principal.clientId !== this.input.config.clientId
    ) {
      throw new TopomareRegistrationLinkHttpError(403, 'link_scope_denied');
    }
    const requestSha256 = createHash('sha256')
      .update(JSON.stringify(request), 'utf8')
      .digest('hex');
    const db = this.input.db ?? prisma;
    await db.$transaction(async (transaction) => {
      // Advisory locks return void, which Prisma cannot deserialize as a query row.
      await transaction.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended('topomare-registration-link', 0))
      `;
      if (this.input.authorize && !await this.input.authorize('link', request.wabpIdentityId))
        throw new TopomareRegistrationLinkHttpError(403, 'link_scope_denied');
      const priorReceipt = await transaction.topomareRegistrationLinkReceipt.findUnique({
        where: { idempotencyKey: request.idempotencyKey }
      });
      if (priorReceipt) {
        if (priorReceipt.requestSha256 !== requestSha256) {
          throw new TopomareRegistrationLinkHttpError(409, 'idempotency_conflict');
        }
        return;
      }
      const identity = await transaction.waIdentity.findUnique({
        where: { id: request.wabpIdentityId },
        select: { id: true }
      });
      if (!identity) throw new TopomareRegistrationLinkHttpError(409, 'identity_missing');
      const existing = await transaction.federatedSubjectLink.findUnique({
        where: {
          issuer_identityId: {
            issuer: request.keycloakIssuer,
            identityId: request.wabpIdentityId
          }
        }
      });
      if (existing) {
        if (
          existing.subject === request.keycloakSubject
          && federatedLinkAccountId(existing).toLowerCase() === request.topomareUserId.toLowerCase()
          && existing.revokedAt === null
        ) {
          await transaction.topomareRegistrationLinkReceipt.create({
            data: { idempotencyKey: request.idempotencyKey, requestSha256 }
          });
          return;
        }
        throw new TopomareRegistrationLinkHttpError(409, 'link_collision');
      }
      const subjectCollision = await transaction.federatedSubjectLink.findFirst({
        where: {
          issuer: request.keycloakIssuer,
          subject: request.keycloakSubject,
          revokedAt: null
        },
        select: { identityId: true, accountId: true }
      });
      const userCollision = await transaction.federatedSubjectLink.findFirst({
        where: {
          issuer: request.keycloakIssuer,
          ...federatedAccountWhere(request.topomareUserId),
          revokedAt: null
        },
        select: { identityId: true, subject: true }
      });
      if (subjectCollision || userCollision) {
        throw new TopomareRegistrationLinkHttpError(409, 'link_collision');
      }
      await transaction.federatedSubjectLink.create({
        data: {
          issuer: request.keycloakIssuer,
          subject: request.keycloakSubject,
          ...federatedAccountColumns(request.topomareUserId),
          identityId: request.wabpIdentityId,
          verifiedAt: new Date()
        }
      });
      await transaction.auditLog.create({
        data: {
          action: 'identity.federated_subject.provision',
          targetJson: {
            schemaVersion: 1,
            identityId: request.wabpIdentityId,
            topomareUserId: request.topomareUserId,
            issuer: request.keycloakIssuer
          },
          metadataJson: {
            schemaVersion: 1,
            idempotencyKey: request.idempotencyKey,
            serviceClientId: principal.clientId
          }
        }
      });
      await transaction.topomareRegistrationLinkReceipt.create({
        data: { idempotencyKey: request.idempotencyKey, requestSha256 }
      });
    });
  }
}
