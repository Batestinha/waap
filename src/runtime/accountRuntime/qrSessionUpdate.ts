import { Prisma, WhatsAppSessionState } from '@prisma/client';

/**
 * What a runtime writes to its session when a provider offers a QR code. For the primary provider the session waits
 * for a QR code and no longer has a WhatsApp identity, but it stays its account's session: the runtime is the
 * account's bot, and the ready path checks the number it links against that account (and refuses another number).
 * Unbinding it here (until 12-06) left the account's bot session unbound after every move; the console then chose
 * an older session still bound to the account and linked that one, and the bot stayed without credentials.
 */
export function qrSessionUpdate(qr: unknown, primaryProvider: boolean, now = new Date()): Prisma.WhatsAppSessionUpdateInput {
  const update: Prisma.WhatsAppSessionUpdateInput = {
    qrCodeJson: qr as Prisma.InputJsonValue,
    lastQrAt: now,
    pairingCodeJson: Prisma.JsonNull,
    lastError: null
  };
  return primaryProvider ? { state: WhatsAppSessionState.QR_WAITING, wid: null, ...update } : update;
}
