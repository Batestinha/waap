import { Prisma, WhatsAppSessionState } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { qrSessionUpdate } from '../src/runtime/accountRuntime/qrSessionUpdate';

describe('qrSessionUpdate', () => {
  const now = new Date('2026-12-06T20:00:00.000Z');
  const qr = { providerId: 'whatsmeow', code: 'qr-payload' };

  it("keeps the session its account's when its WhatsApp connection asks for a QR code", () => {
    // 12-06: a move logs the connection out; the bot's QR fallback used to unbind its session, and the
    // console then linked an older session of the account instead of the one the bot runs.
    const update = qrSessionUpdate(qr, now);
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
});
