import type { PrismaClient } from '@prisma/client';

export const DEFAULT_WHATSAPP_ACCOUNT_ID = 'operator-console';
const DEFAULT_SESSION_AUTH_ROOT = '/app/data/wwebjs_auth/sessions';

export function resolveWhatsAppSessionId(whatsAppSessionId?: string | undefined, whatsAppAccountId?: string | undefined): string {
  return whatsAppSessionId?.trim() || process.env.WHATSAPP_SESSION_ID?.trim() || '';
}

export function resolveWhatsAppAccountId(whatsAppAccountId?: string | undefined): string {
  return whatsAppAccountId?.trim() || process.env.WHATSAPP_ACCOUNT_ID?.trim() || DEFAULT_WHATSAPP_ACCOUNT_ID;
}

export function resolveRuntimeBindingId(runtimeBindingId?: string | undefined, whatsAppAccountId?: string | undefined): string {
  return runtimeBindingId?.trim() || process.env.RUNTIME_BINDING_ID?.trim() || whatsAppAccountId?.trim() || resolveWhatsAppAccountId();
}

export async function ensureWhatsAppSession(
  db: PrismaClient,
  whatsAppSessionId: string,
  whatsAppAccountId?: string | undefined
): Promise<void> {
  const sessionId = whatsAppSessionId.trim();
  if (!sessionId) {
    return;
  }
  const whatsAppSessions = (db as PrismaClient & { whatsAppSession?: PrismaClient['whatsAppSession'] }).whatsAppSession;
  if (!whatsAppSessions?.upsert) {
    return;
  }
  await whatsAppSessions.upsert({
    where: { id: sessionId },
    create: {
      id: sessionId,
      localAuthPath: whatsappSessionLocalAuthPath(sessionId),
      ...(whatsAppAccountId?.trim() ? { whatsAppAccountId: whatsAppAccountId.trim() } : {})
    },
    update: {
      ...(whatsAppAccountId?.trim() ? { whatsAppAccountId: whatsAppAccountId.trim() } : {})
    }
  });
}

export async function ensureWhatsAppAccount(
  db: PrismaClient,
  whatsAppAccountId: string
): Promise<void> {
  const accountId = whatsAppAccountId.trim();
  if (!accountId) {
    return;
  }
  const accounts = (db as PrismaClient & { whatsAppAccount?: PrismaClient['whatsAppAccount'] }).whatsAppAccount;
  if (!accounts?.upsert) {
    return;
  }
  if ((await accounts.findUnique?.({ where: { id: accountId }, select: { retiredAt: true } }))?.retiredAt)
    throw new Error('This sender has been retired.');
  await accounts.upsert({
    where: { id: accountId },
    create: { id: accountId },
    update: {}
  });
}

export async function ensureRuntimeBinding(
  db: PrismaClient,
  runtimeBindingId: string,
  whatsAppSessionId = resolveWhatsAppSessionId(),
  whatsAppAccountId = resolveWhatsAppAccountId()
): Promise<void> {
  const bindingId = runtimeBindingId.trim();
  const sessionId = whatsAppSessionId.trim();
  const accountId = whatsAppAccountId.trim();
  if (!bindingId || !sessionId || !accountId) {
    return;
  }
  const bindings = (db as PrismaClient & { runtimeBinding?: PrismaClient['runtimeBinding'] }).runtimeBinding;
  if (!bindings?.upsert) {
    await ensureWhatsAppAccount(db, accountId);
    await ensureWhatsAppSession(db, sessionId, accountId);
    return;
  }
  await ensureWhatsAppAccount(db, accountId);
  await ensureWhatsAppSession(db, sessionId, accountId);
  await bindings.upsert({
    where: { id: bindingId },
    create: { id: bindingId, whatsAppSessionId: sessionId, whatsAppAccountId: accountId },
    update: { whatsAppSessionId: sessionId, whatsAppAccountId: accountId }
  });
}

function whatsappSessionLocalAuthPath(whatsAppSessionId: string): string {
  return `${DEFAULT_SESSION_AUTH_ROOT}/${safeFileComponent(whatsAppSessionId)}`;
}

function safeFileComponent(value: unknown): string {
  const safe = String(value || DEFAULT_WHATSAPP_ACCOUNT_ID)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || DEFAULT_WHATSAPP_ACCOUNT_ID;
}
