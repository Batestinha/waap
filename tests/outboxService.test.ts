import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  OutboxDeliveryClass,
  OutboxStatus,
  type OutboxMessage
} from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  INTERACTIVE_FAIRNESS_BURST,
  MAX_OUTBOX_ATTEMPTS,
  OUTBOX_RETRY_DELAY_MS,
  OutboxService
} from '../src/platform/outbox/outboxService';
import type { TransportAdapter } from '../src/platform/transport/transportTypes';
import { bindMessageSlotDelivery } from '../src/platform/delivery/deliverMessageSlot';
import { PrivateMessageHeldError } from '../src/platform/transport/privateMessageSafety';
import { TransportGroupNotFoundError } from '../src/platform/transport/transportErrors';

const SELECTED_AT = new Date('2026-09-01T10:00:00.000Z');
const SENT_AT = new Date('2026-09-01T10:00:00.125Z');

describe('OutboxService delivery selection', () => {
  it('passes the operator text preview to the transport', async () => {
    const urlPreview = { url: 'https://example.test/map', title: 'Trail map', description: 'Route and stops' };
    const text = `See ${urlPreview.url}`;
    const row = outboxRow({ payloadJson: { kind: 'operator-message', operatorPrincipalId: 'owner', requestId: 'request',
      content: { kind: 'text', text, urlPreview } } });
    const transport = transportMock();
    await expect(outboxService(sendDb(row)).sendNext(transport)).resolves.toMatchObject({ kind: 'sent' });
    expect(transport.sendText).toHaveBeenCalledExactlyOnceWith(row.chatId, text, expect.objectContaining({ urlPreview }));
  });

  it('passes the same operator event call and request key across delivery attempts', async () => {
    const startsAt = '2026-09-02T18:00:00.000Z';
    const row = outboxRow({ chatId: 'group@g.us', deliveryClass: OutboxDeliveryClass.INTERACTIVE, payloadJson: {
      kind: 'operator-message', operatorPrincipalId: 'owner', requestId: 'request',
      content: { kind: 'event', title: 'Town hall', startsAt, timezone: 'Europe/Lisbon', call: 'voice' },
    } });
    const transport = transportMock();
    await outboxService(sendDb(row)).sendNext(transport);
    await outboxService(sendDb(row)).sendNext(transport);
    expect(transport.sendScheduledEvent).toHaveBeenCalledTimes(2);
    expect(transport.sendScheduledEvent).toHaveBeenCalledWith(row.chatId, expect.objectContaining({
      startsAt: new Date(startsAt), title: 'Town hall', call: 'voice',
    }), 'console:runtime-1:request');
    const calls = vi.mocked(transport.sendScheduledEvent).mock.calls;
    expect(calls[0]).toEqual(calls[1]);
  });

  it.each(['accepted', 'rejected', 'retention failure'])('records the outcome of an operator sticker send with %s', async outcome => {
    const path = resolve('tests/outboxService.test.ts');
    const buffer = await readFile(path);
    const attachment = { id: 'sticker', path, sha256: createHash('sha256').update(buffer).digest('hex'),
      filename: 'sticker.webp', mimeType: 'image/webp' };
    const row = outboxRow({ operatorPrincipalId: 'owner', deliveryClass: OutboxDeliveryClass.INTERACTIVE, payloadJson: {
      kind: 'operator-message', operatorPrincipalId: 'owner', requestId: 'request',
      content: { kind: 'sticker', attachmentId: attachment.id },
    } });
    const transport = transportMock();
    transport.sendMedia = vi.fn(async () => {
      if (outcome === 'rejected') throw new Error('Rejected');
      return { messageId: 'sticker-message' };
    });
    const base = {
      ...sendDb(row),
      $queryRaw: vi.fn(),
      runtimeBinding: { findUnique: vi.fn(async () => ({ whatsAppAccountId: 'account' })) },
      runtimeSetting: { findUnique: vi.fn(async () => null), upsert: vi.fn() },
      operatorConsoleAttachment: { findFirst: vi.fn(async () => attachment), updateMany: vi.fn() },
    };
    const db = { ...base, $transaction: vi.fn(async (run: (tx: typeof base) => unknown) => {
      if (outcome === 'retention failure') throw new Error('Retention store unavailable');
      return run(base);
    }) };
    const result = await outboxService(db).sendNext(transport);
    if (outcome === 'rejected') {
      expect(result.kind).toBe('failed');
      expect(db.$transaction).not.toHaveBeenCalled();
    } else {
      expect(result.kind).toBe('sent');
      expect(db.$transaction).toHaveBeenCalledOnce();
      expect(db.outboxMessage.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: 'SENT', providerMessageId: 'sticker-message' }),
      }));
    }
    if (outcome === 'accepted') expect(db.runtimeSetting.upsert).toHaveBeenCalledOnce();
    else expect(db.runtimeSetting.upsert).not.toHaveBeenCalled();
  });

  it.each(['media', 'document'])('passes operator caption mentions to the %s transport', async kind => {
    const path = resolve('tests/outboxService.test.ts');
    const buffer = await readFile(path);
    const file = { filename: 'trail.jpg', mimeType: 'image/jpeg', buffer };
    const caption = 'Hello @123';
    const mentionedWids = ['123@lid'];
    const row = outboxRow({ chatId: 'group@g.us', payloadJson: {
      kind: 'operator-message', operatorPrincipalId: 'owner', requestId: 'request',
      content: { kind, attachmentId: 'attachment', caption, mentionedWids, mentionAll: true }
    } });
    const db = {
      ...sendDb(row),
      operatorConsoleAttachment: { findFirst: vi.fn(async () => ({
        path, sha256: createHash('sha256').update(buffer).digest('hex'), filename: file.filename, mimeType: file.mimeType
      })) }
    };
    const transport = transportMock();
    const send = vi.fn(async () => ({ messageId: 'sent' }));
    if (kind === 'media') transport.sendMedia = send;
    else transport.sendDocument = send;

    await expect(outboxService(db).sendNext(transport)).resolves.toMatchObject({ kind: 'sent' });
    expect(send).toHaveBeenCalledExactlyOnceWith(row.chatId, file, expect.objectContaining({ caption, mentionedWids, mentionAll: true }));
  });

  it('keeps captions on their album members and puts a required quote on the parent', async () => {
    const path = resolve('tests/outboxService.test.ts');
    const buffer = await readFile(path);
    const files = [
      { id: 'video', mimeType: 'video/mp4', filename: 'trail.mp4' },
      { id: 'photo', mimeType: 'image/jpeg', filename: 'trail.jpg' }
    ].map(file => ({ ...file, path, sizeBytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex') }));
    const first = { caption: 'Meet @123', mentionedWids: ['123@lid'], mentionAll: true };
    const quotedMessageId = 'false_group@g.us_original_123@lid';
    const row = outboxRow({ chatId: 'group@g.us', payloadJson: {
      kind: 'operator-message', operatorPrincipalId: 'owner', requestId: 'request',
      content: { kind: 'album', attachmentIds: ['photo', 'video'], itemCaptions: [first, { caption: 'Trail' }], quotedMessageId }
    } });
    type Receipt = { status: string; payloadJson: unknown };
    const receipts = new Map<string, Receipt>();
    const whereId = (id: string) => receipts.get(id)!;
    const db = { ...sendDb(row), operatorConsoleAttachment: { findMany: vi.fn(async () => files) }, jobRecord: {
      createMany: vi.fn(async ({ data: [intent] }) => {
        if (receipts.has(intent.id)) return { count: 0 };
        receipts.set(intent.id, intent);
        return { count: 1 };
      }),
      findUniqueOrThrow: vi.fn(async ({ where }) => whereId(where.id)),
      update: vi.fn(async ({ where, data }) => Object.assign(whereId(where.id), data)),
      updateMany: vi.fn(async ({ where, data }) => {
        const receipt = whereId(where.id);
        if (receipt.status !== where.status) return { count: 0 };
        receipt.status = data.status;
        return { count: 1 };
      })
    } };
    const send = vi.fn(async () => ({ messageId: 'sent' }))
      .mockResolvedValueOnce({ messageId: 'parent' }).mockResolvedValueOnce({ messageId: 'first' })
      .mockRejectedValueOnce(new TransportGroupNotFoundError());
    const transport = Object.assign(transportMock(), { sendNativeAlbumPart: send });
    const service = outboxService(db);
    await expect(service.sendNext(transport)).resolves.toMatchObject({ kind: 'failed' });
    await expect(service.sendNext(transport)).resolves.toMatchObject({ kind: 'sent' });
    const last = [row.chatId, 'request', { kind: 'item', index: 1, filename: 'trail.mp4', mimeType: 'video/mp4', buffer, caption: 'Trail' }];
    expect(send.mock.calls).toEqual([
      [row.chatId, 'request', { kind: 'parent', images: 1, videos: 1, quotedMessageId,
        quotePolicy: { mode: 'required', messageId: quotedMessageId, sourceChatId: row.chatId } }],
      [row.chatId, 'request', { kind: 'item', index: 0, filename: 'trail.jpg', mimeType: 'image/jpeg', buffer, ...first }],
      last, last
    ]);
  });

  it('passes a required quote for an existing operator outbox payload and surfaces the send failure', async () => {
    const quotedChatId = 'group@g.us';
    const quotedMessageId = 'false_group@g.us_original_123@lid';
    const row = outboxRow({ chatId: '123@lid', payloadJson: {
      kind: 'operator-message', operatorPrincipalId: 'owner', requestId: 'request',
      content: { kind: 'text', text: 'Private reply', quotedMessageId, quotedChatId }
    } });
    const transport = transportMock();
    const message = 'The required quoted message is unavailable. Nothing was sent.';
    vi.mocked(transport.sendText).mockRejectedValueOnce(new Error(message));
    const db = sendDb(row);

    await expect(outboxService(db).sendNext(transport)).resolves.toMatchObject({ kind: 'failed', error: message });
    expect(transport.sendText).toHaveBeenCalledExactlyOnceWith(row.chatId, 'Private reply', expect.objectContaining({
      quotedMessageId, quotePolicy: { mode: 'required', messageId: quotedMessageId, sourceChatId: quotedChatId }
    }));
    expect(db.outboxMessage.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: OutboxStatus.FAILED, lastError: message })
    }));
  });
  it('pins a retried continuation invitation to its private chat and stable provider key', async () => {
    const row = outboxRow({
      chatId: '123@lid', status: OutboxStatus.RETRYING, attempts: 1,
      payloadJson: { kind: 'text', text: 'Continue?', continuationOfferId: 'offer',
        privateDeliveryFallback: { chatId: 'origin@g.us', mentionedWids: [] } }
    });
    const transport = transportMock();
    const db = sendDb(row);
    const allowContinuationOffer = vi.fn(async () => true);
    const service = outboxService(db, { allowContinuationOffer });
    await expect(service.sendNext(transport)).resolves.toMatchObject({ kind: 'sent' });
    expect(allowContinuationOffer).toHaveBeenCalledExactlyOnceWith('offer', row.chatId);
    expect(transport.sendText).toHaveBeenCalledExactlyOnceWith(row.chatId, 'Continue?', {
      requiredRemoteChatId: row.chatId, idempotencyKey: 'flow-continuation/offer'
    });
    expect(db.outboxMessage.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: OutboxStatus.SENT, providerMessageId: 'message-1' })
    }));
  });

  it.each(['', 'Stolen.'])('keeps the triggering sticker quote on a taunt with text %j', async (text) => {
    const key = 'official.sticker-thief.announce.line.1';
    const unitId = 'scope-1';
    const quotedMessageId = 'false_group@g.us_trigger_member@lid';
    const quotePolicy = { mode: 'required', messageId: quotedMessageId, sourceChatId: 'group@g.us' };
    const quote = { quotedMessageId, quotePolicy };
    const row = outboxRow({ chatId: 'group@g.us', payloadJson: {
      kind: 'text', text, messageSlot: { key, unitId }, idempotencyKey: 'announcement', ...quote
    } });
    const path = resolve('tests/outboxService.test.ts');
    const buffer = await readFile(path);
    const db = {
      ...sendDb(row),
      unit: { findUnique: vi.fn().mockResolvedValue(null) },
      runtimeSetting: { findUnique: vi.fn(async () => ({ valueJson: { version: 1, slots: { [key]: [{
        id: 'd7ecd56b-8dff-46fb-90b8-54829c1c0c0b', kind: 'sticker', placement: 'after',
        mediaId: '430d4782-aee7-4087-952f-63bdc67c84a2'
      }, {
        id: 'baf52945-2bee-4c26-a54b-8a8a1a0d0af5', kind: 'sticker', placement: 'after',
        mediaId: '430d4782-aee7-4087-952f-63bdc67c84a2'
      }] } } })) },
      operatorConsoleAttachment: { findFirst: vi.fn(async () => ({
        path, sha256: createHash('sha256').update(buffer).digest('hex'), filename: 'sticker.webp', mimeType: 'image/webp'
      })) }
    };
    const transport = transportMock();
    const sendText = transport.sendText;
    const sendMedia = vi.fn(async () => ({ messageId: 'sticker-1' }));
    transport.sendMedia = sendMedia;
    const slotTransport = bindMessageSlotDelivery(transport, {
      db: db as never, runtimeBindingId: row.runtimeBindingId, whatsAppAccountId: 'account-1'
    });

    await expect(outboxService(db).sendNext(slotTransport)).resolves.toMatchObject({ kind: 'sent' });
    if (text) {
      expect(sendText).toHaveBeenCalledExactlyOnceWith(row.chatId, text, { idempotencyKey: 'announcement:slot:0', ...quote });
    } else {
      expect(sendText).not.toHaveBeenCalled();
    }
    const file = { buffer, filename: 'sticker.webp', mimeType: 'image/webp' };
    expect(sendMedia.mock.calls).toEqual([
      [row.chatId, file, { sticker: true, idempotencyKey: text ? 'announcement:slot:1' : 'announcement:slot:0', ...(text ? {} : quote) }],
      [row.chatId, file, { sticker: true, idempotencyKey: text ? 'announcement:slot:2' : 'announcement:slot:1' }]
    ]);
  });

  it('restores a persisted native preview together with the stable send and quote', async () => {
    const urlPreview = { url: 'https://chatarchive.topomare.de', title: 'Archive', description: 'Your history' };
    const row = outboxRow({ payloadJson: { kind: 'text', text: urlPreview.url, idempotencyKey: 'notice', quotedMessageId: 'origin', urlPreview } });
    const transport = transportMock();
    await outboxService(sendDb(row)).sendNext(transport);
    expect(transport.sendText).toHaveBeenCalledWith(row.chatId, urlPreview.url, { idempotencyKey: 'notice', quotedMessageId: 'origin', urlPreview });
  });

  it('rechecks a guarded private text on retry and stops when the member opted out', async () => {
    const guard = { pluginId: 'official.onboarding', unitId: 'community-a', input: { identityId: 'member', edition: 2, attempt: 1 } };
    const row = outboxRow({ status: OutboxStatus.RETRYING, attempts: 1, payloadJson: { kind: 'text', text: 'An update', deliveryGuard: guard } });
    const allowed = vi.fn(async () => false);
    const transport = transportMock();
    const service = outboxService(sendDb(row), { allowPluginDelivery: allowed });
    await expect(service.sendNext(transport)).resolves.toMatchObject({ kind: 'failed' });
    expect(allowed).toHaveBeenCalledWith(guard, row.chatId);
    expect(transport.sendText).not.toHaveBeenCalled();
  });

  it('prefers interactive output over an older background row', async () => {
    const background = outboxRow({
      id: 'background-old',
      deliveryClass: OutboxDeliveryClass.BACKGROUND,
      createdAt: new Date('2026-09-01T09:00:00.000Z')
    });
    const interactive = outboxRow({
      id: 'interactive-new',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      createdAt: new Date('2026-09-01T09:59:59.000Z')
    });
    const findFirst = vi.fn(async ({ where }: { where: { deliveryClass?: OutboxDeliveryClass } }) =>
      where.deliveryClass === OutboxDeliveryClass.INTERACTIVE ? interactive : background
    );
    const db = sendDb(interactive, { findFirst });
    const transport = transportMock();
    const service = outboxService(db, { times: [SELECTED_AT, SENT_AT] });

    await expect(service.sendNext(transport)).resolves.toMatchObject({
      kind: 'sent',
      outboxId: interactive.id,
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      attempts: 1,
      dwellMs: SENT_AT.getTime() - interactive.createdAt.getTime()
    });

    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        runtimeBindingId: 'runtime-1',
        deliveryClass: OutboxDeliveryClass.INTERACTIVE
      }),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    expect(transport.sendText).toHaveBeenCalledWith(interactive.chatId, 'hello', {});
  });

  it('uses createdAt then id as the deterministic FIFO order within a class', async () => {
    const row = outboxRow({ deliveryClass: OutboxDeliveryClass.INTERACTIVE });
    const db = sendDb(row);
    const service = outboxService(db);

    await service.sendNext(transportMock());

    expect(db.outboxMessage.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ deliveryClass: OutboxDeliveryClass.INTERACTIVE }),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    }));
  });

  it('gives one background row a turn after eight consecutive interactive sends', async () => {
    const background = outboxRow({
      id: 'background',
      deliveryClass: OutboxDeliveryClass.BACKGROUND
    });
    const interactive = outboxRow({
      id: 'interactive',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE
    });
    let deliveredBackground = false;
    const findFirst = vi.fn(async ({ where }: { where: { deliveryClass?: OutboxDeliveryClass } }) => {
      if (where.deliveryClass === OutboxDeliveryClass.BACKGROUND && !deliveredBackground) {
        deliveredBackground = true;
        return background;
      }
      return where.deliveryClass === OutboxDeliveryClass.INTERACTIVE ? interactive : null;
    });
    const db = sendDb(background, {
      findFirst,
      findMany: vi.fn(async () => Array.from(
        { length: INTERACTIVE_FAIRNESS_BURST },
        () => ({ deliveryClass: OutboxDeliveryClass.INTERACTIVE })
      ))
    });
    const service = outboxService(db, {
      times: [SELECTED_AT, SENT_AT, SELECTED_AT, SENT_AT]
    });

    await expect(service.recoverDeliveryFairness()).resolves.toBe(INTERACTIVE_FAIRNESS_BURST);
    await expect(service.sendNext(transportMock())).resolves.toMatchObject({
      kind: 'sent',
      outboxId: 'background'
    });
    await expect(service.sendNext(transportMock())).resolves.toMatchObject({
      kind: 'sent',
      outboxId: 'interactive'
    });

    expect(findFirst.mock.calls[0]?.[0]).toMatchObject({
      where: { deliveryClass: OutboxDeliveryClass.BACKGROUND }
    });
    expect(findFirst.mock.calls[1]?.[0]).toMatchObject({
      where: { deliveryClass: OutboxDeliveryClass.INTERACTIVE }
    });
  });

  it('processes only one message in a delivery turn', async () => {
    const row = outboxRow({ deliveryClass: OutboxDeliveryClass.INTERACTIVE });
    const db = sendDb(row);
    const transport = transportMock();
    const service = outboxService(db);

    await expect(service.sendNext(transport)).resolves.toMatchObject({ kind: 'sent' });

    expect(db.outboxMessage.findFirst).toHaveBeenCalledTimes(1);
    expect(transport.sendText).toHaveBeenCalledTimes(1);
  });

  it('skips a row when another consumer already claimed it', async () => {
    const row = outboxRow({ deliveryClass: OutboxDeliveryClass.INTERACTIVE });
    const db = sendDb(row, { updateMany: vi.fn(async () => ({ count: 0 })) });
    const transport = transportMock();
    const service = outboxService(db);

    await expect(service.sendNext(transport)).resolves.toMatchObject({
      kind: 'claim-lost',
      outboxId: row.id,
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      attempts: 1
    });

    expect(transport.sendText).not.toHaveBeenCalled();
    expect(db.outboxMessage.update).not.toHaveBeenCalled();
  });
});

describe('OutboxService durable retry eligibility', () => {
  it('excludes future retries from sendable selection and exposes the next wake time', async () => {
    const future = new Date(SELECTED_AT.getTime() + 30_000);
    const findFirst = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ nextAttemptAt: future });
    const db = {
      outboxMessage: {
        findFirst,
        count: vi.fn(async () => 0)
      }
    };
    const service = outboxService(db, { times: [SELECTED_AT] });

    await expect(service.sendNext(transportMock())).resolves.toEqual({ kind: 'empty' });
    await expect(service.nextRetryAt(SELECTED_AT)).resolves.toEqual(future);

    expect(findFirst.mock.calls[0]?.[0]).toMatchObject({
      where: {
        deliveryClass: OutboxDeliveryClass.INTERACTIVE,
        AND: expect.arrayContaining([{
          OR: [
            { nextAttemptAt: null },
            { nextAttemptAt: { lte: SELECTED_AT } }
          ]
        }])
      }
    });
    expect(findFirst.mock.calls[2]?.[0]).toEqual({
      where: {
        runtimeBindingId: 'runtime-1',
        status: OutboxStatus.RETRYING,
        attempts: { lt: MAX_OUTBOX_ATTEMPTS },
        nextAttemptAt: { gt: SELECTED_AT }
      },
      orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: { nextAttemptAt: true }
    });
  });

  it('persists a 60-second retry after a transient provider failure', async () => {
    const row = outboxRow({
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      attempts: 1
    });
    const db = sendDb(row);
    const transport = transportMock();
    vi.mocked(transport.sendText).mockRejectedValueOnce(new Error('provider unavailable'));
    const service = outboxService(db, { times: [SELECTED_AT, SENT_AT] });
    const nextAttemptAt = new Date(SENT_AT.getTime() + OUTBOX_RETRY_DELAY_MS);

    await expect(service.sendNext(transport)).resolves.toEqual({
      kind: 'retry-scheduled',
      outboxId: row.id,
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      attempts: 2,
      dwellMs: SENT_AT.getTime() - row.createdAt.getTime(),
      nextAttemptAt,
      error: 'provider unavailable'
    });

    expect(db.outboxMessage.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: {
        status: OutboxStatus.RETRYING,
        nextAttemptAt,
        lastError: 'provider unavailable'
      }
    });
  });

  it('stops automatically after the fifth failed attempt', async () => {
    const row = outboxRow({ attempts: MAX_OUTBOX_ATTEMPTS - 1 });
    const db = sendDb(row);
    const transport = transportMock();
    vi.mocked(transport.sendText).mockRejectedValueOnce(new Error('still unavailable'));
    const service = outboxService(db, { times: [SELECTED_AT, SENT_AT] });

    await expect(service.sendNext(transport)).resolves.toMatchObject({
      kind: 'failed',
      attempts: MAX_OUTBOX_ATTEMPTS,
      error: 'still unavailable'
    });

    expect(db.outboxMessage.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: {
        status: OutboxStatus.FAILED,
        nextAttemptAt: null,
        lastError: 'still unavailable'
      }
    });
  });

  it('fails at once, without retries, when the group no longer exists (12-04)', async () => {
    const row = outboxRow({ attempts: 0 });
    const db = sendDb(row);
    const transport = transportMock();
    vi.mocked(transport.sendText).mockRejectedValueOnce(new TransportGroupNotFoundError('failed to get group members: that group does not exist'));
    const service = outboxService(db, { times: [SELECTED_AT, SENT_AT] });

    await expect(service.sendNext(transport)).resolves.toMatchObject({ kind: 'failed', attempts: 1 });
    expect(db.outboxMessage.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: {
        status: OutboxStatus.FAILED,
        nextAttemptAt: null,
        lastError: 'failed to get group members: that group does not exist'
      }
    });
  });

  it('clears retry eligibility on success and does not add another pacing delay', async () => {
    const row = outboxRow({
      status: OutboxStatus.RETRYING,
      attempts: 2,
      nextAttemptAt: null,
      lastError: 'previous failure'
    });
    const db = sendDb(row);
    const wait = vi.fn(async () => undefined);
    const audit = { record: vi.fn(async () => undefined) };
    const service = outboxService(db, {
      audit,
      wait,
      times: [SELECTED_AT, SENT_AT]
    });

    await expect(service.sendNext(transportMock())).resolves.toMatchObject({
      kind: 'sent',
      attempts: 3
    });

    expect(db.outboxMessage.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: {
        status: OutboxStatus.SENT,
        providerMessageId: 'message-1',
        sentAt: SENT_AT,
        nextAttemptAt: null,
        lastError: null
      }
    });
    expect(wait).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'outbox.sent_after_retry',
      targetJson: expect.objectContaining({ attempts: 3 })
    }));
  });

  it('clears nextAttemptAt when an operator manually retries a failed row', async () => {
    const row = outboxRow({
      id: 'failed',
      status: OutboxStatus.FAILED,
      attempts: MAX_OUTBOX_ATTEMPTS,
      nextAttemptAt: new Date('2026-09-02T00:00:00.000Z'),
      lastError: 'provider unavailable'
    });
    const audit = { record: vi.fn(async () => undefined) };
    const db = {
      outboxMessage: {
        findUnique: vi.fn(async () => row),
        updateMany: vi.fn(async () => ({ count: 1 }))
      }
    };
    const wake = vi.fn(async () => undefined);
    const service = outboxService(db, { audit, wake });

    await expect(service.retryOutboxMessage({
      id: row.id,
      actorIdentityId: 'identity-admin'
    })).resolves.toMatchObject({
      kind: 'updated',
      outboxId: row.id,
      attempts: MAX_OUTBOX_ATTEMPTS
    });

    expect(db.outboxMessage.updateMany).toHaveBeenCalledWith({
      where: { id: row.id, status: OutboxStatus.FAILED },
      data: { status: OutboxStatus.PENDING, nextAttemptAt: null }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-admin',
      action: 'ops.outbox.retry'
    }));
    expect(wake).toHaveBeenCalledWith({ outboxId: row.id, reason: 'manual-retry' });
  });

  it('counts only rows eligible at the supplied time', async () => {
    const count = vi.fn(async () => 2);
    const service = outboxService({ outboxMessage: { count } });

    await expect(service.countSendable(SELECTED_AT)).resolves.toBe(2);

    expect(count).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        AND: [
          {
            OR: [
              { nextAttemptAt: null },
              { nextAttemptAt: { lte: SELECTED_AT } }
            ]
          },
          {
            OR: [
              { status: OutboxStatus.PENDING },
              { status: OutboxStatus.RETRYING, attempts: { lt: MAX_OUTBOX_ATTEMPTS } }
            ]
          }
        ]
      }
    });
  });
});

describe('OutboxService enqueue and payload behavior', () => {
  it('creates background rows by default', async () => {
    const row = outboxRow();
    const upsert = vi.fn(async () => row);
    const wake = vi.fn(async () => undefined);
    const service = outboxService({ outboxMessage: { upsert } }, { wake });

    await expect(service.enqueue({
      dedupeKey: 'dedupe-1',
      chatId: 'chat@c.us',
      payload: { kind: 'text', text: 'hello' }
    })).resolves.toBe(row.id);

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        deliveryClass: OutboxDeliveryClass.BACKGROUND
      })
    }));
    expect(wake).toHaveBeenCalledWith({ outboxId: row.id, reason: 'message-enqueued' });
  });

  it('promotes a deduplicated unsent background row to interactive without demotion', async () => {
    const row = outboxRow({
      status: OutboxStatus.RETRYING,
      deliveryClass: OutboxDeliveryClass.BACKGROUND
    });
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const db = {
      outboxMessage: {
        upsert: vi.fn(async () => row),
        updateMany
      }
    };
    const service = outboxService(db);

    await service.enqueue({
      dedupeKey: row.dedupeKey,
      chatId: row.chatId,
      payload: { kind: 'text', text: 'hello' },
      deliveryClass: OutboxDeliveryClass.INTERACTIVE
    });

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: row.id,
        deliveryClass: OutboxDeliveryClass.BACKGROUND,
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      },
      data: { deliveryClass: OutboxDeliveryClass.INTERACTIVE }
    });
  });

  it('preserves text delivery metadata', async () => {
    const fallback = { chatId: 'group@g.us', mentionedWids: ['351900000001@c.us'] };
    const row = outboxRow({
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payloadJson: {
        kind: 'text',
        text: 'hello',
        idempotencyKey: 'stable-key',
        quotePolicy: {
          mode: 'required',
          messageId: 'quoted-1',
          sourceChatId: 'group@g.us',
          reason: 'same-group-command-response'
        },
        quotedMessageId: 'quoted-1',
        privateDeliveryFallback: fallback
      }
    });
    const transport = transportMock();

    await outboxService(sendDb(row)).sendNext(transport);

    expect(transport.sendText).toHaveBeenCalledWith(row.chatId, 'hello', {
      idempotencyKey: 'stable-key',
      quotePolicy: {
        mode: 'required',
        messageId: 'quoted-1',
        sourceChatId: 'group@g.us',
        reason: 'same-group-command-response'
      },
      quotedMessageId: 'quoted-1',
      privateDeliveryFallback: fallback
    });
  });

  it('preserves poll and scheduled-event payloads', async () => {
    const poll = outboxRow({
      id: 'poll',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payloadJson: {
        kind: 'poll',
        question: 'Lunch?',
        options: ['Tacos', 'Pizza'],
        allowMultipleAnswers: true
      }
    });
    const scheduledEvent = outboxRow({
      id: 'event',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payloadJson: {
        kind: 'scheduled-event',
        event: {
          title: 'Town hall',
          startsAt: '2026-09-02T18:00:00.000Z',
          timezone: 'Europe/Lisbon'
        }
      }
    });
    const transport = transportMock();

    await outboxService(sendDb(poll)).sendNext(transport);
    await outboxService(sendDb(scheduledEvent)).sendNext(transport);

    expect(transport.sendPoll).toHaveBeenCalledWith(
      poll.chatId,
      'Lunch?',
      ['Tacos', 'Pizza'],
      { allowMultipleAnswers: true }
    );
    expect(transport.sendScheduledEvent).toHaveBeenCalledWith(scheduledEvent.chatId, {
      title: 'Town hall',
      startsAt: new Date('2026-09-02T18:00:00.000Z'),
      timezone: 'Europe/Lisbon'
    });
  });
});


describe('OutboxService crew hand-off', () => {
  it('hands an eligible private text to the crew worker the router picked and records it', async () => {
    const row = outboxRow({ chatId: 'person@lid' });
    const db = sendDb(row);
    const audit = { record: vi.fn(async () => undefined) };
    const crewRoute = vi.fn(async () => ({ kind: 'worker' as const, workerBindingId: 'bot-wa-tb1', outboxId: 'handoff-1' }));
    const transport = transportMock();
    const service = new OutboxService(db as never, audit as never, 'runtime-1', { now: () => SELECTED_AT, sleep: async () => undefined, crewRoute });

    await expect(service.sendNext(transport)).resolves.toMatchObject({ kind: 'sent', outboxId: row.id });
    expect(transport.sendText).not.toHaveBeenCalled();
    expect(db.outboxMessage.update).toHaveBeenCalledWith({ where: { id: row.id }, data: expect.objectContaining({
      status: OutboxStatus.SENT, lastError: 'Handed to crew worker bot-wa-tb1' }) });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'outbox.crew_handoff',
      metadataJson: { workerBindingId: 'bot-wa-tb1', workerOutboxId: 'handoff-1' } }));
  });

  it('sends a crew-reserved row without admitting it again, only on the reserved binding', async () => {
    const { CREW_RESERVED_PRIVATE_SEND } = await import('../src/platform/transport/privateMessageSafety');
    for (const [bindingId, reserved] of [['runtime-1', true], ['bot-other', false]] as const) {
      const row = outboxRow({ chatId: 'person@lid', payloadJson: { kind: 'text', text: 'Olá',
        crewReservation: { bindingId, employerBindingId: 'bot-wa-giz', reservedAt: SELECTED_AT.toISOString() } } });
      const crewRoute = vi.fn();
      const transport = transportMock();
      const service = new OutboxService(sendDb(row) as never, { record: vi.fn(async () => undefined) } as never, 'runtime-1',
        { now: () => SELECTED_AT, sleep: async () => undefined, crewRoute });
      await service.sendNext(transport);
      const options = vi.mocked(transport.sendText).mock.calls[0]![2] as Record<PropertyKey, unknown>;
      expect(options[CREW_RESERVED_PRIVATE_SEND] === true).toBe(reserved);
      expect(crewRoute).not.toHaveBeenCalled();
    }
  });

  it('sends on the employer, reserved, when the router picks the employer; groups never reach the router', async () => {
    const { CREW_RESERVED_PRIVATE_SEND } = await import('../src/platform/transport/privateMessageSafety');
    const crewRoute = vi.fn(async () => ({ kind: 'employer' as const }));
    for (const chatId of ['person@lid', 'group@g.us']) {
      const row = outboxRow({ chatId });
      const transport = transportMock();
      const service = new OutboxService(sendDb(row) as never, { record: vi.fn(async () => undefined) } as never, 'runtime-1',
        { now: () => SELECTED_AT, sleep: async () => undefined, crewRoute });
      await service.sendNext(transport);
      const options = vi.mocked(transport.sendText).mock.calls[0]![2] as Record<PropertyKey, unknown>;
      expect(options[CREW_RESERVED_PRIVATE_SEND] === true).toBe(chatId === 'person@lid');
    }
    expect(crewRoute).toHaveBeenCalledTimes(1);
  });
});

describe('OutboxService private message safety holds', () => {
  it('gives back the attempt, waits until the hold ends and keeps the chat order', async () => {
    const retryAt = new Date('2026-09-01T10:20:00.000Z');
    const row = outboxRow({ chatId: 'person@lid', attempts: 1, status: OutboxStatus.RETRYING });
    const db = sendDb(row);
    const audit = { record: vi.fn(async () => undefined) };
    const transport = transportMock();
    vi.mocked(transport.sendText).mockRejectedValueOnce(
      new PrivateMessageHeldError({ retryAt, reason: 'new-person-pace', audience: 'first-contact' }));

    await expect(outboxService(db, { audit }).sendNext(transport)).resolves.toMatchObject({
      kind: 'retry-scheduled', outboxId: row.id, attempts: 1, nextAttemptAt: retryAt
    });
    expect(db.outboxMessage.update).toHaveBeenCalledWith({ where: { id: row.id }, data: expect.objectContaining({
      status: OutboxStatus.RETRYING, attempts: 1, nextAttemptAt: retryAt,
      lastError: expect.stringContaining('Private message held')
    }) });
    expect(db.outboxMessage.updateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ chatId: 'person@lid', id: { not: row.id }, createdAt: { gte: row.createdAt } }),
      data: { status: OutboxStatus.RETRYING, nextAttemptAt: retryAt }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'outbox.private_message_held' }));
  });

  const held = () => new PrivateMessageHeldError({ retryAt: new Date('2026-09-02T10:00:00.000Z'), reason: 'new-person-pace', audience: 'newcomer' });

  it('posts a held private message in its fallback group once the hold would pass its deliver-by time', async () => {
    const row = outboxRow({ chatId: 'person@lid', dedupeKey: 'plugin:p:s:welcome-1', payloadJson: {
      kind: 'text', text: 'Bem-vindo!', deliverBy: '2026-09-01T18:00:00.000Z',
      privateDeliveryFallback: { chatId: 'group@g.us', mentionedWids: ['351900000000@s.whatsapp.net'] }
    } });
    const db = { outboxMessage: { ...sendDb(row).outboxMessage, upsert: vi.fn(async (_args: unknown) => ({ id: 'fallback-1', deliveryClass: row.deliveryClass, status: OutboxStatus.PENDING })) } };
    const audit = { record: vi.fn(async () => undefined) };
    const transport = transportMock();
    vi.mocked(transport.sendText).mockRejectedValueOnce(held());

    await expect(outboxService(db, { audit }).sendNext(transport)).resolves.toMatchObject({ kind: 'failed', outboxId: row.id });
    expect(db.outboxMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { dedupeKey: 'plugin:p:s:welcome-1:deliver-by-fallback' }
    }));
    const created = vi.mocked(db.outboxMessage.upsert).mock.calls[0]![0] as unknown as { create: { chatId: string; payloadJson: { text: string; mentionedWids: string[] } } };
    expect(created.create.chatId).toBe('group@g.us');
    expect(created.create.payloadJson).toMatchObject({ text: '@351900000000 Bem-vindo!', mentionedWids: ['351900000000@s.whatsapp.net'] });
    expect(db.outboxMessage.update).toHaveBeenCalledWith({ where: { id: row.id }, data: expect.objectContaining({
      status: OutboxStatus.FAILED, lastError: expect.stringContaining('posted in the group') }) });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'outbox.private_message_expired',
      metadataJson: expect.objectContaining({ fellBackTo: 'group@g.us', reason: 'new-person-pace' }) }));
  });

  it('drops a held private message past its deliver-by time when it has no fallback', async () => {
    const row = outboxRow({ chatId: 'person@lid', payloadJson: { kind: 'text', text: 'Lembrete', deliverBy: '2026-09-01T18:00:00.000Z' } });
    const db = { outboxMessage: { ...sendDb(row).outboxMessage, upsert: vi.fn() } };
    const transport = transportMock();
    vi.mocked(transport.sendText).mockRejectedValueOnce(held());

    await expect(outboxService(db).sendNext(transport)).resolves.toMatchObject({ kind: 'failed' });
    expect(db.outboxMessage.upsert).not.toHaveBeenCalled();
    expect(db.outboxMessage.update).toHaveBeenCalledWith({ where: { id: row.id }, data: expect.objectContaining({
      status: OutboxStatus.FAILED, lastError: expect.stringContaining('dropped') }) });
  });

  it('keeps holding a message whose deliver-by time is after the hold ends', async () => {
    const row = outboxRow({ chatId: 'person@lid', payloadJson: { kind: 'text', text: 'Olá', deliverBy: '2026-09-03T00:00:00.000Z' } });
    const db = sendDb(row);
    const transport = transportMock();
    vi.mocked(transport.sendText).mockRejectedValueOnce(held());

    await expect(outboxService(db).sendNext(transport)).resolves.toMatchObject({ kind: 'retry-scheduled' });
  });
});

function outboxService(
  db: Record<string, unknown>,
  options: {
    audit?: { record: ReturnType<typeof vi.fn> } | undefined;
    allowContinuationOffer?: import('../src/platform/outbox/outboxService').OutboxServiceOptions['allowContinuationOffer'];
    allowPluginDelivery?: import('../src/platform/outbox/outboxService').OutboxServiceOptions['allowPluginDelivery'];
    times?: Date[] | undefined;
    wait?: ((ms: number) => Promise<void>) | undefined;
    wake?: ((input: { outboxId: string; reason: string }) => Promise<void>) | undefined;
  } = {}
): OutboxService {
  const times = [...(options.times ?? [SELECTED_AT, SENT_AT])];
  let last = times[0] ?? SELECTED_AT;
  const now = () => {
    last = times.shift() ?? last;
    return new Date(last);
  };
  return new OutboxService(
    db as never,
    (options.audit ?? { record: vi.fn(async () => undefined) }) as never,
    'runtime-1',
    {
      now,
      ...(options.allowContinuationOffer ? { allowContinuationOffer: options.allowContinuationOffer } : {}),
      ...(options.allowPluginDelivery ? { allowPluginDelivery: options.allowPluginDelivery } : {}),
      sleep: options.wait ?? (async () => undefined),
      ...(options.wake ? { wake: options.wake } : {})
    }
  );
}

function sendDb(
  row: OutboxMessage,
  overrides: {
    findFirst?: ReturnType<typeof vi.fn> | undefined;
    findMany?: ReturnType<typeof vi.fn> | undefined;
    updateMany?: ReturnType<typeof vi.fn> | undefined;
  } = {}
) {
  const findFirst = overrides.findFirst ?? vi.fn(
    async ({ where }: { where: { deliveryClass?: OutboxDeliveryClass } }) =>
      where.deliveryClass === row.deliveryClass ? row : null
  );
  return {
    outboxMessage: {
      findFirst,
      findMany: overrides.findMany ?? vi.fn(async () => []),
      updateMany: overrides.updateMany ?? vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async () => row)
    }
  };
}

function outboxRow(input: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    operatorPrincipalId: null, providerMessageId: null, operatorRetrySafe: false,
    id: 'outbox-1',
    runtimeBindingId: 'runtime-1',
    dedupeKey: 'dedupe-1',
    chatId: 'chat@c.us',
    payloadJson: { kind: 'text', text: 'hello' },
    deliveryClass: OutboxDeliveryClass.BACKGROUND,
    status: OutboxStatus.PENDING,
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    createdAt: new Date('2026-09-01T09:59:00.000Z'),
    sentAt: null,
    ...input
  };
}

function transportMock(): TransportAdapter {
  return {
    sendText: vi.fn(async () => ({ messageId: 'message-1' })),
    sendPoll: vi.fn(async () => ({ messageId: 'poll-1' })),
    sendScheduledEvent: vi.fn(async () => ({ messageId: 'event-1' }))
  } as unknown as TransportAdapter;
}
