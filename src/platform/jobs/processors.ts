import { PluginRuntimeActivationState, PluginRuntimeConsumerKind } from '@prisma/client';
import { loadConfigWithDbOverrides, RuntimeConfigService } from '../config/configModel';
import { ensureRuntimeBinding } from '../tenancy/accountTenant';
import { logger } from '../logging/logger';
import { OutboxService } from '../outbox/outboxService';
import { createRuntimeTransport } from '../transport/factory';
import type { TransportAdapter } from '../transport/transportTypes';
import { OWNER_ONBOARDING_DECISION_PURPOSE, OwnerManager } from '../governance/owners/ownerManager';
import { PermissionManager } from '../governance/permissions/permissionManager';
import { PluginManager } from '../pluginRuntime/manager/pluginManager';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from '../pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader } from '../pluginRuntime/manager/pluginRuntimeLoader';
import { installedOfficialCatalogPluginSources } from '../pluginRuntime/manager/officialCatalogRuntime';
import { migrateOfficialPluginIds } from '../pluginRuntime/manager/officialPluginIdMigration';
import { BUNDLED_PLUGIN_SOURCES } from '../pluginRuntime/registry';
import { PluginActionExecutor } from '../pluginRuntime/runtime/pluginActionExecutor';
import { createPluginCommunityOperations } from '../pluginRuntime/runtime/pluginCommunityOperations';
import { createPluginDatabaseRegistry } from '../pluginRuntime/runtime/pluginDatabase';
import { PluginEventDispatcher } from '../pluginRuntime/runtime/pluginEventDispatcher';
import { PluginServiceRegistry } from '../pluginRuntime/runtime/pluginServiceRegistry';
import {
  PluginRuntimeActivationSession,
  createPluginRuntimeActivationRequester
} from '../pluginRuntime/runtime/pluginRuntimeActivationSession';
import { standaloneWorkerPluginConsumerKey } from '../pluginRuntime/runtime/pluginRuntimeRevisionService';
import { createRedisPluginEphemeralStoreFactory } from '../pluginRuntime/runtime/pluginEphemeralStore';
import { LocalPluginMediaStore } from '../pluginRuntime/runtime/pluginMediaStore';
import { PluginScopeResolver } from '../pluginRuntime/runtime/pluginScopeResolver';
import { FlowEngine } from '../../adminBot/flows/flowEngine';
import { GroupManager } from '../governance/groups/groupManager';
import { ContactCacheService } from '../governance/authz/contactCache';
import { PolicyEngine } from '../governance/authz/policyEngine';
import { IdentityAddressService } from '../identity/identityAddressService';
import { createBotJobWorker } from './botJobProcessor';
import { createJobQueue } from './queue';
import { recoverStartupJobs } from './startupRecovery';
import { scheduleContactRefresh } from './contactRefresh';
import { PrismaAuditLogger } from '../audit/auditLog';
import { prisma } from '../db/prisma';
import { I18nService } from '../i18n';
import { assertContainerRuntime } from '../runtime/containerRuntime';
import { ChatArchiveService, createChatArchiveTransport, LocalChatArchiveMediaStore } from '../chatArchive';
import { PrismaPluginDataStore } from '../pluginRuntime/manager/pluginDataStore';
import type { PluginServiceRegistrationContext } from '../pluginRuntime/types';

let startupPluginRuntimeActivation: PluginRuntimeActivationSession | undefined;

async function main(): Promise<void> {
  assertContainerRuntime('Standalone worker', 'docker compose --profile worker up worker');
  const config = await loadConfigWithDbOverrides();
  await ensureRuntimeBinding(prisma, config.RUNTIME_BINDING_ID, config.WHATSAPP_SESSION_ID, config.WHATSAPP_ACCOUNT_ID);
  const runtimeConfig = new RuntimeConfigService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const identityAddresses = new IdentityAddressService(prisma, config.WA_PRIMARY_TRANSPORT_PROVIDER, logger);
  const chatArchive = new ChatArchiveService(prisma, config.WHATSAPP_ACCOUNT_ID, {
    mediaStore: new LocalChatArchiveMediaStore(config.MEDIA_STORAGE_DIR),
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    identityAddresses
  });
  const runtimeTransport = createRuntimeTransport(config, { identityAddresses });
  identityAddresses.bindSource(runtimeTransport);
  const transport: TransportAdapter = createChatArchiveTransport(
    runtimeTransport,
    {
      archive: chatArchive,
      policy: () => runtimeConfig.cachedChatArchivePolicy(config)
    }
  );

  const i18n = new I18nService({ db: prisma, whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID });
  const ownerManager = new OwnerManager(
    config,
    prisma,
    new PrismaAuditLogger(prisma),
    i18n,
    identityAddresses
  );
  const permissionManager = new PermissionManager(prisma, new PrismaAuditLogger(prisma), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  await migrateOfficialPluginIds(prisma, {
    pluginDatabaseDir: config.PLUGIN_DATABASE_DIR,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
  });
  await i18n.refreshSourceBackedLanguagePacks({ allAccounts: true });
  await i18n.loadInstalledLanguagePacks();
  const activePluginRuntime = await PluginRuntimeActivationSession.begin({
    db: prisma,
    consumerKey: standaloneWorkerPluginConsumerKey(config.RUNTIME_BINDING_ID),
    consumerKind: PluginRuntimeConsumerKind.STANDALONE_WORKER,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    logger
  });
  startupPluginRuntimeActivation = activePluginRuntime;
  const officialCatalogPlugins = await installedOfficialCatalogPluginSources(prisma);
  const pluginRuntime = await new PluginRuntimeLoader({
    db: prisma,
    bundledPlugins: [...BUNDLED_PLUGIN_SOURCES, ...officialCatalogPlugins],
    policy: pluginLoadPolicyFromConfig(config)
  }).loadPlugins();
  for (const plugin of pluginRuntime.plugins) {
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), plugin.manifest.messageNamespace, plugin.manifest.defaultMessages);
  }
  const pluginManager = new PluginManager(
    prisma,
    pluginRuntime.plugins.map((plugin) => plugin.manifest),
    new PrismaAuditLogger(prisma),
    {
      ...pluginManagerOptionsFromConfig(config),
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      runtimePluginSources: pluginRuntime.pluginRecords,
      runSourceBackedDataMigrations: true,
      requestRuntimeActivation: createPluginRuntimeActivationRequester({ db: prisma })
    }
  );
  await pluginManager.prepareSourceBackedDatabases();
  const pluginPolicy = new PolicyEngine(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const explainPluginPermission = async (
    input: Parameters<NonNullable<PluginServiceRegistrationContext['explainPermission']>>[0]
  ) => {
    const { actorIdentityId, targetIdentityId, ...permissionInput } = input;
    const targetAddress = targetIdentityId
      ? await identityAddresses.resolveStableIdentityById(targetIdentityId)
      : undefined;
    return pluginPolicy.explainIdentity({
      actorIdentityId,
      ...permissionInput,
      ...(targetAddress ? { targetWid: targetAddress.canonicalWid } : {})
    });
  };
  const pluginMediaStore = new LocalPluginMediaStore({
    rootDir: config.MEDIA_STORAGE_DIR,
    transport,
    logger
  });
  const queue = createJobQueue(config);
  const flowEngine = new FlowEngine(
    transport,
    prisma,
    undefined,
    queue,
    config.RUNTIME_BINDING_ID,
    undefined,
    async ({ session }) => i18n.translatorForIdentity(session.identityId, session.scopeId),
    identityAddresses
  );
  const outbox = new OutboxService(prisma, new PrismaAuditLogger(prisma), config.RUNTIME_BINDING_ID);
  const groupManager = new GroupManager(prisma, new PrismaAuditLogger(prisma), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const pluginCommunityOperations = createPluginCommunityOperations({
    db: prisma,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    config,
    runtimeConfig,
    groups: groupManager,
    transport,
    identityAddresses,
    chatArchive
  });
  const pluginEphemeralStores = createRedisPluginEphemeralStoreFactory(config.REDIS_URL);
  const databaseRegistryFor = (plugin: (typeof pluginRuntime.plugins)[number]) => (plugin.manifest.databases ?? []).length > 0
    ? createPluginDatabaseRegistry({
        rootDir: config.PLUGIN_DATABASE_DIR,
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        pluginId: plugin.manifest.pluginId,
        declarations: plugin.manifest.databases ?? [],
        logger
      })
    : undefined;
  const pluginServiceRegistry = new PluginServiceRegistry({
    pluginManager,
    identityAddresses,
    audit: new PrismaAuditLogger(prisma),
    logger,
    explainPermission: explainPluginPermission
  });
  const pluginServiceRegistrationContextFor = (plugin: (typeof pluginRuntime.plugins)[number]): PluginServiceRegistrationContext => {
    const pluginId = plugin.manifest.pluginId;
    const databases = databaseRegistryFor(plugin);
    return {
      pluginId,
      manifest: plugin.manifest,
      config,
      logger: logger.child({ pluginId }),
      audit: new PrismaAuditLogger(prisma),
      dataStore: new PrismaPluginDataStore(pluginId, prisma, {
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
      }),
      ephemeralStore: pluginEphemeralStores.create(pluginId),
      mediaStore: pluginMediaStore.forPlugin(pluginId),
      ...(databases ? { databases } : {}),
      services: pluginServiceRegistry.forPlugin(pluginId),
      queue,
      i18n,
      configFor: async (scopeId: string, actorIdentityId?: string | undefined) =>
        (await pluginManager.resolveConfig(pluginId, scopeId, actorIdentityId)).config,
      enabledFor: (scopeId: string) => pluginManager.isEnabled(pluginId, scopeId),
      setConfig: async (scopeId: string, patch: Record<string, unknown>) => {
        const current = (await pluginManager.resolveConfig(pluginId, scopeId)).config;
        await pluginManager.configure(pluginId, scopeId, { ...current, ...patch });
      },
      catalog: {
        listManifests: () => pluginRuntime.plugins.map((candidate) => candidate.manifest),
        enabledFor: (candidatePluginId: string, scopeId: string) => pluginManager.isEnabled(candidatePluginId, scopeId),
        configFor: async (candidatePluginId: string, scopeId: string, actorIdentityId?: string | undefined) =>
          (await pluginManager.resolveConfig(candidatePluginId, scopeId, actorIdentityId)).config
      },
      botCapabilitiesFor: (groupWid: string) => transport.getGroupCapabilities(groupWid),
      getGroupParticipants: (groupWid: string) => transport.getGroupParticipants(groupWid),
      isKnownContact: (wid: string) => transport.isKnownContact(wid),
      getCurrentBotWid: async () => transport.getCurrentBotWid().catch(() => undefined),
      pollVoteReadbackFor: (pollWaMsgId, options) => transport.getPollVotes(pollWaMsgId, options),
      communityGroupWidForScope: pluginCommunityOperations.communityGroupWidForScope,
      communityAnnouncementGroupWidForScope: pluginCommunityOperations.communityAnnouncementGroupWidForScope,
      communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
      isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
      ensureChatArchivePolicyForScope: pluginCommunityOperations.ensureChatArchivePolicyForScope,
      createGroup: pluginCommunityOperations.createGroup,
      registerManagedGroup: pluginCommunityOperations.registerManagedGroup,
      detachManagedGroup: pluginCommunityOperations.detachManagedGroup,
      removeParticipant: pluginCommunityOperations.removeParticipant,
      leaveGroup: pluginCommunityOperations.leaveGroup,
      dismantleManagedGroup: pluginCommunityOperations.dismantleManagedGroup,
      getGroupInviteCode: (groupWid: string) => transport.getGroupInviteCode(groupWid),
      explainPermission: explainPluginPermission,
      platform: {
        transport,
        communityOperations: pluginCommunityOperations
      }
    };
  };
  for (const plugin of pluginRuntime.plugins) {
    pluginServiceRegistry.register(plugin, plugin.registerServices?.(pluginServiceRegistrationContextFor(plugin)));
  }
  const pluginEvents = new PluginEventDispatcher({
    plugins: pluginRuntime.plugins,
    config,
    pluginManager,
    actionExecutor: new PluginActionExecutor({
      transport,
      queue,
      audit: new PrismaAuditLogger(prisma),
      outbox,
      groups: groupManager,
      identityAddresses
    }),
    scopeResolver: new PluginScopeResolver(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID),
    logger,
    audit: new PrismaAuditLogger(prisma),
    queue,
    i18n,
    flowEngine,
    dataStoreFactory: (pluginId) => new PrismaPluginDataStore(pluginId, prisma, {
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
    }),
    ephemeralStoreFactory: pluginEphemeralStores.create,
    mediaStoreFactory: (pluginId) => pluginMediaStore.forPlugin(pluginId),
    databaseRegistryFactory: databaseRegistryFor,
    services: pluginServiceRegistry,
    botCapabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid),
    getGroupParticipants: (groupWid) => transport.getGroupParticipants(groupWid),
    isKnownContact: (wid) => transport.isKnownContact(wid),
    sendText: (chatId, text, options) => transport.sendText(chatId, text, options),
    setGroupSubject: (chatId, subject) => transport.setGroupSubject(chatId, subject),
    resolveIdentityAddress: (wid) => identityAddresses.resolveStableIdentity(wid),
    resolveStableIdentityById: (identityId) => identityAddresses.resolveStableIdentityById(identityId),
    pollVoteReadbackFor: (pollWaMsgId, options) => transport.getPollVotes(pollWaMsgId, options),
    communityGroupWidForScope: pluginCommunityOperations.communityGroupWidForScope,
    communityAnnouncementGroupWidForScope: pluginCommunityOperations.communityAnnouncementGroupWidForScope,
    resolveCommunitySuggestionTarget:
      pluginCommunityOperations.resolveCommunitySuggestionTarget,
    listCommunityGroupSuggestions: (communityJid, joinedSubgroupHintJid) =>
      transport.listCommunityGroupSuggestions(communityJid, joinedSubgroupHintJid),
    rejectCommunityGroupSuggestion: (suggestion, joinedSubgroupHintJid) =>
      transport.rejectCommunityGroupSuggestion(suggestion, joinedSubgroupHintJid),
    communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
    isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
    ensureChatArchivePolicyForScope: pluginCommunityOperations.ensureChatArchivePolicyForScope,
    createGroup: pluginCommunityOperations.createGroup,
    registerManagedGroup: pluginCommunityOperations.registerManagedGroup,
    detachManagedGroup: pluginCommunityOperations.detachManagedGroup,
    removeParticipant: pluginCommunityOperations.removeParticipant,
    leaveGroup: pluginCommunityOperations.leaveGroup,
    dismantleManagedGroup: pluginCommunityOperations.dismantleManagedGroup,
    explainPermission: explainPluginPermission
  });
  await pluginEvents.initialize();
  const startupRecovery = await recoverStartupJobs(queue, prisma, config.RUNTIME_BINDING_ID);
  logger.info(startupRecovery, 'Startup job recovery completed');
  flowEngine.registerPromptHandler(OWNER_ONBOARDING_DECISION_PURPOSE, (lock, activeTransport) =>
    ownerManager.handleFlowPromptLock(lock, activeTransport)
  );

  await transport.start({
    onReady: async (botWid) => {
      flowEngine.markTransportReady();
      await ownerManager.handleBotReady(botWid);
      await permissionManager.seedDefaults();
      await pluginManager.syncDefinitions();
      await scheduleContactRefresh(queue);
    }
  });

  const worker = createBotJobWorker(config, {
    transport,
    outbox,
    queue,
    flowEngine,
    groups: groupManager,
    contacts: new ContactCacheService(),
    pluginEvents
  });
  await activePluginRuntime.markActive(
    pluginRuntime.plugins.map((plugin) => plugin.manifest),
    pluginRuntime.skipped
  );

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void Promise.all([
      worker.close(),
      queue.close(),
      pluginEphemeralStores.close(),
      transport.stop(),
      activePluginRuntime.markStopped()
    ]).finally(() => {
      process.exit(0);
    });
  };

  activePluginRuntime.startMonitor(() => shutdown());

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

void main().catch(async (error) => {
  if (startupPluginRuntimeActivation?.snapshot().state === PluginRuntimeActivationState.LOADING) {
    await startupPluginRuntimeActivation.markFailed(error).catch((activationError) => {
      logger.warn({ error: activationError }, 'Failed to record standalone worker plugin activation failure');
    });
  }
  logger.error({ error }, 'Worker failed');
  process.exitCode = 1;
});
