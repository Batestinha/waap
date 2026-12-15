import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { CREWS_SETTING_KEY, readCrews } from '../governance/crews/crewRegistry';

const name = z.string().trim().min(1).max(100);
export const presentation = z.object({
  name, avatar: z.string().max(512000).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/).nullable().optional()
}).strict();
export const routeInput = z.object({
  botId: z.string().min(1), surface: z.enum(['bot', 'self', 'public_pm']),
  profileId: z.string().min(1).nullable(), ordinarySelfPlugins: z.array(z.string().min(1)).default([])
}).strict();

export function createBot(db: PrismaClient, input: z.input<typeof presentation>) {
  const values = presentation.parse(input);
  return db.bot.create({ data: { name: values.name, avatar: values.avatar ?? null,
    units: { create: { kind: 'ACCOUNT', name: values.name } } } });
}

export async function setBotRoute(db: PrismaClient, input: z.input<typeof routeInput>) {
  const { botId, surface, profileId, ordinarySelfPlugins } = routeInput.parse(input);
  if (surface !== 'self' && ordinarySelfPlugins.length) throw new Error('Only self-chat supports ordinary message opt-in.');
  const key = { botId, surface };
  if (!profileId) return db.botRoute.deleteMany({ where: key });
  await db.botProfile.findFirstOrThrow({ where: { id: profileId, kind: { not: 'GLOBAL' } } });
  const settings = { profileId, ordinarySelfPlugins: [...new Set(ordinarySelfPlugins)] };
  return db.botRoute.upsert({ where: { botId_surface: key }, create: { ...key, ...settings }, update: settings });
}

/** An explicit fork. Never copy conversations, roles, evidence, assignments or identity overrides. */
export async function copyProfile(db: PrismaClient, id: string, label: string) {
  return db.$transaction(async tx => {
    const source = await tx.botProfile.findFirstOrThrow({ where: { id, kind: { not: 'GLOBAL' } }, include: { pluginInstances: true } });
    return tx.botProfile.create({ data: {
      name: name.parse(label), kind: source.kind, parentScopeId: source.parentScopeId,
      timezone: source.timezone, groupReadReceipts: source.groupReadReceipts, privateReadReceipts: source.privateReadReceipts,
      settingsReview: source.settingsReview,
      pluginInstances: { create: source.pluginInstances.map(({ pluginId, enabled, configJson }) => ({
        pluginId, enabled, configJson: configJson ?? Prisma.JsonNull
      })) }
    } });
  }, { isolationLevel: 'RepeatableRead' });
}

export async function changeAccount(db: PrismaClient, input: {
  botId: string; revision: number; accountId: string; actor: string;
}) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    const bot = await tx.bot.findUniqueOrThrow({ where: { id: input.botId }, include: { account: { include: { runtimeBinding: true } } } });
    if (bot.revision !== input.revision) throw new Error('Refresh the bot before replacing its account.');
    if (bot.whatsAppAccountId === input.accountId) return bot.id;
    const target = await tx.whatsAppAccount.findUniqueOrThrow({ where: { id: input.accountId }, include: { runtimeBinding: true, bot: true } });
    if (target.bot || !target.identityId || !target.runtimeBinding) throw new Error('Select an unassigned, linked sender.');
    const source = bot.account?.runtimeBinding, next = target.runtimeBinding;
    const ids = source ? [source.id, next.id] : [next.id];
    if (source?.desiredRunning || next.desiredRunning || await tx.runtimeLease.count({
      where: { runtimeBindingId: { in: ids }, expiresAt: { gt: new Date() } }
    })) throw new Error('Stop both senders and wait for their runtime leases to expire.');
    if (source) {
      // Existing community transfer does membership, archive lineage and host-role checks.
      if (await tx.unit.count({ where: { whatsAppAccountId: source.whatsAppAccountId, kind: { in: ['GROUP','COMMUNITY'] }, chats: { some: {} } } }))
        throw new Error('Complete the checked community and plugin data transfers first.');
      if (await tx.privateChatProfile.count({ where: { runtimeBindingId: next.id } }))
        throw new Error('Reconcile existing private assignments on the replacement first.');
      const crews = await readCrews(tx);
      for (const crew of crews.crews) {
        if (crew.employerBindingId === next.id || crew.workers.some(w => w.bindingId === next.id)) throw new Error('Replacement is already in a crew.');
        if (crew.employerBindingId === source.id) crew.employerBindingId = next.id;
        for (const worker of crew.workers) if (worker.bindingId === source.id) worker.bindingId = next.id;
      }
      if (crews.crews.length) await tx.botSetting.update({ where: { key: CREWS_SETTING_KEY }, data: { valueJson: JSON.parse(JSON.stringify(crews)) } });
      await tx.privateChatProfile.updateMany({ where: { runtimeBindingId: source.id }, data: { runtimeBindingId: next.id } });
      await tx.operationalAssignment.updateMany({ where: { routeKind: 'solo', routeId: source.id, active: true },
        data: { routeId: next.id, revision: { increment: 1 } } });
    }
    await tx.unit.updateMany({ where: { ownerBotId: bot.id, kind: 'ACCOUNT' }, data: { whatsAppAccountId: target.id } });
    await tx.bot.update({ where: { id: bot.id, revision: input.revision }, data: {
      whatsAppAccountId: target.id, revision: { increment: 1 },
      changes: { create: { fromAccountId: bot.whatsAppAccountId, toAccountId: target.id, actor: input.actor } }
    } });
    return bot.id;
  }, { isolationLevel: 'Serializable' });
}
