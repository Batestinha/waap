import { UnitResolver } from '../../governance/units/unitResolver';
import type { PrismaClient } from '@prisma/client';
import { conversationContract, type ConversationCapabilities, type ConversationExtension } from '../../../../packages/plugin-sdk/src/conversation';
import { commandConversationExecution } from '../../../adminBot/router/commandConversation';
import { isDelegatedCommandRunning } from '../../../adminBot/router/commandDelegation';
import { PrismaAuditLogger, type AuditRecordInput } from '../../audit/auditLog';
import type { AppConfig } from '../../config/runtimeConfig';
import { CORE_EN_MESSAGES } from '../../i18n/defaultCatalog';
import { logger } from '../../logging/logger';
import { assistantErrorDetails } from '../../logging/errorDetails';
import { assistantErrorModelUsage, createAssistantModelFromSettings, PrismaAssistantAccountRouteStore, resolveAssistantModelProviderFromSettings } from '../../nlAssistant/accounts';
import { parseAssistantConfig, type AssistantConfig } from '../../nlAssistant/config';
import type { AssistantModel } from '../../nlAssistant/model';
import { PrismaAssistantQuotaStore, type AssistantQuotaReservationInput } from '../../nlAssistant/quota';
import { renderAssistantReplyChart } from '../../nlAssistant/replyChart';
import { assistantReplyDeliveryActions, sendAssistantReplyDelivery } from '../../nlAssistant/replyMedia';
import { createAssistantWebSearchTool, searchConfiguredWeb } from '../../nlAssistant/webSearch';
import { runWithPaceTier } from '../../transport/paceGate';
import { markPrivateMessageRequester } from '../../transport/privateMessageSafety';
import { hostContractProvider, workflowCallerContract } from '../hostContracts';
import type { LoadedPluginRecord, LoadedPluginRuntime } from '../manager/pluginRuntimeLoader';
import type { BotPlugin } from '../types';
import type { ConversationProvider } from './conversationTypes';
import { pluginConfigControls } from './pluginConfigControls';

export function conversationOwner(records: LoadedPluginRecord[]) {
  const manifests = records.map(record => record.plugin.manifest);
  const owner = hostContractProvider(manifests, conversationContract);
  if (!owner || hostContractProvider(manifests, workflowCallerContract('assistant'))?.pluginId !== owner.pluginId) return;
  return records.find(record => record.plugin.manifest.pluginId === owner.pluginId &&
    record.verifiedConversation && /^[0-9a-f]{64}$/.test(record.verifiedDigest ?? ''));
}

function capabilities(db: PrismaClient, config: AppConfig, runtime: LoadedPluginRuntime, pluginId: string) {
  const audit = new PrismaAuditLogger(db);
  const quota = new PrismaAssistantQuotaStore(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const store = new PrismaAssistantAccountRouteStore(db);
  const task = { pluginId, id: 'reply', locality: 'cloud-required' as const, tier: 'balanced' as const };
  async function model(settings: AssistantConfig, scopeId: string): Promise<AssistantModel> {
      const model = await createAssistantModelFromSettings(parseAssistantConfig(settings), config, { scopeId, db, store, task });
      return { decide: input => model.decide(input), usageSummary: () => model.usageSummary?.(),
        ...(model.classify ? { classify: model.classify.bind(model) } : {}), turnBudgetMs: model.turnBudgetMs };
    }
  return {
    log: logger.child({ pluginId }),
    async accountLabels() { return (await store.listActive()).map(row => row.label); },
    async profileVoice(unitId: string) {
      const bot = await db.bot.findUniqueOrThrow({ where: { whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID }, select: { id: true } });
      const owner = { ownerBotId: bot.id, unitId };
      return db.assistantScopePersonality.upsert({ where: { ownerBotId_unitId: owner },
        create: { ...owner, mode: 'REVIEW' }, update: {}, select: { replyStyle: true } });
    },
    coreMessage: (key: string) => CORE_EN_MESSAGES[key],
    pluginControls(id: string) {
      const plugin = runtime.plugins.find(p => p.manifest.pluginId === id);
      return plugin ? pluginConfigControls(plugin.manifest) : [];
    },
    recordAudit: (event: AuditRecordInput) => audit.record(event),
    reserve: (input: AssistantQuotaReservationInput) => quota.reserve({ ...input, quotaKey: pluginId }),
    errorUsage: assistantErrorModelUsage,
    errorDetails: assistantErrorDetails,
    provider: (settings: AssistantConfig) => resolveAssistantModelProviderFromSettings(parseAssistantConfig(settings), store, task),
    async modelForUnit(settings: AssistantConfig, unitId: string): Promise<AssistantModel> {
      const profile = await new UnitResolver(db, config.RUNTIME_BINDING_ID).profileInContext(unitId);
      if (!profile) throw new Error('No serving profile.');
      return model(settings, profile);
    },
    model,
    markRequester: markPrivateMessageRequester,
    delegated: isDelegatedCommandRunning,
    interactive: <T>(run: () => Promise<T>) => runWithPaceTier('interactive', run),
    withConversation: commandConversationExecution.run.bind(commandConversationExecution),
    searchTool: (options: Parameters<typeof createAssistantWebSearchTool>[0]) => createAssistantWebSearchTool({
      ...options, search: input => searchConfiguredWeb({ ...input, appConfig: config })
    }),
    chart: renderAssistantReplyChart,
    deliveryActions: assistantReplyDeliveryActions,
    deliver: sendAssistantReplyDelivery
  } satisfies ConversationCapabilities & Record<string, unknown>;
}

type Extension = ConversationExtension<ReturnType<typeof capabilities>, ConversationProvider>;

// Only a validated immutable store artifact can be the runtime's provider. No fallback to a bundled implementation.
export function bindConversationProvider(runtime: LoadedPluginRuntime, db: PrismaClient, config: AppConfig) {
  const owner = conversationOwner(runtime.pluginRecords);
  const candidate = owner?.plugin as (BotPlugin & Partial<Extension>) | undefined;
  if (!owner || !candidate?.bindConversation) return;
  const provider = candidate.bindConversation(capabilities(db, config, runtime, candidate.manifest.pluginId));
  // Preserve manifest object identity, verified controls and the installation's normal lifecycle.
  const publicConfig = { RUNTIME_BINDING_ID: config.RUNTIME_BINDING_ID } as AppConfig;
  if (!provider.default.registerHooks || !provider.default.registerCommands) throw new Error('Missing conversation handlers');
  const { registerHooks, registerCommands } = provider.default;
  candidate.registerHooks = context => registerHooks({ ...context, config: publicConfig });
  candidate.registerCommands = context => registerCommands({ ...context, config: publicConfig });
  return { ...provider, manifest: candidate.manifest, plugin: candidate };
}
