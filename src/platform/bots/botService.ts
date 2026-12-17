import { projectUnit, partyFilter } from '../governance/units/authority';
import path from 'node:path';
import { lstat, readdir } from 'node:fs/promises';
import { pluginDatabaseDirectory } from '../pluginRuntime/runtime/pluginDatabase';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { reconcileSenderChats } from '../governance/crews/profileRules';
import { queuePresentation, readPresentation } from './presentationSync';
import { CREWS_SETTING_KEY } from '../governance/crews/crewRegistry';

const name = z.string().trim().min(1).max(100);
export const presentation = z.object({
  name, avatar: z.string().max(512000).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/).nullable().optional()
}).strict();
export const routeInput = z.object({
  botId: z.string().min(1), surface: z.enum(['bot', 'self', 'public_pm']),
  profileId: z.string().min(1).nullable(), ordinarySelfPlugins: z.array(z.string().min(1)).default([])
}).strict();

export function linkedSender(account: { id: string; identityId: string | null; lastReadyAt: Date | null;
  runtimeBinding: { whatsAppSession: { role: string; state: string; whatsAppAccountId: string | null; readyAt: Date | null } } | null }) {
  const session = account.runtimeBinding?.whatsAppSession;
  return !!account.identityId && session?.role === 'ACTIVE_ROUTED' && session.whatsAppAccountId === account.id &&
    (session.state === 'READY' || (['STARTING', 'DISCONNECTED'].includes(session.state) && !!(session.readyAt || account.lastReadyAt)));
}

export const creation = presentation.extend({ accountId: z.string().min(1) });

export async function createBot(db: PrismaClient, input: z.input<typeof creation>, actor = 'operator', importedPicture = false) {
  const values = creation.parse(input);
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    const account = await tx.whatsAppAccount.findUniqueOrThrow({ where: { id: values.accountId },
      include: { bot: true, runtimeBinding: { include: { whatsAppSession: true } } } });
    const binding = account.runtimeBinding;
    if (account.bot || account.retiredAt || !linkedSender(account) || !binding || binding.desiredRunning ||
        await tx.runtimeLease.count({ where: { runtimeBindingId: binding.id, expiresAt: { gt: new Date() } } }))
      throw new Error('Choose a stopped, verified, unassigned linked account.');
    await requireIdle(tx, [binding.id], [account.id]);
    const bot = await tx.bot.create({ data: { name: values.name, avatar: values.avatar ?? null, whatsAppAccountId: account.id,
      changes: { create: { actor, toAccountId: account.id } },
      units: { create: { kind: 'ACCOUNT', name: values.name, whatsAppAccountId: account.id } } } });
    const unit = await tx.unit.findFirstOrThrow({ where: { ownerBotId: bot.id, kind: 'ACCOUNT' } });
    const profile = await tx.botProfile.create({ data: { name: 'Default', kind: 'GROUP_BUNDLE', ownership: { create: { unitId: unit.id } } } });
    await tx.unitAuthority.create({ data: { unitId: unit.id, soloBotId: bot.id, defaultProfileId: profile.id } });
    await projectUnit(tx, unit.id, false);
    await queuePresentation(tx, account.id, bot.id, { name: values.name !== account.displayName,
      picture: Boolean(values.avatar) && !importedPicture, importedPicture });
    return bot;
  }, { isolationLevel: 'Serializable' });
}

export async function editBotPresentation(db: PrismaClient, input: z.input<typeof presentation> & { botId: string; revision: number }) {
  const values = presentation.parse({ name: input.name, avatar: input.avatar });
  return db.$transaction(async tx => {
    const current = await tx.bot.findUniqueOrThrow({ where: { id: input.botId, revision: input.revision } });
    const nameChanged = current.name !== values.name;
    const pictureChanged = values.avatar !== undefined && current.avatar !== values.avatar;
    const queued = await readPresentation(tx, current.whatsAppAccountId, current.id);
    if (!nameChanged && !pictureChanged && !queued?.failed) return current;
    const bot = await tx.bot.update({ where: { id: current.id, revision: current.revision }, data: {
      name: values.name, ...(values.avatar !== undefined && { avatar: values.avatar }), revision: { increment: 1 }
    } });
    await queuePresentation(tx, bot.whatsAppAccountId, bot.id, { name: nameChanged, picture: pictureChanged });
    return bot;
  }, { isolationLevel: 'Serializable' });
}

export async function restoreAccount(db: PrismaClient, accountId: string, actor: string) {
  return db.$transaction(async tx => {
    const account = await tx.whatsAppAccount.findUniqueOrThrow({ where: { id: accountId },
      include: { runtimeBinding: { include: { whatsAppSession: true } } } });
    if (!linkedSender(account) || await tx.runtimeLease.count({ where: { whatsAppAccountId: accountId, expiresAt: { gt: new Date() } } }))
      throw new Error('Verify the linked identity and stop this sender before restoring it.');
    const restored = await tx.whatsAppAccount.updateMany({ where: { id: accountId, retiredAt: { not: null },
      bot: null, identityId: { not: null }, runtimeBinding: { desiredRunning: false,
        whatsAppSession: { role: 'ACTIVE_ROUTED', whatsAppAccountId: accountId } } }, data: { retiredAt: null } });
    if (!restored.count) throw new Error('Verify the stopped, unassigned account and its linked identity before restoring it.');
    await tx.auditLog.create({ data: { action: 'account.restored', targetJson: { accountId }, metadataJson: { actor } } });
    return { accountId };
  }, { isolationLevel: 'Serializable' });
}

export async function setBotRoute(db: PrismaClient, input: z.input<typeof routeInput>) {
  const { botId, surface, profileId, ordinarySelfPlugins } = routeInput.parse(input);
  if (surface !== 'self' && ordinarySelfPlugins.length) throw new Error('Only self-chat supports ordinary message opt-in.');
  const key = { botId, surface };
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    const owner = await tx.unitAuthority.findFirst({ where: { unit: { kind: 'ACCOUNT', ownerBotId: botId } } });
    if (surface === 'public_pm' || (owner && (surface !== 'self' || owner.defaultProfileId !== profileId)))
      throw new Error('Change the default in the owning unit.');
    await tx.bot.update({ where: { id: botId }, data: { revision: { increment: 1 } } });
    const override = { ...key, targetId: '' };
    await tx.botAssignmentOverride.upsert({ where: { botId_surface_targetId: override }, create: override, update: {} });
    if (!profileId) return tx.botRoute.deleteMany({ where: key });
    const profile = await tx.botProfile.findFirstOrThrow({ where: { id: profileId, kind: { not: 'GLOBAL' } },
      select: { pluginInstances: { where: { enabled: true }, select: { pluginId: true } } } });
    if (ordinarySelfPlugins.some(id => !profile.pluginInstances.some(p => p.pluginId === id))) throw new Error('Enable this plugin in the profile first.');
    const settings = { profileId, inheritedCrewId: null, ordinarySelfPlugins: [...new Set(ordinarySelfPlugins)] };
    return tx.botRoute.upsert({ where: { botId_surface: key }, create: { ...key, ...settings }, update: settings });
  });
}

/** An explicit fork. Never copy conversations, roles, evidence, assignments or identity overrides. */
export async function copyProfile(db: PrismaClient, id: string, label: string) {
  return db.$transaction(tx => copyProfileIn(tx, id, label), { isolationLevel: 'RepeatableRead' });
}

export async function copyProfileIn(tx: Prisma.TransactionClient, id: string, label: string) {
    const source = await tx.botProfile.findFirstOrThrow({ where: { id, kind: { not: 'GLOBAL' } }, include: { pluginInstances: true, assistantAiPolicy: true } });
    const copy = await tx.botProfile.create({ data: {
      name: name.parse(label), kind: source.kind, parentScopeId: null,
      timezone: source.timezone, groupReadReceipts: source.groupReadReceipts, privateReadReceipts: source.privateReadReceipts,
      settingsReview: source.settingsReview,
      ...(source.assistantAiPolicy && { assistantAiPolicy: { create: { locality: source.assistantAiPolicy.locality } } }),
      pluginInstances: { create: source.pluginInstances.map(({ pluginId, enabled, configJson }) => ({
        pluginId, enabled, configJson: configJson ?? Prisma.JsonNull
      })) }
    } });
    const packs = await tx.languagePackInstallation.findMany({ where: { scopeKind: 'SCOPE', scopeId: id } });
    for (const pack of packs) {
      const { whatsAppAccountId, packId, version, locale, displayName, source, enabled } = pack;
      await tx.languagePackInstallation.create({ data: {
        whatsAppAccountId, scopeKind: 'SCOPE', scopeId: copy.id, packId, version, locale, displayName, source, enabled,
        manifestJson: pack.manifestJson ?? Prisma.JsonNull, catalogsJson: pack.catalogsJson ?? Prisma.JsonNull,
        sourceCatalogsJson: pack.sourceCatalogsJson ?? Prisma.DbNull, sourceProvenanceJson: pack.sourceProvenanceJson ?? Prisma.DbNull,
        refreshConflictsJson: pack.refreshConflictsJson ?? Prisma.DbNull
      } });
    }
    const preferences = await tx.localePreference.findMany({ where: { subjectKind: 'SCOPE', subjectId: id } });
    if (preferences.length) await tx.localePreference.createMany({ data: preferences.map(({ whatsAppAccountId, locale }) =>
      ({ whatsAppAccountId, subjectKind: 'SCOPE', subjectId: copy.id, locale })) });
    return copy;
}

// Preserve older and newer crew metadata byte-for-byte at the JSON value level.
const crewDocument = z.object({ version: z.literal(1), crews: z.array(z.object({
  employerBindingId: z.string(), workers: z.array(z.object({ bindingId: z.string() }).passthrough())
}).passthrough()) }).passthrough();

async function requireIdle(tx: Prisma.TransactionClient, ids: string[], accounts: string[]) {
  const runtimeBindingId = { in: ids };
  const now = new Date();
  const outstanding = await tx.outboxMessage.findFirst({ where: {
    runtimeBindingId, status: { in: ['PENDING', 'RETRYING'] }
  }, select: { id: true } }) || await tx.workflowRun.findFirst({ where: {
    runtimeBindingId, status: { notIn: ['completed','failed','cancelled','blocked'] }
  }, select: { id: true } }) || await tx.crewWorkClaim.findFirst({ where: {
    runtimeBindingId, doneAt: null, expiresAt: { gt: now }
  }, select: { id: true } }) || await tx.operationalWork.findFirst({ where: {
    state: { in: ['EXECUTING','LEASED','WAITING','UNCERTAIN'] },
    OR: [{ observedBindingId: runtimeBindingId }, { assignment: { routeKind: 'solo', routeId: runtimeBindingId } }]
  }, select: { id: true } }) || await tx.jobRecord.findFirst({ where: {
    status: { in: ['PENDING','RUNNING'] },
    OR: [...ids.map(id => ({ payloadJson: { path: ['runtimeBindingId'], equals: id } })),
      ...accounts.map(id => ({ payloadJson: { path: ['whatsAppAccountId'], equals: id } }))]
  }, select: { id: true } });
  if (outstanding) throw new Error('Drain queued deliveries, workflows and pending operations on both senders first.');
}

async function requireReconciledFiles(root: string, accountId: string) {
  const home = path.dirname(pluginDatabaseDirectory(root, accountId, 'plugin'));
  if (path.dirname(home) !== path.resolve(root)) throw new Error('Invalid sender storage directory.');
  const directory = await lstat(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (directory && (!directory.isDirectory() || (await readdir(home)).length)) {
    throw new Error('Reconcile account-owned plugin databases before replacing the sender.');
  }
}

export async function changeAccount(db: PrismaClient, input: {
  botId: string; revision: number; accountId: string; actor: string; pluginDatabaseDir: string;
}) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
    const bot = await tx.bot.findUniqueOrThrow({ where: { id: input.botId }, include: { account: { include: { runtimeBinding: true } } } });
    if (bot.revision !== input.revision) throw new Error('Refresh the bot before replacing its account.');
    if (bot.whatsAppAccountId === input.accountId) return bot.id;
    const target = await tx.whatsAppAccount.findUniqueOrThrow({ where: { id: input.accountId }, include: { runtimeBinding: { include: { whatsAppSession: true } }, bot: true } });
    if (target.retiredAt || target.bot || !target.runtimeBinding || !linkedSender(target)) throw new Error('Select an unassigned, linked sender.');
    const source = bot.account?.runtimeBinding, next = target.runtimeBinding;
    if (!source) throw new Error('Reconcile the previous runtime binding first.');
    const ids = source ? [source.id, next.id] : [next.id];
    if (source?.desiredRunning || next.desiredRunning || await tx.runtimeLease.count({
      where: { runtimeBindingId: { in: ids }, expiresAt: { gt: new Date() } }
    })) throw new Error('Stop both senders and wait for their runtime leases to expire.');
    await requireIdle(tx, ids, bot.whatsAppAccountId ? [bot.whatsAppAccountId, target.id] : [target.id]);
    if (await tx.flowSession.count({ where: { runtimeBindingId: { in: ids }, status: 'ACTIVE', expiresAt: { gt: new Date() } } }))
      throw new Error('Complete active conversations before changing senders.');
    if (await tx.botPluginRecord.count({ where: { botId: bot.id, pluginId: { in: ['$prompt', '$private'] },
      updatedAt: { gt: new Date(Date.now() - 30 * 60 * 1000) } } }))
      throw new Error('Wait for pending personal prompts to finish before changing senders.');
    let inCrew = false;
    if (source) {
      for (const id of [source.whatsAppAccountId, target.id]) await requireReconciledFiles(input.pluginDatabaseDir, id);
      // Existing community transfer does membership, archive lineage and host-role checks.
      if (await tx.unit.count({ where: { authority: null, whatsAppAccountId: source.whatsAppAccountId, kind: { in: ['GROUP','COMMUNITY'] }, chats: { some: {} } } }))
        throw new Error('Complete the checked community and plugin data transfers first.');
      if (await tx.privateChatProfile.count({ where: { runtimeBindingId: next.id } }))
        throw new Error('Reconcile existing private assignments on the replacement first.');
      const settings = await tx.botSetting.findUnique({ where: { key: CREWS_SETTING_KEY } });
      const crews = settings ? crewDocument.parse(settings.valueJson) : { version: 1, crews: [] };
      const original = JSON.stringify(crews);
      for (const crew of crews.crews) {
        if (crew.employerBindingId === next.id || crew.workers.some(w => w.bindingId === next.id)) throw new Error('Replacement is already in a crew.');
        if (crew.employerBindingId === source.id) crew.employerBindingId = next.id;
        for (const worker of crew.workers) if (worker.bindingId === source.id) worker.bindingId = next.id;
      }
      inCrew = JSON.stringify(crews) !== original;
      if (inCrew) {
        await reconcileSenderChats(tx, source.id, input.actor, true);
        await tx.botSetting.update({ where: { key: CREWS_SETTING_KEY }, data: { valueJson: JSON.parse(JSON.stringify(crews)) } });
      }
      await tx.privateContextChoice.deleteMany({ where: { runtimeBindingId: { in: ids } } });
      await tx.privateChatProfile.updateMany({ where: { runtimeBindingId: source.id }, data: { runtimeBindingId: next.id } });
      await tx.operationalAssignment.updateMany({ where: { routeKind: 'solo', routeId: source.id, active: true },
        data: { routeId: next.id, revision: { increment: 1 } } });
    }
    await tx.unit.updateMany({ where: { ownerBotId: bot.id, kind: 'ACCOUNT' }, data: { whatsAppAccountId: target.id } });
    await tx.bot.update({ where: { id: bot.id }, data: {
      whatsAppAccountId: target.id, revision: { increment: 1 },
      changes: { create: { fromAccountId: bot.whatsAppAccountId, toAccountId: target.id, actor: input.actor } }
    } });
    const previousPresentation = await readPresentation(tx, source.whatsAppAccountId, bot.id);
    await queuePresentation(tx, target.id, bot.id, { name: true, picture: bot.avatar !== null || previousPresentation?.managesPicture === true });
    if (inCrew) await reconcileSenderChats(tx, next.id, input.actor, false);
    const crewsForBot = await tx.crewMembership.findMany({ where: { botId: bot.id } });
    for (const row of await tx.unitAuthority.findMany({ where: partyFilter(bot.id, crewsForBot.map(m => m.crewId)) }))
      await projectUnit(tx, row.unitId, false);
    await tx.runtimeBinding.update({ where: { id: source.id }, data: { autoRecoverEnabled: false, desiredRunning: false } });
    await tx.whatsAppAccount.update({ where: { id: source.whatsAppAccountId }, data: { retiredAt: new Date() } });
    return bot.id;
  }, { isolationLevel: 'Serializable' });
}
