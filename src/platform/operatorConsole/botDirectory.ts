import { accountContract, accessOwner, parseAccess } from '../integrations/accountDelivery';
import { conversationContract } from '../../../packages/plugin-sdk/src/conversation';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { changeAccount, copyProfile, createBot, presentation, routeInput, setBotRoute } from '../bots/botService';
import { runBotTask } from '../bots/execution';
import { loadConsolePluginSource } from './consolePluginSource';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';

const id = z.string().min(1);
const revision = z.number().int().positive();
const label = z.string().trim().min(1).max(100);
const mutation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('accountAccess'), botId:id, revision, pluginId:id,
    mode:z.enum(['inherit','enabled','disabled']), grant:id.optional(), revoke:id.optional() }).strict(),
  presentation.extend({ action: z.literal('create') }),
  presentation.extend({ action: z.literal('edit'), botId: id, revision }),
  routeInput.extend({ action: z.literal('route') }),
  z.object({ action: z.literal('profile'), name: label, copyFrom: id.optional() }).strict(),
  z.object({ action: z.literal('account'), botId: id, revision, accountId: id, confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('enable'), profileId: id, pluginId: id, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('run'), botId: id, pluginId: id }).strict()
]);

export class BotDirectory {
  constructor(private readonly db: PrismaClient, private readonly config: AppConfig) {}

  private async accountProvider() {
    const rows = await this.db.pluginInstallation.findMany({
      where:{status:'INSTALLED',removedAt:null,trustLevel:{in:['OFFICIAL','VERIFIED']}},
      select:{packageManifestJson:true}
    });
    const providers = rows.flatMap(row => {
      const result = pluginPackageManifestSchema.safeParse(row.packageManifestJson);
      return result.success && result.data.hostContracts?.some(c => c.contract === accountContract)
        ? [result.data.pluginId] : [];
    });
    return providers.length === 1 ? providers[0] : undefined;
  }

  async read() {
    const [bots, accounts, profiles, installed, pendingVoices] = await Promise.all([
      this.db.bot.findMany({ orderBy: { name: 'asc' }, include: { routes: true } }),
      this.db.whatsAppAccount.findMany({ where: { runtimeBinding: { whatsAppSession: { role: 'ACTIVE_ROUTED' } } },
        select: { id: true, displayName: true, identityId: true, bot: { select: { id: true } }, runtimeBinding: { select: { displayName: true, desiredRunning: true } } } }),
      this.db.botProfile.findMany({ where: { kind: { not: 'GLOBAL' } }, orderBy: { name: 'asc' },
        select: { id: true, name: true, pluginInstances: { where: { enabled: true }, select: { pluginId: true, configJson: true } },
          _count: { select: { routes: true, privateChats: true, chats: true } } } }),
      this.db.pluginInstallation.findMany({ where: { status: 'INSTALLED' }, select: { packageManifestJson: true } }),
      this.db.assistantScopePersonality.count({ where: { ownerBotId: null } })
    ]);
    const providers = new Set<string>();
    const plugins = installed.flatMap<{ name: string; pluginId: string; environments: import('../../../packages/plugin-sdk/src/execution').Environment[] }>(row => {
      const result = pluginPackageManifestSchema.safeParse(row.packageManifestJson);
      if (!result.success) return [];
      if (result.data.hostContracts?.some(item => item.contract === conversationContract)) {
        const { name, pluginId } = result.data;
        providers.add(pluginId);
        return [{ name, pluginId, environments: ['private','self'] }];
      }
      if (!result.data.execution) return [];
      const { name, pluginId, execution } = result.data;
      return [{ name, pluginId, environments: execution.environments }];
    });
    const visible = profiles.map(({ pluginInstances, ...profile }) => ({ ...profile, pluginInstances: pluginInstances
      .filter(instance => !providers.has(instance.pluginId) || (instance.configJson as { personalMessages?: boolean } | null)?.personalMessages === true)
      .map(({ pluginId }) => ({ pluginId })) }));
    const owner = await this.accountProvider();
    const settings = owner ? await this.db.botPluginRecord.findMany({
      where:{pluginId:accessOwner,key:owner}, select:{botId:true,value:true}
    }) : [];
    const access = owner ? bots.map(bot => ({ botId:bot.id, pluginId:owner,
      ...parseAccess(settings.find(row => row.botId === bot.id)?.value) })) : [];
    return { bots, access, accounts: accounts.map(a => ({ id: a.id, name: a.displayName || a.runtimeBinding?.displayName || a.id,
      ready: !a.bot && !!a.identityId && !a.runtimeBinding?.desiredRunning })), profiles: visible, plugins, pendingVoices };
  }

  async change(raw: unknown, actor: string) {
    const input = mutation.parse(raw);
    switch (input.action) {
      case 'accountAccess': {
        if (input.pluginId !== await this.accountProvider() || input.grant && input.revoke)
          throw new Error('Choose a single account service and access change.');
        return this.db.$transaction(async tx => {
          const updated = await tx.bot.updateMany({where:{id:input.botId,revision:input.revision}, data:{revision:{increment:1}}});
          if (updated.count !== 1) throw new Error('Refresh the bot before editing access.');
          const units = await tx.unit.findMany({where:{ownerBotId:input.botId,kind:'ACCOUNT'},take:2});
          if (units.length !== 1) throw new Error('Bot needs one account unit.');
          const key = { botId:input.botId, unitId:units[0]!.id, pluginId:accessOwner, key:input.pluginId };
          const where = {botId_unitId_pluginId_key:key};
          const before = parseAccess((await tx.botPluginRecord.findUnique({where}))?.value);
          const grants = new Set(before.grants);
          if (input.grant) {
            await tx.waIdentity.findUniqueOrThrow({where:{id:input.grant},select:{id:true}});
            grants.add(input.grant);
          }
          if (input.revoke) grants.delete(input.revoke);
          const value = {mode:input.mode,grants:[...grants]};
          await tx.botPluginRecord.upsert({where,create:{...key,value},update:{value}});
          await tx.auditLog.create({data:{action:'account_access.changed',targetJson:{botId:input.botId},
            metadataJson:{actor,mode:input.mode,grantCount:grants.size}}});
          return {};
        });
      }
      case 'create': return createBot(this.db, { name: input.name, avatar: input.avatar });
      case 'edit': return this.db.bot.update({ where: { id: input.botId, revision: input.revision },
        data: { name: input.name, ...(input.avatar !== undefined && { avatar: input.avatar }), revision: { increment: 1 } } });
      case 'route': return setBotRoute(this.db, { botId: input.botId, surface: input.surface, profileId: input.profileId,
        ordinarySelfPlugins: input.ordinarySelfPlugins });
      case 'account': return changeAccount(this.db, { ...input, actor, pluginDatabaseDir: this.config.PLUGIN_DATABASE_DIR });
      case 'profile': return input.copyFrom ? copyProfile(this.db, input.copyFrom, input.name)
        : this.db.botProfile.create({ data: { name: input.name, kind: 'GROUP_BUNDLE' } });
      case 'enable':
      case 'run': {
        const record = await loadConsolePluginSource(this.db, this.config, input.pluginId);
        const assistant = input.action === 'enable' && record?.verifiedConversation === true;
        if (!record || (!assistant && !record.plugin.manifest.execution)) throw new Error('Choose an installed bot plugin.');
        if (input.action === 'run') return await runBotTask(this.db, record.plugin, input.botId, 'console', actor) ?? {};
        const key = { botProfileId: input.profileId, pluginId: input.pluginId };
        await this.db.botProfile.findFirstOrThrow({ where: { id: input.profileId, kind: { not: 'GLOBAL' } } });
        const current = await this.db.pluginInstance.findUnique({ where: { pluginId_botProfileId: key } });
        const settings = assistant ? { ...(current?.configJson as Record<string, unknown> ?? {}),
          personalMessages: input.enabled, ...(input.enabled && { enabled: true }) } : current?.configJson ?? {};
        if (input.enabled) await record.plugin.manifest.configSchema.parseAsync(settings);
        const enabled = assistant && !input.enabled ? current?.enabled ?? false : input.enabled;
        const configJson = JSON.parse(JSON.stringify(settings));
        await this.db.pluginInstance.upsert({ where: { pluginId_botProfileId: key },
          create: { ...key, enabled, configJson }, update: { enabled, ...(assistant && { configJson }) } });
        return { enabled: input.enabled };
      }
    }
  }
}
