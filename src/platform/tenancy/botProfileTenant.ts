import type { PrismaClient } from '@prisma/client';

export const DEFAULT_BOT_PROFILE_ID = 'docker-local';
const DEFAULT_SESSION_AUTH_ROOT = '/app/data/wwebjs_auth/sessions';

export function resolveWhatsAppSessionId(whatsAppSessionId?: string | undefined, botProfileId?: string | undefined): string {
  return whatsAppSessionId?.trim() || process.env.WHATSAPP_SESSION_ID?.trim() || resolveBotProfileId(botProfileId);
}

export function resolveBotProfileId(botProfileId?: string | undefined): string {
  return botProfileId?.trim() || process.env.BOT_PROFILE_ID?.trim() || DEFAULT_BOT_PROFILE_ID;
}

export function resolveRuntimeBindingId(runtimeBindingId?: string | undefined, botProfileId?: string | undefined): string {
  return runtimeBindingId?.trim() || process.env.RUNTIME_BINDING_ID?.trim() || resolveBotProfileId(botProfileId);
}

export async function ensureWhatsAppSession(db: PrismaClient, whatsAppSessionId: string): Promise<void> {
  const whatsAppSessions = (db as PrismaClient & { whatsAppSession?: PrismaClient['whatsAppSession'] }).whatsAppSession;
  if (!whatsAppSessions?.upsert) {
    return;
  }
  await whatsAppSessions.upsert({
    where: { id: whatsAppSessionId },
    create: {
      id: whatsAppSessionId,
      localAuthPath: whatsappSessionLocalAuthPath(whatsAppSessionId)
    },
    update: {}
  });
}

export async function ensureBotProfile(
  db: PrismaClient,
  botProfileId: string
): Promise<void> {
  const botProfiles = (db as PrismaClient & { botProfile?: PrismaClient['botProfile'] }).botProfile;
  if (!botProfiles?.upsert) {
    return;
  }
  await botProfiles.upsert({
    where: { id: botProfileId },
    create: { id: botProfileId },
    update: {}
  });
}

export async function ensureRuntimeBinding(
  db: PrismaClient,
  runtimeBindingId: string,
  whatsAppSessionId = resolveWhatsAppSessionId(undefined, runtimeBindingId),
  botProfileId = resolveBotProfileId(runtimeBindingId)
): Promise<void> {
  const bindings = (db as PrismaClient & { runtimeBinding?: PrismaClient['runtimeBinding'] }).runtimeBinding;
  if (!bindings?.upsert) {
    await ensureBotProfile(db, botProfileId);
    await ensureWhatsAppSession(db, whatsAppSessionId);
    return;
  }
  await ensureWhatsAppSession(db, whatsAppSessionId);
  await ensureBotProfile(db, botProfileId);
  await bindings.upsert({
    where: { id: runtimeBindingId },
    create: { id: runtimeBindingId, whatsAppSessionId, botProfileId },
    update: { whatsAppSessionId, botProfileId }
  });
}

function whatsappSessionLocalAuthPath(whatsAppSessionId: string): string {
  return `${DEFAULT_SESSION_AUTH_ROOT}/${safeFileComponent(whatsAppSessionId)}`;
}

function safeFileComponent(value: unknown): string {
  const safe = String(value || DEFAULT_BOT_PROFILE_ID)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || DEFAULT_BOT_PROFILE_ID;
}
