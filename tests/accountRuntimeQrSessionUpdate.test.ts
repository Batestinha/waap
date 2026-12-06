import { Prisma, WhatsAppSessionState } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { qrSessionUpdate } from '../src/runtime/accountRuntime/qrSessionUpdate';

describe('qrSessionUpdate', () => {
  const now = new Date('2026-12-06T20:00:00.000Z');
  const qr = { providerId: 'whatsmeow', code: 'qr-payload' };

  it("keeps the session its account's when the primary provider asks for a QR code", () => {
    // 12-06: a move logs the primary provider out; the bot's QR fallback used to unbind its session, and the
    // console then linked an older session of the account instead of the one the bot runs.
    const update = qrSessionUpdate(qr, true, now);
    expect(update).toEqual({
      state: WhatsAppSessionState.QR_WAITING,
      wid: null,
      qrCodeJson: qr,
      lastQrAt: now,
      pairingCodeJson: Prisma.JsonNull,
      lastError: null
    });
    expect(update).not.toHaveProperty('account');
    expect(update).not.toHaveProperty('whatsAppAccountId');
  });

  it("records another provider's QR code without touching the session's state or identity", () => {
    const update = qrSessionUpdate(qr, false, now);
    expect(update).toEqual({ qrCodeJson: qr, lastQrAt: now, pairingCodeJson: Prisma.JsonNull, lastError: null });
  });
});
