import { createHash } from 'node:crypto';
import { PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION } from '@topomare/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AuditRecordInput } from '../src/platform/audit/auditLog';
import {
  PiwigoGalleryCallbackReplayConflictError,
  type PiwigoGalleryCallbackClaim,
  type PiwigoGalleryCallbackReceiptStore
} from '../src/platform/integrations/piwigoGalleryCallback/receiptStore';
import {
  PiwigoGalleryCallbackHttpError,
  PiwigoGalleryCallbackService
} from '../src/platform/integrations/piwigoGalleryCallback/service';
import type {
  PiwigoGalleryCallbackPrincipal,
  PiwigoGalleryCallbackTokenVerifier
} from '../src/platform/integrations/piwigoGalleryCallback/tokenVerifier';

const EVENT_ID = `piwigo-image:${'a'.repeat(64)}`;
const OTHER_EVENT_ID = `piwigo-image:${'b'.repeat(64)}`;

describe('Piwigo Gallery callback service', () => {
  it('validates exact payload bytes, dispatches only the scoped Gallery action, and returns the contract receipt', async () => {
    const fixture = serviceFixture();
    const request = callbackRequest();

    await expect(fixture.service.process(request, PRINCIPAL)).resolves.toEqual({
      schemaVersion: 1,
      eventId: EVENT_ID,
      payloadSha256: request.payloadSha256,
      processed: true
    });
    expect(fixture.executeExternalAction).toHaveBeenCalledOnce();
    expect(fixture.executeExternalAction).toHaveBeenCalledWith(
      PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION,
      callbackPayload()
    );
    expect(fixture.auditRecords).toEqual([
      expect.objectContaining({
        scopeId: 'scope-rockdev',
        action: 'piwigo.galleryCallback.processed',
        metadataJson: expect.objectContaining({
          status: 'processed',
          servicePrincipal: PRINCIPAL
        })
      })
    ]);
  });

  it.each([
    ['malformed envelope', {}],
    ['wrong action', { ...callbackRequest(), action: 'piwigo.otherAction' }],
    ['wrong payload version', { ...callbackRequest(), payloadVersion: 2 }],
    ['digest mismatch', { ...callbackRequest(), payloadSha256: '0'.repeat(64) }],
    ['malformed payload JSON', callbackRequestFromJson('{broken')],
    ['event mismatch', callbackRequest(callbackPayload(), OTHER_EVENT_ID)]
  ])('rejects %s before external action work', async (_label, request) => {
    const fixture = serviceFixture();
    await expect(fixture.service.process(request, PRINCIPAL)).rejects.toMatchObject({
      statusCode: 400,
      publicCode: 'invalid_request'
    });
    expect(fixture.executeExternalAction).not.toHaveBeenCalled();
  });

  it('returns the exact receipt without redispatching an exact durable duplicate', async () => {
    const fixture = serviceFixture();
    const request = callbackRequest();

    const first = await fixture.service.process(request, PRINCIPAL);
    const duplicate = await fixture.service.process(request, PRINCIPAL);

    expect(duplicate).toEqual(first);
    expect(fixture.executeExternalAction).toHaveBeenCalledOnce();
    expect(fixture.auditRecords.at(-1)).toMatchObject({
      metadataJson: expect.objectContaining({ status: 'duplicate' })
    });
  });

  it('rejects a divergent replay of the same event ID without a second action', async () => {
    const fixture = serviceFixture();
    await fixture.service.process(callbackRequest(), PRINCIPAL);
    const divergent = callbackRequest(callbackPayload({ albumName: 'Different immutable bytes' }));

    await expect(fixture.service.process(divergent, PRINCIPAL)).rejects.toMatchObject({
      statusCode: 409,
      publicCode: 'conflict'
    });
    expect(fixture.executeExternalAction).toHaveBeenCalledOnce();
  });

  it('fails a missing or disabled callback scope closed and releases the claim for retry', async () => {
    const denied = Object.assign(new Error('Plugin is not enabled for scope.'), { statusCode: 403 });
    const fixture = serviceFixture({ actionError: denied });
    const request = callbackRequest();

    await expect(fixture.service.process(request, PRINCIPAL)).rejects.toMatchObject({
      statusCode: 403,
      publicCode: 'forbidden'
    });
    await expect(fixture.service.process(request, PRINCIPAL)).rejects.toBeInstanceOf(PiwigoGalleryCallbackHttpError);
    expect(fixture.executeExternalAction).toHaveBeenCalledTimes(2);
    expect(fixture.auditRecords.at(-1)).toMatchObject({
      metadataJson: expect.objectContaining({
        status: 'failed',
        failureCode: 'scope_unavailable',
        servicePrincipal: PRINCIPAL
      })
    });
  });

  it('returns 425 while an exact event is already being processed', async () => {
    const receipts = new MemoryReceiptStore();
    receipts.holdClaims = true;
    const fixture = serviceFixture({ receipts });

    await expect(fixture.service.process(callbackRequest(), PRINCIPAL)).rejects.toMatchObject({
      statusCode: 425,
      publicCode: 'in_progress'
    });
    expect(fixture.executeExternalAction).not.toHaveBeenCalled();
  });
});

const PRINCIPAL: PiwigoGalleryCallbackPrincipal = {
  issuer: 'https://id.topomare.de/realms/topomare',
  audience: 'wabp-gallery-callback',
  clientId: 'topomare-piwigo-gallery-callback',
  subject: '018f62d4-a835-7cc1-89b0-84d75c7a2b41',
  tokenId: 'token-id-1'
};

function callbackPayload(overrides: Record<string, unknown> = {}) {
  return {
    eventId: EVENT_ID,
    scopeId: 'scope-rockdev',
    albumId: 42,
    albumName: 'Coast scouting',
    siteLabel: 'Topomare Gallery',
    userDisplayName: 'Scout',
    observedAt: '2026-08-17T16:00:00Z',
    files: [{
      imageId: 91,
      filename: 'boulder.jpg',
      mimeType: 'image/jpeg',
      sha256: 'c'.repeat(64)
    }],
    ...overrides
  };
}

function callbackRequest(payload = callbackPayload(), outerEventId = EVENT_ID) {
  return callbackRequestFromJson(JSON.stringify(payload), outerEventId);
}

function callbackRequestFromJson(payloadJson: string, eventId = EVENT_ID) {
  return {
    schemaVersion: 1,
    eventId,
    action: PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION,
    payloadVersion: 3,
    payloadSha256: createHash('sha256').update(payloadJson, 'utf8').digest('hex'),
    payloadJson
  };
}

function serviceFixture(options: {
  actionError?: Error | undefined;
  receipts?: PiwigoGalleryCallbackReceiptStore | undefined;
} = {}) {
  const auditRecords: AuditRecordInput[] = [];
  const executeExternalAction = vi.fn(async () => {
    if (options.actionError) throw options.actionError;
    return { accepted: true, duplicate: false };
  });
  const service = new PiwigoGalleryCallbackService({
    whatsAppAccountId: 'account-1',
    tokenVerifier: {} as PiwigoGalleryCallbackTokenVerifier,
    receipts: options.receipts ?? new MemoryReceiptStore(),
    executeExternalAction,
    audit: {
      record: vi.fn(async (record) => {
        auditRecords.push(record);
      })
    }
  });
  return { service, executeExternalAction, auditRecords };
}

class MemoryReceiptStore implements PiwigoGalleryCallbackReceiptStore {
  private readonly rows = new Map<string, { digest: string; state: 'PROCESSING' | 'PROCESSED'; claimToken: string }>();
  holdClaims = false;

  async claim(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
  }): Promise<PiwigoGalleryCallbackClaim> {
    const key = `${input.whatsAppAccountId}:${input.eventId}`;
    const existing = this.rows.get(key);
    if (existing) {
      if (existing.digest !== input.payloadSha256) throw new PiwigoGalleryCallbackReplayConflictError();
      return existing.state === 'PROCESSED' ? { status: 'PROCESSED' } : { status: 'IN_PROGRESS' };
    }
    if (this.holdClaims) {
      this.rows.set(key, { digest: input.payloadSha256, state: 'PROCESSING', claimToken: 'held' });
      return { status: 'IN_PROGRESS' };
    }
    const claimToken = `claim-${this.rows.size + 1}`;
    this.rows.set(key, { digest: input.payloadSha256, state: 'PROCESSING', claimToken });
    return { status: 'CLAIMED', claimToken };
  }

  async complete(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
    claimToken: string;
  }): Promise<void> {
    const key = `${input.whatsAppAccountId}:${input.eventId}`;
    const existing = this.rows.get(key);
    if (!existing || existing.digest !== input.payloadSha256 || existing.claimToken !== input.claimToken) {
      throw new Error('claim mismatch');
    }
    existing.state = 'PROCESSED';
  }

  async release(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
    claimToken: string;
  }): Promise<void> {
    const key = `${input.whatsAppAccountId}:${input.eventId}`;
    const existing = this.rows.get(key);
    if (
      existing?.state === 'PROCESSING'
      && existing.digest === input.payloadSha256
      && existing.claimToken === input.claimToken
    ) {
      this.rows.delete(key);
    }
  }
}
