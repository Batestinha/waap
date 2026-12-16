import type { PrismaClient } from '@prisma/client';
import type { StableIdentityAddressResolution } from '../identity/identityAddressService';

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

export type ResolvedWhatsAppAccountIdentity = Pick<
  StableIdentityAddressResolution,
  'identityId' | 'addressBookWid' | 'phoneNumber'
>;

export async function ensureWhatsAppAccountForResolvedIdentity(
  db: PrismaClient,
  identity: ResolvedWhatsAppAccountIdentity,
  displayName?: string | null | undefined
): Promise<WhatsAppAccountRef | null> {
  const cleanWid = identity.addressBookWid;
  if (!identity.identityId.trim() || !cleanWid.trim()) {
    return null;
  }
  const phoneNumber = identity.phoneNumber ?? null;
  const cleanDisplayName = cleanWhatsAppAccountDisplayName(displayName, phoneNumber, cleanWid);
  const now = new Date();
  return db.$transaction(async (tx) => {
    const [identityAccount, widAccount, phoneAccount] = await Promise.all([
      tx.whatsAppAccount.findUnique({
        where: { identityId: identity.identityId },
        select: { id: true, identityId: true, wid: true, phoneNumber: true, retiredAt: true }
      }),
      tx.whatsAppAccount.findUnique({
        where: { wid: cleanWid },
        select: { id: true, identityId: true, wid: true, phoneNumber: true, retiredAt: true }
      }),
      phoneNumber
        ? tx.whatsAppAccount.findUnique({
            where: { phoneNumber },
            select: { id: true, identityId: true, wid: true, phoneNumber: true, retiredAt: true }
          })
        : Promise.resolve(null)
    ]);
    const candidates = [...new Map(
      [identityAccount, widAccount, phoneAccount]
        .filter((account): account is NonNullable<typeof account> => Boolean(account))
        .map((account) => [account.id, account])
    ).values()];
    if (candidates.length > 1) {
      throw new Error(
        `Provider-ready WhatsApp identity ${identity.identityId} conflicts with account records ${candidates.map((account) => account.id).sort().join(', ')}.`
      );
    }
    const account = candidates[0];
    if (account?.retiredAt) throw new Error('Restore this retired WhatsApp account before linking it.');
    if (account?.identityId && account.identityId !== identity.identityId) {
      throw new Error(
        `WhatsApp account ${account.id} is bound to identity ${account.identityId}, not provider-ready identity ${identity.identityId}.`
      );
    }
    if (account?.phoneNumber && phoneNumber && account.phoneNumber !== phoneNumber) {
      throw new Error(
        `WhatsApp account ${account.id} has phone ${account.phoneNumber}, not provider-ready phone ${phoneNumber}.`
      );
    }
    const data = {
      identityId: identity.identityId,
      wid: cleanWid,
      ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
      ...(phoneNumber ? { phoneNumber, phoneNumberVerifiedAt: now } : {}),
      lastReadyAt: now
    };
    if (account) {
      return tx.whatsAppAccount.update({
        where: { id: account.id },
        data,
        select: { id: true, identityId: true, wid: true, displayName: true, phoneNumber: true }
      });
    }
    return tx.whatsAppAccount.create({
      data,
      select: { id: true, identityId: true, wid: true, displayName: true, phoneNumber: true }
    });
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
  if ((await accounts.findUnique?.({ where: { phoneNumber }, select: { retiredAt: true } }))?.retiredAt)
    throw new Error('Restore this retired WhatsApp account before linking it.');
  return accounts.upsert({
    where: { phoneNumber },
    create: {
      identityId: null,
      wid: null,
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
  input: {
    sessionId: string;
    identity: ResolvedWhatsAppAccountIdentity;
    displayName?: string | null | undefined;
  }
): Promise<WhatsAppAccountRef | null> {
  const account = await ensureWhatsAppAccountForResolvedIdentity(db, input.identity, input.displayName);
  const sessions = (db as PrismaClient & { whatsAppSession?: WhatsAppSessionModel }).whatsAppSession;
  if (!sessions?.update || !account) {
    return account;
  }
  await sessions.update({
    where: { id: input.sessionId },
    data: {
      wid: account.wid ?? input.identity.addressBookWid,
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
