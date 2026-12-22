import { workerChannel, stagingWorker } from '../pluginRuntime/worker/channel';
import { supervise } from '../pluginRuntime/worker/supervisor';
import { workerTransport } from '../transport/pluginWorkerTransport';
import { createRedisChatEventPublisher } from '../chatEvents/chatEvents';
import { recoverHistory } from '../chatArchive/historyRecovery';
import { OperationalAssignments } from '../governance/crews/operationalAssignments';
import { ChatArchiveExportService } from '../chatArchive/chatArchiveExportService';
import { createPrivateDeliveryStatus } from '../outbox/privateDeliveryStatus';
import { prepareLanguageRevision, scheduleLanguageRevisions } from '../i18n/languagePackRevisions';
import { crewPluginDataHome, scopedRegistry } from '../governance/crews/crewPluginData';
import { PluginUnitSettings } from '../governance/units/pluginUnitSettings';
import { UnitResolver, runtimeProfileForUnit } from '../governance/units/unitResolver';
import { createRedisActionIntents } from '../pluginRuntime/runtime/actionIntents';
import { createFreshScopeMembershipReader } from '../governance/authz/freshScopeMembership';
import { historyCourierId } from '../pluginRuntime/hostContracts';
import { knownGroupSettingsStore } from '../pluginRuntime/runtime/groupSettingsInEffect';
import { archiveView } from '../chatArchive/chatArchiveLineage';
import { AccessRestrictionService, pluginAccessRestrictionsReader } from '../governance/access/accessRestrictionService';
import { hostChatReadConfinements } from '../governance/access/chatReadConfinements';
import { archiveMemberReader } from '../chatArchive/archiveMemberReader';
import { ChatArchiveAccessService } from '../chatArchive/chatArchiveAccessService';
import { authorizeArrivalArchive, deliveryPlanner } from '../chatArchive/archiveCourier';
import { pluginTextReceipt } from '../outbox/pluginTextReceipt';
import { pluginDeploymentConfig } from '../pluginRuntime/runtime/pluginDeploymentConfig';
import { AccountPluginIdentityAccess } from '../pluginRuntime/runtime/pluginIdentityAccess';
import { createHostPollCapabilities } from '../polls/hostPolls';
import { createPluginWorkflowTransport } from '../pluginRuntime/runtime/pluginWorkflowTransport';
import { workflowAuthorizer } from '../workflows/authorization';
import { PluginRuntimeActivationState, PluginRuntimeConsumerKind } from '@prisma/client';
import { loadConfigWithDbOverrides, RuntimeConfigService } from '../config/configModel';
import { ensureRuntimeBinding } from '../tenancy/accountTenant';
import { logger } from '../logging/logger';
import { OutboxService } from '../outbox/outboxService';
import {
  createOutboxDeliveryQueue,
  createOutboxDeliveryWorker,
  createOutboxWakeCallback,
  getOutboxQueueName
} from '../outbox/outboxDeliveryQueue';
import { createRuntimeTransport } from '../transport/factory';
import { archivedPrivateContactLookup, persistedPrivateChatAliases } from '../transport/privateMessageSafety';
import type { TransportAdapter } from '../transport/transportTypes';
import { AccountSessionBinding } from '../governance/accounts/accountSessionBinding';

import { PluginManager } from '../pluginRuntime/manager/pluginManager';
import { createDurablePluginRemovalCoordinator } from '../pluginRuntime/manager/pluginRemovalState';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from '../pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader } from '../pluginRuntime/manager/pluginRuntimeLoader';
import { migrateOfficialPluginIds } from '../pluginRuntime/manager/officialPluginIdMigration';
import { BUNDLED_PLUGIN_SOURCES } from '../pluginRuntime/registry';
import { PluginActionExecutor } from '../pluginRuntime/runtime/pluginActionExecutor';
import { createPluginCommunityOperations } from '../pluginRuntime/runtime/pluginCommunityOperations';
import { createPluginDatabaseRegistry } from '../pluginRuntime/runtime/pluginDatabase';
import { AssistantPersonalityStore } from '../nlAssistant/personalityStore';
import { PluginEventDispatcher } from '../pluginRuntime/runtime/pluginEventDispatcher';
import { PluginServiceRegistry } from '../pluginRuntime/runtime/pluginServiceRegistry';
import {
  PluginRuntimeActivationSession,
  createPluginRuntimeActivationRequester
} from '../pluginRuntime/runtime/pluginRuntimeActivationSession';
import { reconcilePluginOwnedDataAtRuntimeStartup } from '../pluginRuntime/runtime/pluginOwnedDataStartupReconciler';
import { RuntimeIngressDrain } from '../pluginRuntime/runtime/runtimeIngressDrain';
import { standaloneWorkerPluginConsumerKey } from '../pluginRuntime/runtime/pluginRuntimeRevisionService';
import { createRedisPluginEphemeralStoreFactory } from '../pluginRuntime/runtime/pluginEphemeralStore';
import { LocalPluginMediaStore } from '../pluginRuntime/runtime/pluginMediaStore';
import { withPromotionPolicy } from '../pluginRuntime/runtime/promotionPolicy';
import { PluginScopeResolver } from '../pluginRuntime/runtime/pluginScopeResolver';
import { FlowEngine } from '../../adminBot/flows/flowEngine';
import { NativeWorkflowActions } from '../workflows/nativeActions';
import { scopedFlowEngine } from '../../adminBot/flows/pluginFlowOwner';
import { commandConversationTransport } from '../../adminBot/router/commandConversationTransport';
import { GroupManager } from '../governance/groups/groupManager';
import { ContactCacheService } from '../governance/authz/contactCache';
import { PolicyEngine } from '../governance/authz/policyEngine';
import { IdentityAddressService } from '../identity/identityAddressService';
import { createBotJobWorker } from './botJobProcessor';
import { launchDurableJobs, shutdownDurableJobs } from './durableQueue';
import { pluginDurable, pluginRunQueueName, registerPluginDurableFunctions, startPluginRuns, prunePluginRuns } from './pluginRuns';
import { createJobQueue, createAssistantContinuationQueue, enqueuePluginJob } from './queue';
import { recoverStartupJobs } from './startupRecovery';
import { scheduleContactRefresh } from './contactRefresh';
import { PrismaAuditLogger } from '../audit/auditLog';
import { prisma } from '../db/prisma';
import { exitAfterDisconnect } from '../db/exitAfterDisconnect';
import { takeOverStopSignals } from '../../runtime/accountRuntime/stopSignals';
import { operatorBotsOf } from '../governance/operatorBots';
import { bindMessageSlotDelivery } from '../delivery/deliverMessageSlot';
import { MessageAttachmentStore } from '../delivery/messageAttachmentStore';
import { I18nService } from '../i18n';
import { assertContainerRuntime } from '../runtime/containerRuntime';
import { ChatArchiveService, createChatArchiveTransport, LocalChatArchiveMediaStore } from '../chatArchive';
import { archiveSendQuoteResolver } from '../chatArchive/archiveSendQuote';
import { PrismaPluginDataStore } from '../pluginRuntime/manager/pluginDataStore';
import type { PluginServiceRegistrationContext } from '../pluginRuntime/types';

let startupPluginRuntimeActivation: PluginRuntimeActivationSession | undefined;

async function main(): Promise<void> {
  assertContainerRuntime('Standalone worker', 'docker compose --profile worker up worker');
  const config = await loadConfigWithDbOverrides();
  await ensureRuntimeBinding(prisma, config.RUNTIME_BINDING_ID, config.WHATSAPP_SESSION_ID, config.WHATSAPP_ACCOUNT_ID);
  const runtimeConfig = new RuntimeConfigService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const identityAddresses = new IdentityAddressService(prisma, 'whatsmeow', logger);
  const accessRestrictions = new AccessRestrictionService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const chatEvents = createRedisChatEventPublisher(config.REDIS_URL, config.RUNTIME_BINDING_ID);
  const chatArchive = new ChatArchiveService(prisma, config.WHATSAPP_ACCOUNT_ID, {
    mediaStore: new LocalChatArchiveMediaStore(config.MEDIA_STORAGE_DIR),
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    identityAddresses,
    lineage: () => archiveView(prisma, config.RUNTIME_BINDING_ID)
  });
  const transportAccount = await prisma.whatsAppAccount.findUniqueOrThrow({
    where: { id: config.WHATSAPP_ACCOUNT_ID },
    select: { phoneNumber: true }
  });
  // 12-09: a person's phone number and @lid count as one person for first-contact tracking.
  const privateChatAliases = persistedPrivateChatAliases(identityAddresses);
  // Set once the plugins are loaded (below): whether a loaded plugin declares queue priority (pluginQueuePriority.ts).
  let declaresQueuePriority: ((pluginId: string) => boolean) | undefined;
  const runtimeTransport = workerChannel ? workerTransport(workerChannel) : createRuntimeTransport(config, {
    restrictionDb: prisma,
    expectedAccountPhoneNumber: transportAccount.phoneNumber ?? undefined,
    identityAddresses,
    groupControlPolicy: () => runtimeConfig.cachedGroupControlGovernorPolicy(),
    privateMessagePolicy: () => runtimeConfig.cachedPrivateMessageSafetyPolicy(),
    // Declared by the loaded plugin and granted on this account; until the plugins are loaded, nobody has it.
    pluginQueuePriority: async (pluginId) => Boolean(declaresQueuePriority?.(pluginId)) && runtimeConfig.pluginHasQueuePriorityGrant(pluginId),
    isKnownPrivateContact: archivedPrivateContactLookup(prisma, config.RUNTIME_BINDING_ID, privateChatAliases),
    resolveSendQuote: archiveSendQuoteResolver(prisma, config.RUNTIME_BINDING_ID),
    privateChatAliases
  });
  identityAddresses.bindSource(runtimeTransport);
  if (!workerChannel && process.env.PLUGIN_RUNTIME_WORKERS === '1') {
    return supervise({ entry: __filename, config, db: prisma, transport: runtimeTransport,
      activate: priority => { declaresQueuePriority = id => priority.has(id); } });
  }
  // Classified command conversations announce a private handoff before any private send.
  const transport: TransportAdapter = withPromotionPolicy(() => deliveryEvents, commandConversationTransport(bindMessageSlotDelivery(createChatArchiveTransport(
    runtimeTransport,
    {
      archive: chatArchive, chatEvents,
    }
  ), {
    db: prisma,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
  })));

  const i18n = new I18nService({ db: prisma, whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    profileForUnit: runtimeProfileForUnit(prisma, config.RUNTIME_BINDING_ID),
    onPackEnabled: () => scheduleLanguageRevisions(prisma, config.WHATSAPP_ACCOUNT_ID, queue) });
  const accountSession = new AccountSessionBinding(
    config,
    prisma,
    new PrismaAuditLogger(prisma),
    identityAddresses
  );
  if (!stagingWorker) await migrateOfficialPluginIds(prisma, {
    pluginDatabaseDir: config.PLUGIN_DATABASE_DIR,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
  });
  if (!stagingWorker) await i18n.refreshSourceBackedLanguagePacks({ allAccounts: true });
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

  const pluginRuntime = await new PluginRuntimeLoader({
    failOnLoadError: stagingWorker,
    db: prisma,
    bundledPlugins: BUNDLED_PLUGIN_SOURCES,
    policy: pluginLoadPolicyFromConfig(config)
  }).loadPlugins();

  for (const plugin of pluginRuntime.plugins) {
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), plugin.manifest.messageNamespace, plugin.manifest.defaultMessages);
  }
  await i18n.reloadInstalledLanguagePacks();
  await i18n.initializeMessageCatalogs(pluginRuntime.plugins.map(plugin => plugin.manifest));
  // Bot Profiles v2: the crew's folder for crew-shared plugin data (undefined until the crew's data moved there).
  const crewDataHome = await crewPluginDataHome(prisma, { runtimeBindingId: config.RUNTIME_BINDING_ID, pluginDatabaseDir: config.PLUGIN_DATABASE_DIR });
  const pluginManager = new PluginManager(
    prisma,
    pluginRuntime.plugins.map((plugin) => plugin.manifest),
    new PrismaAuditLogger(prisma),
    {
      ...pluginManagerOptionsFromConfig(config),
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      runtimePluginSources: pluginRuntime.pluginRecords,
      crewDataHome,
      runSourceBackedDataMigrations: true,
      coordinatePluginRemoval: createDurablePluginRemovalCoordinator(prisma),
      requestRuntimeActivation: createPluginRuntimeActivationRequester({ db: prisma })
    }
  );
  declaresQueuePriority = (pluginId) => Boolean(pluginManager.getManifest(pluginId)?.queuePriority);
  if (!stagingWorker) await pluginManager.prepareSourceBackedDatabases();
  // Plugins name a unit (community or group); settings belong to the Bot Profile this bot uses there.
  const scopeSettings = new PluginUnitSettings(new UnitResolver(prisma, config.RUNTIME_BINDING_ID), pluginManager);
  const pluginPolicy = new PolicyEngine(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, {
    plugins: pluginRuntime.plugins,
    enabledConfig: async (pluginId, unitId, groupWid) => {
      const profile = await scopeSettings.profileFor(unitId, groupWid);
      if (!profile || !await pluginManager.isEnabled(pluginId, profile)) return null;
      return pluginManager.resolveConfig(pluginId, profile);
    },
    databases: plugin => databaseRegistryFor(plugin)
  });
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
  // 12-09: a deferred plugin action replays only while no later action changed the same thing (actionIntents.ts).
  const actionIntents = createRedisActionIntents(config.REDIS_URL);
  if (!stagingWorker) await scheduleLanguageRevisions(prisma, config.WHATSAPP_ACCOUNT_ID, queue);
  const assistantContinuationQueue = createAssistantContinuationQueue(config);
  const outboxQueue = createOutboxDeliveryQueue(config);
  await launchDurableJobs({
    executorId: `wabp:${config.RUNTIME_BINDING_ID}`,
    queues: [...queue.queueNames, assistantContinuationQueue.name, outboxQueue.name, pluginRunQueueName(config.RUNTIME_BINDING_ID)]
  });
  await startPluginRuns(config.RUNTIME_BINDING_ID);
  const outbox = new OutboxService(
    prisma,
    new PrismaAuditLogger(prisma),
    config.RUNTIME_BINDING_ID,
    {
      wake: createOutboxWakeCallback(outboxQueue),
      allowPluginDelivery: async (guard, recipient) => {
        if (!await scopeSettings.isEnabled(guard.pluginId, guard.unitId)) return false;
        const result = await pluginServiceRegistry.forPlugin(guard.pluginId).call<{ allowed: boolean }>({
          serviceId: guard.pluginId + '.delivery.v1', method: 'allowDelivery', unitId: guard.unitId,
          input: { ...guard.input, recipient }
        });
        return result.allowed === true;
      }
    }
  );
  const flowEngine = new FlowEngine(
    transport,
    prisma,
    undefined,
    queue,
    config.RUNTIME_BINDING_ID,
    undefined,
    async ({ session }) => i18n.translatorForIdentity(session.identityId, session.unitId),
    identityAddresses
  );
  flowEngine.useNativeControlPolicy(() => runtimeConfig.cachedNativeControlPolicy());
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
    chatArchive,
    translatorForIdentity: (identityId, unitId) => i18n.translatorForIdentity(identityId, unitId)
  });
  const pluginEphemeralStores = createRedisPluginEphemeralStoreFactory(config.REDIS_URL);
  const pluginDatabaseRegistries = new Set<ReturnType<typeof createPluginDatabaseRegistry>>();
  const databaseRegistryFor = (plugin: (typeof pluginRuntime.plugins)[number]) => {
    if ((plugin.manifest.databases ?? []).length === 0) {
      return undefined;
    }
    // Crew-shared plugins keep their databases in the crew's folder once the crew's data moved there.
    const account = { rootDir: config.PLUGIN_DATABASE_DIR, owner: config.WHATSAPP_ACCOUNT_ID };
    const create = (home: typeof account) => createPluginDatabaseRegistry({
        rootDir: home.rootDir,
        whatsAppAccountId: home.owner,
        pluginId: plugin.manifest.pluginId,
        declarations: plugin.manifest.databases ?? [],
        logger
      });
    const registry = plugin.crewSharedData && crewDataHome ? scopedRegistry(crewDataHome, account, create) : create(account);
    pluginDatabaseRegistries.add(registry);
    return registry;
  };
  const pluginServiceRegistry = new PluginServiceRegistry({
    pluginManager: scopeSettings,
    identityAddresses,
    audit: new PrismaAuditLogger(prisma),
    logger,
    explainPermission: explainPluginPermission
  });
  flowEngine.flowMediaStores = pluginMediaStore;
  flowEngine.configureWorkflowActions({
    native: new NativeWorkflowActions({ db: prisma, transport, identities: identityAddresses,
      translatorFor: (actor, scope) => i18n.translatorForIdentity(actor, scope),
      configFor: async (id, scope) => (await scopeSettings.resolveConfig(id, scope)).config }),
    manifests: () => pluginRuntime.plugins.map((plugin) => plugin.manifest),
    enabled: (pluginId, unitId) => scopeSettings.isEnabled(pluginId, unitId),
    services: pluginServiceRegistry,
    authorize: workflowAuthorizer({ explainPermission: explainPluginPermission, capabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid) })
  });
  flowEngine.assistantContinuationQueue = assistantContinuationQueue;
  const pluginScopeResolver = new PluginScopeResolver(
    prisma,
    config.WHATSAPP_ACCOUNT_ID,
    config.RUNTIME_BINDING_ID
  );
  const freshScopeMembers = createFreshScopeMembershipReader({
    groups: unitId => pluginScopeResolver.resolveGroupsForEffectiveScope(unitId),
    snapshot: async groupWid => {
      if (!transport.getGroupParticipantSnapshot) throw new Error('Authoritative WhatsApp membership is unavailable');
      return transport.getGroupParticipantSnapshot(groupWid, { requiredProviderId: 'whatsmeow', signal: AbortSignal.timeout(20_000) });
    },
    identity: wid => identityAddresses.resolveStableIdentity(wid),
    onGroupAbsent: groupWid => groupManager.markLeftFromAuthoritativeAbsence(groupWid).then(() => undefined),
    onGroupUnreadable: groupWid => logger.warn({ groupWid }, 'Scope membership left out a group the bot is not a member of'),
  });
  const chatArchiveAccess = new ChatArchiveAccessService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, undefined,
    hostChatReadConfinements(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID),
    archiveMemberReader(prisma, config.RUNTIME_BINDING_ID, pluginRuntime.plugins.map(plugin => plugin.manifest),
      (id, unit) => scopeSettings.isEnabled(id, unit),
      (id, serviceId, unitId, groups) => pluginServiceRegistry.forPlugin(id).call<{chatIds: string[]}>({
        serviceId, unitId, method: 'readableGroups', input: { groups }
      })));
  // 12-14: plugins' durable functions (pluginRuns.ts) come with the host's polls into every plugin context.
  const hostPollsFor = (plugin: (typeof pluginRuntime.plugins)[number]) => ({
    durable: pluginDurable(plugin.manifest.pluginId, config.RUNTIME_BINDING_ID), ...hostPollCapabilitiesFor(plugin)
  });
  const hostPollCapabilitiesFor = (plugin: (typeof pluginRuntime.plugins)[number]) => createHostPollCapabilities({
    pluginId: plugin.manifest.pluginId, manifest: plugin.manifest,
    platform: { transport }, audit: new PrismaAuditLogger(prisma),
    logger: logger.child({ pluginId: plugin.manifest.pluginId }),
    ephemeralStore: pluginEphemeralStores.create(plugin.manifest.pluginId),
    enabledFor: (unitId) => scopeSettings.isEnabled(plugin.manifest.pluginId, unitId),
    coveredGroupsForUnit: (unitId) => pluginScopeResolver.resolveGroupsForEffectiveScope(unitId),
    resolveStableIdentityById: (identityId) => identityAddresses.resolveStableIdentityById(identityId),
    resolveIdentityAddress: (wid) => identityAddresses.resolveStableIdentity(wid),
    getCurrentBotWid: () => transport.getCurrentBotWid(),
    getGroupParticipants: (groupWid) => transport.getGroupParticipants(groupWid)
  });
  const pluginServiceRegistrationContextFor = (plugin: (typeof pluginRuntime.plugins)[number]): PluginServiceRegistrationContext => {
    const pluginId = plugin.manifest.pluginId;
    const databases = databaseRegistryFor(plugin);
    const context: PluginServiceRegistrationContext = {
      pluginId,
      manifest: plugin.manifest,
      config: pluginDeploymentConfig(config, pluginId, plugin.manifest),
      flowEngine: scopedFlowEngine(flowEngine, pluginId),
      logger: logger.child({ pluginId }),
      audit: new PrismaAuditLogger(prisma),
      dataStore: new PrismaPluginDataStore(pluginId, prisma, {
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
      }),
      ephemeralStore: pluginEphemeralStores.create(pluginId),
      mediaStore: pluginMediaStore.forPlugin(pluginId),
      ...(databases ? { databases } : {}),
      services: pluginServiceRegistry.forPlugin(pluginId),
      memberUnitFor: unitId => pluginScopeResolver.memberUnitFor(unitId, id => scopeSettings.isEnabled(pluginId, id)),
      currentMemberIdentityIdsForUnit: freshScopeMembers,
      accessRestrictionsForUnit: pluginAccessRestrictionsReader({ pluginId, restrictions: accessRestrictions, enabledFor: unitId => scopeSettings.isEnabled(pluginId, unitId) }),
      privateTextReceipt: pluginTextReceipt(prisma, config.RUNTIME_BINDING_ID, pluginId),
      identityAccess: new AccountPluginIdentityAccess(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, pluginId, config.TOPOMARE_OIDC_ISSUER),
      queue,
      enqueuePluginJob: (input) => enqueuePluginJob(queue, { ...input, pluginId }),
      i18n,
      clockFor: (unitId, context) => scopeSettings.clockFor(unitId, context),
      configFor: async (unitId: string, actorIdentityId?: string | undefined) =>
        (await scopeSettings.resolveConfig(pluginId, unitId, actorIdentityId)).config,
      enabledFor: (unitId: string) => scopeSettings.isEnabled(pluginId, unitId),
      setConfig: async (unitId: string, patch: Record<string, unknown>) => {
        await scopeSettings.setConfig(pluginId, unitId, patch);
      },
      catalog: {
        listManifests: () => pluginRuntime.plugins.map((candidate) => candidate.manifest),
        enabledFor: (candidatePluginId: string, unitId: string) => scopeSettings.isEnabled(candidatePluginId, unitId),
        configFor: async (candidatePluginId: string, unitId: string, actorIdentityId?: string | undefined) =>
          (await scopeSettings.resolveConfig(candidatePluginId, unitId, actorIdentityId)).config
      },
      botCapabilitiesFor: (groupWid: string) => transport.getGroupCapabilities(groupWid),
      getGroupParticipants: (groupWid: string) => transport.getGroupParticipants(groupWid),
      getUserProfileNames: (wids: string[]) => transport.getUserProfileNames(wids),
      isKnownContact: (wid: string) => transport.isKnownContact(wid),
      getCurrentBotWid: async () => transport.getCurrentBotWid().catch(() => undefined),
      getOperatorBots: () => operatorBotsOf(prisma, identityAddresses, config.RUNTIME_BINDING_ID),
      resolveIdentityAddress: (wid: string) => identityAddresses.resolveStableIdentity(wid),
      resolveIdentityReference: (reference: string) => identityAddresses.resolveStableIdentityReference(reference),
      resolveStableIdentityById: (identityId: string) => identityAddresses.resolveStableIdentityById(identityId),
      pollVoteReadbackFor: (pollWaMsgId, options) => transport.getPollVotes(pollWaMsgId, options),
      communityGroupWidForUnit: pluginCommunityOperations.communityGroupWidForUnit,
      communityAnnouncementGroupWidForUnit: pluginCommunityOperations.communityAnnouncementGroupWidForUnit,
      communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
      isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
      coveredGroupsForUnit: (unitId) => pluginScopeResolver.resolveGroupsForEffectiveScope(unitId),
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
        workflowTransport: createPluginWorkflowTransport(transport, groupManager),
        communityOperations: pluginCommunityOperations
      }
    };
    return { ...context, ...hostPollsFor(plugin) };
  };
  for (const plugin of pluginRuntime.plugins) {
    const durableFunctions = plugin.registerDurable?.(pluginServiceRegistrationContextFor(plugin));
    if (durableFunctions) registerPluginDurableFunctions(plugin.manifest.pluginId, durableFunctions);
    pluginServiceRegistry.register(plugin, plugin.registerServices?.(pluginServiceRegistrationContextFor(plugin)));
  }
  let verifiedBotIdentityId: string | undefined;
  const assistantPersonality = new AssistantPersonalityStore(prisma, pluginEphemeralStores.create('official.nl-assistant'),
    config.RUNTIME_BINDING_ID, config.WHATSAPP_ACCOUNT_ID, () => verifiedBotIdentityId);
  let deliveryEvents: PluginEventDispatcher | undefined;
  const queuedArchive = new ChatArchiveExportService(chatArchive, chatArchiveAccess);
  const admissionAuthority = new OperationalAssignments(prisma, config.RUNTIME_BINDING_ID, undefined, scope => crewDataHome?.resolve(scope)?.admissionReceipt);
  const pluginEvents = new PluginEventDispatcher({
    admissionAuthority,
    exportChatArchiveSet: async input => queuedArchive.exportChatSet(input),
    privateDeliveryStatusFor: pluginId => createPrivateDeliveryStatus({ db: prisma, runtimeBindingId: config.RUNTIME_BINDING_ID,
      sharedBindingIds: pluginRuntime.plugins.find(p => p.manifest.pluginId === pluginId)?.crewSharedData ? scope => crewDataHome?.resolve(scope)?.bindingIds : undefined,
      pluginId, enabledFor: unitId => scopeSettings.isEnabled(pluginId, unitId) }),
    scopeSettings,
    assistantPersonality,
    messageAttachmentStore: new MessageAttachmentStore(prisma, config.WHATSAPP_ACCOUNT_ID),
    currentMemberIdentityIdsForUnit: freshScopeMembers,
    privateTextReceipt: pluginId => pluginTextReceipt(prisma, config.RUNTIME_BINDING_ID, pluginId),
    hostPollsFor,
    accessRestrictions,
    identityAccessFactory: (pluginId) => new AccountPluginIdentityAccess(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, pluginId, config.TOPOMARE_OIDC_ISSUER),
    plugins: pluginRuntime.plugins,
    config: { ...config, WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED: false },
    pluginManager,
    actionExecutor: new PluginActionExecutor({
      canApprove: (unitId, chatId) => admissionAuthority.canApprove(unitId, chatId),
      coversGroup: (unitId, groupId, groupWid) => pluginScopeResolver.coversGroup(unitId, groupId, groupWid),
      authorizeArrivalArchive: authorizeArrivalArchive({ plugins: pluginManager,
        covers: async (unitId, chatId) => (await pluginScopeResolver.resolveGroupScopes(chatId)).some(scope => scope.unitId === unitId),
        identityId: async wid => (await identityAddresses.resolveStableIdentity(wid)).identityId,
        memberScope: unitId => pluginScopeResolver.memberUnitFor(unitId, id => scopeSettings.isEnabled(historyCourierId(pluginRuntime.plugins.map((plugin) => plugin.manifest)) ?? '', id)),
        canRead: async (wid, chatId) => chatArchiveAccess.canReadChat(wid, chatId),
        planner: deliveryPlanner(() => deliveryEvents) }),
      transport,
      queue,
      actionIntents: { store: actionIntents, accountId: config.WHATSAPP_ACCOUNT_ID },
      audit: new PrismaAuditLogger(prisma),
      knownGroupSettings: knownGroupSettingsStore(prisma, config.RUNTIME_BINDING_ID),
      accessRestrictions,
      outbox,
      groups: groupManager,
      identityAddresses
    }),
    scopeResolver: pluginScopeResolver,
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
    getGroupMembershipRequests: (groupWid) => {
      if (!transport.getGroupMembershipRequests) {
        throw new Error('Join requests are unavailable.');
      }
      return transport.getGroupMembershipRequests(groupWid);
    },
    getUserProfileNames: (wids) => transport.getUserProfileNames(wids),
    getAuthoritativeGroupParticipantSnapshot: (groupWid) => {
      if (!transport.getGroupParticipantSnapshot) {
        throw new Error('Authoritative whatsmeow group participant snapshots are unavailable.');
      }
      return transport.getGroupParticipantSnapshot(groupWid, { requiredProviderId: 'whatsmeow' });
    },
    getCurrentBotWid: async () => transport.getCurrentBotWid().catch(() => undefined),
    getOperatorBots: () => operatorBotsOf(prisma, identityAddresses, config.RUNTIME_BINDING_ID),
    isKnownContact: (wid) => transport.isKnownContact(wid),
    sendText: (chatId, text, options) => transport.sendText(chatId, text, options),
    deleteMessage: (messageId) => transport.deleteMessage(messageId),
    setGroupSubject: (chatId, subject) => groupManager.setGroupSubject(chatId, subject, transport),
    resolveIdentityAddress: (wid) => identityAddresses.resolveStableIdentity(wid),
    resolveStableIdentityById: (identityId) => identityAddresses.resolveStableIdentityById(identityId),
    pollVoteReadbackFor: (pollWaMsgId, options) => transport.getPollVotes(pollWaMsgId, options),
    releasePollSendReceipt: (chatId, idempotencyKey, historyHoldOwner) => {
      if (!transport.releasePollSendReceipt) {
        throw new Error('Authoritative whatsmeow poll history release is unavailable.');
      }
      return transport.releasePollSendReceipt(chatId, idempotencyKey, historyHoldOwner, {
        requiredProviderId: 'whatsmeow'
      });
    },
    communityGroupWidForUnit: pluginCommunityOperations.communityGroupWidForUnit,
    communityAnnouncementGroupWidForUnit: pluginCommunityOperations.communityAnnouncementGroupWidForUnit,
    resolveCommunitySuggestionTarget:
      pluginCommunityOperations.resolveCommunitySuggestionTarget,
    listCommunityGroupSuggestions: (communityJid, joinedSubgroupHintJid) =>
      transport.listCommunityGroupSuggestions(communityJid, joinedSubgroupHintJid),
    rejectCommunityGroupSuggestion: (suggestion, joinedSubgroupHintJid) =>
      transport.rejectCommunityGroupSuggestion(suggestion, joinedSubgroupHintJid),
    communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
    isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
    createGroup: pluginCommunityOperations.createGroup,
    registerManagedGroup: pluginCommunityOperations.registerManagedGroup,
    detachManagedGroup: pluginCommunityOperations.detachManagedGroup,
    removeParticipant: pluginCommunityOperations.removeParticipant,
    leaveGroup: pluginCommunityOperations.leaveGroup,
    dismantleManagedGroup: pluginCommunityOperations.dismantleManagedGroup,
    explainPermission: explainPluginPermission
  });
  deliveryEvents = pluginEvents;
  const handleTransportReady = async (botWid: string): Promise<void> => {
    flowEngine.markTransportReady();
    await accountSession.handleBotReady(botWid);
    await pluginManager.syncDefinitions();
    await scheduleContactRefresh(queue);
  };
  const inboundIngress = new RuntimeIngressDrain(false);
  await transport.start(inboundIngress.wrap({ onReady: handleTransportReady }));
  const refuseUnverifiedRuntime = async (message: string): Promise<never> => {
    await activePluginRuntime.markDraining();
    await inboundIngress.beginDrain();
    await transport.stop();
    await activePluginRuntime.markStopped();
    throw new Error(message);
  };
  const botWid = await transport.getCurrentBotWid().catch(() => undefined);
  if (!botWid) {
    return refuseUnverifiedRuntime(
      'Standalone worker cannot reconcile plugin-owned data before WhatsApp account identity is ready.'
    );
  }
  const configuredAccount = await prisma.whatsAppAccount.findUnique({
    where: { id: config.WHATSAPP_ACCOUNT_ID },
    select: {
      id: true,
      identityId: true,
      wid: true,
      phoneNumber: true,
      displayName: true
    }
  });
  if (!configuredAccount) {
    return refuseUnverifiedRuntime(
      `Standalone worker WhatsApp account ${config.WHATSAPP_ACCOUNT_ID} is unavailable.`
    );
  }
  const accountMatch = await identityAddresses.matchConfiguredAccount(configuredAccount, botWid);
  if (!accountMatch.ok) {
    return refuseUnverifiedRuntime(
      `Standalone worker linked as ${accountMatch.actual}, but configured account ${configuredAccount.id} expects ${accountMatch.expected}; plugin-owned data reconciliation was refused.`
    );
  }
  verifiedBotIdentityId = accountMatch.identityId;
  if (stagingWorker) await pluginManager.prepareSourceBackedDatabases();
  const ownedDataReconciliation = await reconcilePluginOwnedDataAtRuntimeStartup({
    db: prisma,
    transport,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    consumerKey: activePluginRuntime.snapshot().consumerKey,
    processInstanceId: activePluginRuntime.snapshot().processInstanceId
  });
  logger.info(ownedDataReconciliation, 'Plugin-owned data startup reconciliation completed');
  await pluginEvents.initialize();
  if (!stagingWorker) {
    const recoveredInteractiveBurst = await outbox.recoverDeliveryFairness();
    const startupRecovery = await recoverStartupJobs(
      queue,
      outboxQueue,
      outbox,
      prisma,
      config.RUNTIME_BINDING_ID,
      assistantContinuationQueue
    );
    logger.info({ recoveredInteractiveBurst }, 'Outbox delivery fairness state recovered');
    logger.info(startupRecovery, 'Startup job recovery completed');
  }
  if (stagingWorker) {
    flowEngine.markTransportReady();
    await pluginManager.syncDefinitions();
  } else await handleTransportReady(accountMatch.accountWid);

  const outboxWorker = await createOutboxDeliveryWorker(config, {
    transport,
    outbox,
    queue: outboxQueue,
    logger
  });
  let worker: Awaited<ReturnType<typeof createBotJobWorker>>;
  try {
    worker = await createBotJobWorker(config, {
      transport,
      outboxQueue,
      flowEngine,
      groups: groupManager,
      contacts: new ContactCacheService(),
      recoverHistory: job => recoverHistory({ db: prisma, queue, transport, archive: chatArchive,
        session: config.WHATSAPP_SESSION_ID, binding: config.RUNTIME_BINDING_ID }, job),
      prepareLanguageRevision: async revisionId => {
        await prepareLanguageRevision(prisma, config, revisionId);
        await i18n.reloadInstalledLanguagePacks();
        await i18n.initializeMessageCatalogs(pluginRuntime.plugins.map(plugin => plugin.manifest));
      },
      pluginEvents
    });
  } catch (error) {
    await outboxWorker.close().catch(() => undefined);
    throw error;
  }
  const [generalJobCounts, outboxJobCounts] = await Promise.all([
    queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'paused'),
    outboxQueue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'paused')
  ]);
  logger.info({
    generalQueueName: queue.name,
    outboxQueueName: getOutboxQueueName(config),
    generalJobCounts,
    outboxJobCounts,
    generalConcurrency: 1,
    outboxConcurrency: 1
  }, 'Standalone general and outbox workers started');
  await activePluginRuntime.markActive(
    pluginRuntime.plugins.map((plugin) => plugin.manifest),
    pluginRuntime.skipped
  );
  inboundIngress.open();

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void (async () => {
      let drainAcknowledged = false;
      try {
        await activePluginRuntime.markDraining();
        drainAcknowledged = true;
      } catch (error) {
        logger.warn({ error }, 'Failed to mark standalone worker plugin runtime draining');
      }
      try {
        const inboundDrained = inboundIngress.beginDrain();
        await inboundDrained;
        await worker.close();
        await outboxWorker.close();
        await transport.stop();
        await pluginEvents.shutdown();
        await queue.close();
        await assistantContinuationQueue.close();
        await outboxQueue.close();
        await shutdownDurableJobs();
        chatEvents.close();
        await pluginEphemeralStores.close();
        await actionIntents.close?.();
        for (const registry of pluginDatabaseRegistries) {
          registry.closeAll();
        }
        if (drainAcknowledged) {
          await activePluginRuntime.markStopped();
        }
      } catch (error) {
        logger.warn({ error }, 'Standalone worker shutdown did not reach a durable stopped acknowledgement');
      } finally {
        await exitAfterDisconnect(prisma, 0);
      }
    })();
  };

  activePluginRuntime.startMonitor(() => shutdown());

  takeOverStopSignals(shutdown);
}

void main().catch(async (error) => {
  if (startupPluginRuntimeActivation?.snapshot().state === PluginRuntimeActivationState.LOADING) {
    await startupPluginRuntimeActivation.markFailed(error).catch((activationError) => {
      logger.warn({ error: activationError }, 'Failed to record standalone worker plugin activation failure');
    });
  }
  logger.error({ error }, 'Worker failed');
  if (workerChannel) await exitAfterDisconnect(prisma, 1);
  process.exitCode = 1;
});
