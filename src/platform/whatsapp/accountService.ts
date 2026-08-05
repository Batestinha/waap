import type { PrismaClient } from '@prisma/client';
import type { IdentityAddressService } from '../identity/identityAddressService';

type WhatsAppAccountModel = PrismaClient['whatsAppAccount'];
type WhatsAppSessionModel = PrismaClient['whatsAppSession'];

export interface WhatsAppAccountRef {
  id: string;
  identityId: string | null;
  wid: string | null;
  displayName: string | null;
  phoneNumber?: string | null | undefined;
}

export interface WhatsAppAccountIdentity {
  id: string;
  identityId: string | null;
  wid: string | null;
  phoneNumber: string | null;
  displayName: string | null;
}

export async function ensureWhatsAppAccountForWid(
  db: PrismaClient,
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  wid: string,
  displayName?: string | null | undefined
): Promise<WhatsAppAccountRef | null> {
  if (!wid.trim()) {
    return null;
  }
  const identity = await identityAddresses.resolveStableIdentity(wid, 'web');
  const cleanWid = identity.addressBookWid;
  const accounts = (db as PrismaClient & { whatsAppAccount?: WhatsAppAccountModel }).whatsAppAccount;
  if (!accounts?.upsert) {
    return null;
  }
  const phoneNumber = identity.phoneNumber ?? null;
  const cleanDisplayName = cleanWhatsAppAccountDisplayName(displayName, phoneNumber, cleanWid);
  return accounts.upsert({
    where: { identityId: identity.identityId },
    create: {
      identityId: identity.identityId,
      wid: cleanWid,
      ...(phoneNumber ? { phoneNumber, phoneNumberVerifiedAt: new Date() } : {}),
      ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
      lastReadyAt: new Date()
    },
    update: {
      wid: cleanWid,
      ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
      ...(phoneNumber ? { phoneNumber, phoneNumberVerifiedAt: new Date() } : {}),
      lastReadyAt: new Date()
    },
    select: { id: true, identityId: true, wid: true, displayName: true, phoneNumber: true }
  });
}

export async function ensureWhatsAppAccountForPhone(
  db: PrismaClient,
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentityReference'>,
  rawPhoneNumber: string,
  displayName?: string | null | undefined
): Promise<WhatsAppAccountIdentity> {
  const phoneNumber = normalizePhoneNumber(rawPhoneNumber);
  if (!phoneNumber) {
    throw new Error('WhatsApp account phone number is required.');
  }
  const cleanDisplayName = cleanWhatsAppAccountDisplayName(displayName, phoneNumber);
  const identity = await identityAddresses.resolveStableIdentityReference(phoneNumber, 'web');
  const accounts = (db as PrismaClient & { whatsAppAccount?: WhatsAppAccountModel }).whatsAppAccount;
  if (!accounts?.upsert) {
    throw new Error('WhatsApp account storage is unavailable.');
  }
  return accounts.upsert({
    where: { identityId: identity.identityId },
    create: {
      identityId: identity.identityId,
      wid: identity.addressBookWid,
      phoneNumber,
      ...(cleanDisplayName ? { displayName: cleanDisplayName } : {})
    },
    update: cleanDisplayName ? { displayName: cleanDisplayName } : {},
    select: { id: true, identityId: true, wid: true, phoneNumber: true, displayName: true }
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

export async function attachWhatsAppSessionToAccount(
  db: PrismaClient,
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  input: {
    sessionId: string;
    wid: string;
    displayName?: string | null | undefined;
  }
): Promise<WhatsAppAccountRef | null> {
  const account = await ensureWhatsAppAccountForWid(db, identityAddresses, input.wid, input.displayName);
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
