import type { PrismaClient } from '@prisma/client';

type WhatsAppAccountModel = PrismaClient['whatsAppAccount'];
type WhatsAppSessionModel = PrismaClient['whatsAppSession'];

export interface WhatsAppAccountRef {
  id: string;
  wid: string | null;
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
  return accounts.upsert({
    where: { wid: cleanWid },
    create: {
      wid: cleanWid,
      displayName: displayName?.trim() || cleanWid
    },
    update: displayName?.trim() ? { displayName: displayName.trim() } : {},
    select: { id: true, wid: true, displayName: true }
  });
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
