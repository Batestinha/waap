import { repairCoverage } from './unitDirectory';
import { unitDirectory, unitChange, changeUnit } from './unitDirectory';
import { ruleInput, crewRules, changeCrewRule, joinPreview } from '../governance/crews/profileRules';
import { conversationContract } from '../../../packages/plugin-sdk/src/conversation';
import { z } from 'zod';
import { botPresentationKey, presentationState } from '../bots/presentationSync';
import { AccountProfilePictureService } from './accountProfilePicture';
import { LocalChatArchiveMediaStore } from '../chatArchive/chatArchiveMediaStore';
import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { changeAccount, copyProfile, createBot, creation, editBotPresentation, linkedSender, restoreAccount, presentation, routeInput, setBotRoute } from '../bots/botService';
import { runBotTask } from '../bots/execution';
import { loadConsolePluginSource } from './consolePluginSource';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';

const id = z.string().min(1);
const revision = z.number().int().positive();
const label = z.string().trim().min(1).max(100);
const mutation = z.discriminatedUnion('action', [
  ruleInput,
  z.object({ action: z.literal('joinPreview'), crewId: id, bindingId: id }).strict(),
  creation.extend({ action: z.literal('create') }),
  z.object({ action: z.literal('restore'), accountId: id, confirm: z.literal(true) }).strict(),
  presentation.extend({ action: z.literal('edit'), botId: id, revision }),
  routeInput.extend({ action: z.literal('route') }),
  z.object({ action: z.literal('profile'), name: label, copyFrom: id.optional() }).strict(),
  z.object({ action: z.literal('account'), botId: id, revision, accountId: id, confirm: z.literal(true) }).strict(),
  z.object({ action: z.literal('enable'), profileId: id, pluginId: id, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('run'), botId: id, pluginId: id, unitId: id.optional() }).strict()
]);

export class BotDirectory {
  constructor(private readonly db: PrismaClient, private readonly config: AppConfig) {}

  // Read only the metadata needed for migration review, never the learned content.
  async pendingVoices(after?: string) {
    const rows = await this.db.assistantUnitPersonality.findMany({
      where: { ownerBotId: null, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: 'asc' }, take: 26,
      select: { id: true, name: true, scope: { select: { name: true } }, unit: { select: { name: true } },
        _count: { select: { assignments: true } } }
    });
    return { voices: rows.slice(0, 25), next: rows.length > 25 ? rows[24]!.id : null };
  }

  async read() {
    const [bots, accounts, profiles, installed, pendingVoices] = await Promise.all([
      this.db.bot.findMany({ orderBy: { name: 'asc' }, include: { routes: true, assignmentOverrides: { where: { targetId: '' }, select: { surface: true } } } }),
      this.db.whatsAppAccount.findMany({ where: { runtimeBinding: { whatsAppSession: { role: 'ACTIVE_ROUTED' } } },
        select: { id: true, retiredAt: true, lastReadyAt: true, restrictions: true, displayName: true, phoneNumber: true, identityId: true, bot: { select: { id: true } }, runtimeBinding: { select: {
          id: true, displayName: true, desiredRunning: true, envFile: true,
          _count: { select: {
            groups: { where: { enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null, chatProfiles: { some: {} } } },
            privateChatProfiles: { where: { botProfileId: { not: null } } },
            runtimeLeases: { where: { expiresAt: { gt: new Date() } } }
          } },
          whatsAppSession: { select: { role: true, readyAt: true, state: true, whatsAppAccountId: true } }
        } } } }),
      this.db.botProfile.findMany({ where: { kind: { not: 'GLOBAL' } }, orderBy: { name: 'asc' },
        select: { id: true, name: true, pluginInstances: { where: { enabled: true }, select: { pluginId: true, configJson: true } },
          _count: { select: { routes: true, privateChats: true, chats: true } } } }),
      this.db.pluginInstallation.findMany({ where: { status: 'INSTALLED' }, select: { packageManifestJson: true } }),
      this.db.assistantUnitPersonality.count({ where: { ownerBotId: null } })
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
    const presentationRows = bots.length ? await this.db.runtimeSetting.findMany({
      where: { key: botPresentationKey, whatsAppAccountId: { in: bots.map(bot => bot.whatsAppAccountId) } },
      select: { whatsAppAccountId: true, valueJson: true }
    }) : [];
    const presentationByAccount = new Map(presentationRows.map(row => [row.whatsAppAccountId, presentationState(row.valueJson)]));
    return { units: await unitDirectory(this.db), bots: bots.map(bot => {
      const state = presentationByAccount.get(bot.whatsAppAccountId);
      const syncStatus = state?.botId !== bot.id ? 'pending' : state.failed ? 'failed' :
        state.namePending || state.picturePending ? 'pending' : 'applied';
      return { ...bot, syncStatus };
    }), rules: await crewRules(this.db), accounts: accounts.map(a => ({ id: a.id, name:
      [...new Set([a.displayName || a.runtimeBinding?.displayName, a.phoneNumber].filter(Boolean))].join(' · ') || a.id,
      chats: a.runtimeBinding?._count.groups ?? 0, privateAssignments: a.runtimeBinding?._count.privateChatProfiles ?? 0,
      bindingId: a.runtimeBinding?.id, running: a.runtimeBinding?.desiredRunning, state: a.runtimeBinding?.whatsAppSession.state,
      envFile: a.runtimeBinding?.envFile, retiredAt: a.retiredAt, restrictions: a.restrictions,
      ready: !a.retiredAt && !a.bot && linkedSender(a) && !a.runtimeBinding?._count.runtimeLeases && !a.runtimeBinding?.desiredRunning })), profiles: visible, plugins, pendingVoices };
  }

  repair(raw: unknown, operations: Parameters<typeof repairCoverage>[2]) { return repairCoverage(this.db, raw, operations); }

  private async wakeAssistance(requestId: string) {
    const row = await this.db.crewAssistance.findUnique({ where: { id: requestId } });
    if (!row?.viaId || !row.approved) return;
    const bot = await this.db.bot.findUnique({ where: { id: row.viaId },
      select: { account: { select: { runtimeBinding: { select: { id: true } } } } } });
    const binding = bot?.account.runtimeBinding?.id;
    if (!binding) return;
    const { botJobQueueFor } = await import('../jobs/queue');
    await botJobQueueFor(binding).add('crew.assist', { type: 'crew.assist', payload: { requestId } },
      { jobId: 'crew-approval-' + requestId + '-' + row.version, priority: 1, attempts: 2, removeOnComplete: true });
  }

  async change(raw: unknown, actor: string) {
    const unit = unitChange.safeParse(raw);
    if (unit.success) {
      const result = await changeUnit(this.db, unit.data, actor);
      const decision = unit.data;
      if (decision.action === 'assistanceDecision' && decision.approve) {
        // The committed decision remains due for the recovery sweep if the queue is unavailable.
        await this.wakeAssistance(decision.requestId).catch(() => undefined);
      }
      return result;
    }
    const input = mutation.parse(raw);
    if (input.action === 'rule' || input.action === 'profile') throw new Error('Configure profiles in the owning unit.');
    if (input.action === 'route' && (input.surface !== 'self' || !input.profileId || !await this.db.unitProfile.count({
      where: { profileId: input.profileId, retired: false, unit: { ownerBotId: input.botId, kind: 'BOT', authority: { defaultProfileId: input.profileId } } }
    }))) throw new Error('Configure the bot unit first.');
    switch (input.action) {

      case 'joinPreview': return this.db.$transaction(tx => joinPreview(tx, input.crewId, input.bindingId));
      case 'create': {
        const picture = input.avatar === undefined
          ? await new AccountProfilePictureService(this.db, new LocalChatArchiveMediaStore(this.config.MEDIA_STORAGE_DIR)).read(input.accountId)
          : null;
        const cached = picture && picture.buffer.length <= 375_000 && /^image\/(jpeg|png|webp)$/.test(picture.mimeType)
          ? `data:${picture.mimeType};base64,${picture.buffer.toString('base64')}` : undefined;
        return createBot(this.db, { name: input.name, avatar: input.avatar ?? cached, accountId: input.accountId }, actor, cached !== undefined);
      }
      case 'restore': return restoreAccount(this.db, input.accountId, actor);
      case 'edit': return editBotPresentation(this.db, input);
      case 'route': return setBotRoute(this.db, { botId: input.botId, surface: input.surface, profileId: input.profileId,
        ordinarySelfPlugins: input.ordinarySelfPlugins });
      case 'account': return changeAccount(this.db, { ...input, actor, pluginDatabaseDir: this.config.PLUGIN_DATABASE_DIR });
      case 'enable':
      case 'run': {
        const record = await loadConsolePluginSource(this.db, this.config, input.pluginId);
        const assistant = input.action === 'enable' && record?.verifiedConversation === true;
        if (!record || (!assistant && !record.plugin.manifest.execution)) throw new Error('Choose an installed bot plugin.');
        if (input.action === 'run') return await runBotTask(this.db, record.plugin, input.botId, 'console', actor, input.unitId) ?? {};
        const key = { botProfileId: input.profileId, pluginId: input.pluginId };
        await this.db.botProfile.findFirstOrThrow({ where: { id: input.profileId, kind: { not: 'GLOBAL' }, ownership: { retired: false, unit: { authority: { isNot: null } } } } });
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
