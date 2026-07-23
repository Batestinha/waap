import type { PrismaClient } from '@prisma/client';

type WhatsAppAccountModel = PrismaClient['whatsAppAccount'];
type WhatsAppSessionModel = PrismaClient['whatsAppSession'];

export interface WhatsAppAccountRef {
  id: string;
  wid: string | null;
  displayName: string | null;
  phoneNumber?: string | null | undefined;
}

export interface WhatsAppAccountIdentity {
  id: string;
  wid: string | null;
  phoneNumber: string | null;
  displayName: string | null;
}

export async function ensureWhatsAppAccountForWid(
  db: PrismaClient,
  wid: string,
  displayName?: string | null | undefined
): Promise<WhatsAppAccountRef | null> {
  const cleanWid = wid.trim();
  if (!cleanWid) {
    return null;
  }
  const accounts = (db as PrismaClient & { whatsAppAccount?: WhatsAppAccountModel }).whatsAppAccount;
  if (!accounts?.upsert) {
    return null;
  }
  const phoneNumber = phoneNumberFromWid(cleanWid);
  const cleanDisplayName = cleanWhatsAppAccountDisplayName(displayName, phoneNumber, cleanWid);
  if (!accounts.findFirst || !accounts.update || !accounts.create) {
    return accounts.upsert({
      where: { wid: cleanWid },
      create: {
        wid: cleanWid,
        ...(phoneNumber ? { phoneNumber } : {}),
        ...(cleanDisplayName ? { displayName: cleanDisplayName } : {})
      },
      update: {
        ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
        ...(phoneNumber ? { phoneNumber, phoneNumberVerifiedAt: new Date() } : {}),
        lastReadyAt: new Date()
      },
      select: { id: true, wid: true, displayName: true, phoneNumber: true }
    });
  }
  const existing = await accounts.findFirst({
    where: {
      OR: [
        { wid: cleanWid },
        ...(phoneNumber ? [{ phoneNumber }] : [])
      ]
    },
    select: { id: true }
  });
  const update = {
    wid: cleanWid,
    ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
    ...(phoneNumber ? { phoneNumber, phoneNumberVerifiedAt: new Date() } : {}),
    lastReadyAt: new Date()
  };
  if (existing) {
    return accounts.update({
      where: { id: existing.id },
      data: update,
      select: { id: true, wid: true, displayName: true, phoneNumber: true }
    });
  }
  return accounts.create({
    data: {
      wid: cleanWid,
      ...(phoneNumber ? { phoneNumber, phoneNumberVerifiedAt: new Date() } : {}),
      ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
      lastReadyAt: new Date()
    },
    select: { id: true, wid: true, displayName: true, phoneNumber: true }
  });
}

export async function ensureWhatsAppAccountForPhone(
  db: PrismaClient,
  rawPhoneNumber: string,
  displayName?: string | null | undefined
): Promise<WhatsAppAccountIdentity> {
  const phoneNumber = normalizePhoneNumber(rawPhoneNumber);
  if (!phoneNumber) {
    throw new Error('WhatsApp account phone number is required.');
  }
  const cleanDisplayName = cleanWhatsAppAccountDisplayName(displayName, phoneNumber);
  const accounts = (db as PrismaClient & { whatsAppAccount?: WhatsAppAccountModel }).whatsAppAccount;
  if (!accounts?.upsert) {
    throw new Error('WhatsApp account storage is unavailable.');
  }
  return accounts.upsert({
    where: { phoneNumber },
    create: {
      phoneNumber,
      ...(cleanDisplayName ? { displayName: cleanDisplayName } : {})
    },
    update: cleanDisplayName ? { displayName: cleanDisplayName } : {},
    select: { id: true, wid: true, phoneNumber: true, displayName: true }
  });
}

export function cleanWhatsAppAccountDisplayName(
  displayName: string | null | undefined,
  phoneNumber?: string | null | undefined,
  wid?: string | null | undefined
): string | undefined {
  const trimmed = displayName?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^wa-(?:link|session)-[a-z0-9-]+$/i.test(trimmed)) {
    return undefined;
  }
  const normalized = normalizeDisplayPlaceholder(trimmed);
  const placeholders = [
    phoneNumber,
    formattedPhoneNumber(phoneNumber),
    wid
  ];
  if (placeholders.some((placeholder) => placeholder && normalized === normalizeDisplayPlaceholder(placeholder))) {
    return undefined;
  }
  return trimmed;
}

function normalizeDisplayPlaceholder(value: string): string {
  return value.trim().toLowerCase().replace(/[^\da-z@.]/gi, '');
}

export function normalizePhoneNumber(rawPhoneNumber: unknown): string | null {
  const phoneNumber = String(rawPhoneNumber ?? '').replace(/\D/g, '');
  return phoneNumber || null;
}

export function formattedPhoneNumber(phoneNumber: string | null | undefined): string | null {
  return phoneNumber ? `+${phoneNumber}` : null;
}

export function phoneNumberFromWid(wid: string | null | undefined): string | null {
  const trimmed = wid?.trim();
  if (!trimmed) {
    return null;
  }
  const phone = /^(\d+)(?::\d+)?@(?:c\.us|s\.whatsapp\.net)$/i.exec(trimmed);
  return phone?.[1] ?? null;
}

export function platformWidFromPhoneNumber(rawPhoneNumber: unknown): string | null {
  const phoneNumber = normalizePhoneNumber(rawPhoneNumber);
  return phoneNumber ? `${phoneNumber}@c.us` : null;
}

export function normalizedPlatformWid(wid: string | null | undefined): string | null {
  const trimmed = wid?.trim();
  if (!trimmed) {
    return null;
  }
  const phoneNumber = phoneNumberFromWid(trimmed);
  return phoneNumber ? `${phoneNumber}@c.us` : trimmed;
}

export function accountIdentityMatchesWid(
  account: Pick<WhatsAppAccountIdentity, 'wid' | 'phoneNumber'>,
  actualWid: string
): { ok: true; normalizedWid: string; phoneNumber: string | null } | { ok: false; expected: string; actual: string } {
  const normalizedWid = normalizedPlatformWid(actualWid) ?? actualWid.trim();
  const actualPhone = phoneNumberFromWid(normalizedWid);
  if (account.wid) {
    const expected = normalizedPlatformWid(account.wid) ?? account.wid;
    if (expected !== normalizedWid) {
      return { ok: false, expected, actual: normalizedWid };
    }
  }
  if (account.phoneNumber) {
    if (!actualPhone || actualPhone !== account.phoneNumber) {
      return { ok: false, expected: platformWidFromPhoneNumber(account.phoneNumber) ?? account.phoneNumber, actual: normalizedWid };
    }
  }
  return { ok: true, normalizedWid, phoneNumber: actualPhone };
}

export async function attachWhatsAppSessionToAccount(
  db: PrismaClient,
  input: {
    sessionId: string;
    wid: string;
    displayName?: string | null | undefined;
  }
): Promise<WhatsAppAccountRef | null> {
  const account = await ensureWhatsAppAccountForWid(db, input.wid, input.displayName);
  const sessions = (db as PrismaClient & { whatsAppSession?: WhatsAppSessionModel }).whatsAppSession;
  if (!sessions?.update || !account) {
    return account;
  }
  await sessions.update({
    where: { id: input.sessionId },
    data: {
      wid: account.wid ?? input.wid,
      account: { connect: { id: account.id } }
    }
  });
  return account;
}

export async function detachWhatsAppSessionFromAccount(db: PrismaClient, sessionId: string): Promise<void> {
  const sessions = (db as PrismaClient & { whatsAppSession?: WhatsAppSessionModel }).whatsAppSession;
  if (!sessions?.update) {
    return;
  }
  await sessions.update({
    where: { id: sessionId },
    data: {
      wid: null,
      account: { disconnect: true }
    }
  });
}
