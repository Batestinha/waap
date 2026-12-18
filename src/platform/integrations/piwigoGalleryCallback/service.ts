import { z } from 'zod';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION,
  PiwigoAlbumObservedCallbackReceiptV1Schema,
  PiwigoAlbumObservedCallbackRequestV1Schema,
  PiwigoAlbumUploadObservedPayloadV3Schema,
  type PiwigoAlbumObservedCallbackReceiptV1
} from '@topomare/contracts';
import type { AuditLogger } from '../../audit/auditLog';
import type { PiwigoGalleryCallbackReceiptStore } from './receiptStore';
import { PiwigoGalleryCallbackReplayConflictError } from './receiptStore';
import type {
  PiwigoGalleryCallbackPrincipal,
  PiwigoGalleryCallbackTokenVerifier
} from './tokenVerifier';
import { piwigoGalleryUploadOnlyBoundary } from './contracts/uploadOnlyBoundary';

const uploadPayload = PiwigoAlbumUploadObservedPayloadV3Schema.pick({
  eventId: true, albumId: true, albumName: true, siteLabel: true, userDisplayName: true, observedAt: true, files: true
}).extend({ unitId: z.string().trim().min(1).max(200) }).strict();

export const PIWIGO_GALLERY_CALLBACK_PATH =
  piwigoGalleryUploadOnlyBoundary.inboundPiwigoCallback.path;
export const PIWIGO_GALLERY_CALLBACK_BODY_LIMIT_BYTES = 140 * 1_024;

export interface PiwigoGalleryCallbackRateLimiter {
  consume(principal: PiwigoGalleryCallbackPrincipal): void;
}

export interface PiwigoGalleryCallbackServiceOptions {
  whatsAppAccountId: string;
  tokenVerifier: PiwigoGalleryCallbackTokenVerifier;
  receipts: PiwigoGalleryCallbackReceiptStore;
  executeExternalAction(actionId: string, body: unknown): Promise<unknown>;
  audit: AuditLogger;
  rateLimiter?: PiwigoGalleryCallbackRateLimiter | undefined;
}

export class PiwigoGalleryCallbackHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly publicCode: string
  ) {
    super(publicCode);
    this.name = 'PiwigoGalleryCallbackHttpError';
  }
}

export class FixedWindowPiwigoGalleryCallbackRateLimiter implements PiwigoGalleryCallbackRateLimiter {
  private readonly windows = new Map<string, { startedAtMs: number; count: number }>();

  constructor(
    private readonly maximum: number = 120,
    private readonly windowMs: number = 60_000,
    private readonly now: () => number = Date.now
  ) {
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 10_000) {
      throw new Error('Piwigo Gallery callback rate limit is invalid.');
    }
    if (!Number.isSafeInteger(windowMs) || windowMs < 1_000 || windowMs > 60 * 60_000) {
      throw new Error('Piwigo Gallery callback rate window is invalid.');
    }
  }

  consume(principal: PiwigoGalleryCallbackPrincipal): void {
    const key = `${principal.issuer}\n${principal.clientId}\n${principal.subject}`;
    const now = this.now();
    const current = this.windows.get(key);
    if (!current || now - current.startedAtMs >= this.windowMs) {
      this.windows.set(key, { startedAtMs: now, count: 1 });
      return;
    }
    if (current.count >= this.maximum) {
      throw new PiwigoGalleryCallbackHttpError(429, 'rate_limited');
    }
    current.count += 1;
  }
}

export class PiwigoGalleryCallbackService {
  private readonly whatsAppAccountId: string;
  private readonly rateLimiter: PiwigoGalleryCallbackRateLimiter;

  constructor(private readonly options: PiwigoGalleryCallbackServiceOptions) {
    this.whatsAppAccountId = options.whatsAppAccountId.trim();
    if (!this.whatsAppAccountId) throw new Error('Piwigo Gallery callback requires an account runtime identity.');
    this.rateLimiter = options.rateLimiter ?? new FixedWindowPiwigoGalleryCallbackRateLimiter();
  }

  async authenticate(header: string | string[] | undefined): Promise<PiwigoGalleryCallbackPrincipal> {
    return await this.options.tokenVerifier.authenticateAuthorizationHeader(header);
  }

  rateLimit(principal: PiwigoGalleryCallbackPrincipal): void {
    this.rateLimiter.consume(principal);
  }

  async process(
    body: unknown,
    principal: PiwigoGalleryCallbackPrincipal
  ): Promise<PiwigoAlbumObservedCallbackReceiptV1> {
    let eventId: string | undefined;
    let unitId: string | undefined;
    let payloadSha256: string | undefined;
    let claimToken: string | undefined;
    try {
      const requestResult = PiwigoAlbumObservedCallbackRequestV1Schema.safeParse(body);
      if (!requestResult.success) {
        throw new PiwigoGalleryCallbackHttpError(400, 'invalid_request');
      }
      const request = requestResult.data;
      eventId = request.eventId;
      payloadSha256 = request.payloadSha256;
      const actualDigest = createHash('sha256').update(request.payloadJson, 'utf8').digest();
      const expectedDigest = Buffer.from(request.payloadSha256, 'hex');
      if (!timingSafeEqual(actualDigest, expectedDigest)) {
        throw new PiwigoGalleryCallbackHttpError(400, 'invalid_request');
      }

      let parsedPayload: unknown;
      try {
        parsedPayload = JSON.parse(request.payloadJson) as unknown;
      } catch {
        throw new PiwigoGalleryCallbackHttpError(400, 'invalid_request');
      }
      const payloadResult = uploadPayload.safeParse(parsedPayload);
      if (!payloadResult.success || payloadResult.data.eventId !== request.eventId) {
        throw new PiwigoGalleryCallbackHttpError(400, 'invalid_request');
      }
      unitId = payloadResult.data.unitId;

      const claim = await this.options.receipts.claim({
        whatsAppAccountId: this.whatsAppAccountId,
        eventId: request.eventId,
        payloadSha256: request.payloadSha256
      });
      if (claim.status === 'IN_PROGRESS') {
        throw new PiwigoGalleryCallbackHttpError(425, 'in_progress');
      }
      if (claim.status === 'PROCESSED') {
        const receipt = callbackReceipt(request.eventId, request.payloadSha256);
        await this.audit(principal, {
          status: 'duplicate',
          eventId: request.eventId,
          unitId,
          payloadSha256: request.payloadSha256
        });
        return receipt;
      }
      claimToken = claim.claimToken;

      await this.options.executeExternalAction(
        PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION,
        payloadResult.data
      );
      await this.options.receipts.complete({
        whatsAppAccountId: this.whatsAppAccountId,
        eventId: request.eventId,
        payloadSha256: request.payloadSha256,
        claimToken
      });
      const receipt = callbackReceipt(request.eventId, request.payloadSha256);
      await this.audit(principal, {
        status: 'processed',
        eventId: request.eventId,
        unitId,
        payloadSha256: request.payloadSha256
      });
      return receipt;
    } catch (error) {
      if (claimToken && eventId && payloadSha256) {
        await this.options.receipts.release({
          whatsAppAccountId: this.whatsAppAccountId,
          eventId,
          payloadSha256,
          claimToken
        }).catch(() => undefined);
      }
      await this.audit(principal, {
        status: 'failed',
        ...(eventId ? { eventId } : {}),
        ...(unitId ? { unitId } : {}),
        ...(payloadSha256 ? { payloadSha256 } : {}),
        failureCode: callbackFailureCode(error)
      });
      throw normalizeCallbackError(error);
    }
  }

  private async audit(
    principal: PiwigoGalleryCallbackPrincipal,
    input: {
      status: 'processed' | 'duplicate' | 'failed';
      eventId?: string | undefined;
      unitId?: string | undefined;
      payloadSha256?: string | undefined;
      failureCode?: string | undefined;
    }
  ): Promise<void> {
    await this.options.audit.record({
      ...(input.unitId ? { unitId: input.unitId } : {}),
      action: input.status === 'failed'
        ? 'piwigo.galleryCallback.failed'
        : 'piwigo.galleryCallback.processed',
      targetJson: {
        actionId: PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION,
        ...(input.eventId ? { eventId: input.eventId } : {}),
        ...(input.payloadSha256 ? { payloadSha256: input.payloadSha256 } : {})
      },
      metadataJson: {
        status: input.status,
        servicePrincipal: {
          issuer: principal.issuer,
          audience: principal.audience,
          clientId: principal.clientId,
          subject: principal.subject,
          ...(principal.tokenId ? { tokenId: principal.tokenId } : {})
        },
        ...(input.failureCode ? { failureCode: input.failureCode } : {})
      }
    });
  }
}

function callbackReceipt(
  eventId: string,
  payloadSha256: string
): PiwigoAlbumObservedCallbackReceiptV1 {
  return PiwigoAlbumObservedCallbackReceiptV1Schema.parse({
    schemaVersion: 1,
    eventId,
    payloadSha256,
    processed: true
  });
}

function callbackFailureCode(error: unknown): string {
  if (error instanceof PiwigoGalleryCallbackHttpError) return error.publicCode;
  if (error instanceof PiwigoGalleryCallbackReplayConflictError) return 'divergent_replay';
  const statusCode = errorStatusCode(error);
  if (statusCode === 403) return 'scope_unavailable';
  if (statusCode === 404) return 'action_unavailable';
  if (statusCode === 409) return 'action_conflict';
  if (statusCode === 425) return 'action_in_progress';
  return 'callback_failed';
}

function normalizeCallbackError(error: unknown): PiwigoGalleryCallbackHttpError {
  if (error instanceof PiwigoGalleryCallbackHttpError) return error;
  if (error instanceof PiwigoGalleryCallbackReplayConflictError) {
    return new PiwigoGalleryCallbackHttpError(409, 'conflict');
  }
  const statusCode = errorStatusCode(error);
  if (statusCode === 400) return new PiwigoGalleryCallbackHttpError(400, 'invalid_request');
  if (statusCode === 403) return new PiwigoGalleryCallbackHttpError(403, 'forbidden');
  if (statusCode === 409) return new PiwigoGalleryCallbackHttpError(409, 'conflict');
  if (statusCode === 425) return new PiwigoGalleryCallbackHttpError(425, 'in_progress');
  if (statusCode === 429) return new PiwigoGalleryCallbackHttpError(429, 'rate_limited');
  return new PiwigoGalleryCallbackHttpError(503, 'service_unavailable');
}

function errorStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('statusCode' in error)) return undefined;
  const value = (error as { statusCode?: unknown }).statusCode;
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}
