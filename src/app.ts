import { z } from 'zod';
import { loadConfig } from './config';
import { logger } from './logger';
import { createServer, type RuntimeAdminActionRegistry } from './server';
import { OutboxService } from './outbox/outboxService';
import { WhatsappWebJsAdapter } from './wa/whatsappAdapter';
import { MockTransportAdapter, type NormalizedMessage, type TransportAdapter } from './wa/transportTypes';
import { CommandRouter } from './router/commandRouter';
import { routeReplyOrCommand } from './router/replyRouter';
import { createJobQueue, enqueuePluginJob } from './jobs/queue';
import { createBotJobWorker } from './jobs/botJobProcessor';
import { recoverStartupJobs } from './jobs/startupRecovery';
import { registerHelpCommand } from './router/help';
import { assertHelpCoverage } from './router/helpCoverage';
import { OWNER_ONBOARDING_DECISION_PURPOSE, OwnerManager } from './core/ownerManager/ownerManager';
import { registerOwnerCommands, parseBareClaim, routeClaimCompatibility } from './core/ownerManager/commands';
import { SubownerManager } from './core/subownerManager/subownerManager';
import { registerSubownerCommands } from './core/subownerManager/commands';
import { PermissionManager } from './core/permissionManager/permissionManager';
import { registerPermissionCommands } from './core/permissionManager/commands';
import { AccountManager } from './core/accountManager/accountManager';
import { registerAccountCommands } from './core/accountManager/commands';
import { GroupManager } from './core/groupManager/groupManager';
import { registerGroupCommands } from './core/groupManager/commands';
import { ScopeManager } from './core/scopeManager/scopeManager';
import { registerScopeCommands } from './core/scopeManager/commands';
import { AuditService, registerAuditCommands } from './core/audit';
import { OpsService, registerOpsCommands } from './core/ops';
import { PluginManager } from './platform/plugins/manager/pluginManager';
import { registerPluginCommands } from './platform/plugins/manager/commands';
import { BUNDLED_PLUGINS } from './platform/plugins/registry';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from './platform/plugins/manager/pluginConfig';
import { PluginRuntimeLoader } from './platform/plugins/manager/pluginRuntimeLoader';
import { PluginActionExecutor } from './platform/plugins/runtime/pluginActionExecutor';
import { PluginEventDispatcher } from './platform/plugins/runtime/pluginEventDispatcher';
import { PluginScopeResolver } from './platform/plugins/runtime/pluginScopeResolver';
import { createRedisPluginEphemeralStoreFactory } from './platform/plugins/runtime/pluginEphemeralStore';
import { PrismaPluginDataStore } from './platform/plugins/manager/pluginDataStore';
import { FlowEngine } from './flows/flowEngine';
import { DecisionPollManager, type DecisionPollLock } from './core/decisionPolls/decisionPollManager';
import { DecisionPollLockDispatcher } from './core/decisionPolls/decisionPollLockDispatcher';
import { ContactCacheService } from './authz/contactCache';
import { IdentityAccessService } from './authz/accessPlanes';
import { PolicyEngine } from './authz/policyEngine';
import { KnownAccountService, type KnownAccountClassification } from './authz/knownAccounts';
import { actorMatchesWid, messageWithActor, resolveMessageActor } from './identity/messageActor';
import { IdentityResolver } from './identity/identityResolver';
import { MessageLedger } from './wa/messageLedger';
import { ChatArchiveService } from './core/chatArchive';
import { PrismaAuditLogger } from './audit/auditLog';
import { prisma } from './db/prisma';
import { I18nService, registerLanguageCommands } from './core/i18n';
import { scheduleContactRefresh } from './jobs/contactRefresh';

async function main(): Promise<void> {
  const config = loadConfig();
  const transport: TransportAdapter = config.ENABLE_WHATSAPP_RUNTIME
    ? new WhatsappWebJsAdapter(config)
    : new MockTransportAdapter('bot@mock', [{ chatId: 'dev-group@g.us', displayName: 'Dev Group' }]);

  const queue = createJobQueue(config);
  const startupRecovery = await recoverStartupJobs(queue);
  logger.info(startupRecovery, 'Startup job recovery completed');
  const outbox = new OutboxService();
  const i18n = new I18nService({ db: prisma });
  await i18n.loadInstalledLanguagePacks();
  const pluginRuntime = await new PluginRuntimeLoader({
    db: prisma,
    bundledPlugins: BUNDLED_PLUGINS,
    policy: pluginLoadPolicyFromConfig(config)
  }).loadPlugins();
  const loadedPlugins = pluginRuntime.plugins;
  const loadedPluginManifests = loadedPlugins.map((plugin) => plugin.manifest);
  for (const manifest of loadedPluginManifests) {
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), manifest.messageNamespace, manifest.defaultMessages);
  }
  const router = new CommandRouter(undefined, new PrismaAuditLogger(), true, i18n);
  const ownerManager = new OwnerManager(config, prisma, new PrismaAuditLogger(prisma), i18n);
  const subownerManager = new SubownerManager();
  const permissionManager = new PermissionManager();
  const accountManager = new AccountManager();
  const groupManager = new GroupManager();
  const scopeManager = new ScopeManager();
  const auditService = new AuditService();
  const opsService = new OpsService();
  const pluginManager = new PluginManager(
    prisma,
    loadedPluginManifests,
    new PrismaAuditLogger(prisma),
    pluginManagerOptionsFromConfig(config)
  );
  const pluginEphemeralStores = createRedisPluginEphemeralStoreFactory(config.REDIS_URL);
  const pluginActionExecutor = new PluginActionExecutor({
    transport,
    queue,
    audit: new PrismaAuditLogger(prisma),
    outbox
  });
  const pluginEventDispatcher = new PluginEventDispatcher({
    plugins: loadedPlugins,
    pluginManager,
    actionExecutor: pluginActionExecutor,
    scopeResolver: new PluginScopeResolver(prisma),
    logger,
    audit: new PrismaAuditLogger(prisma),
    queue,
    i18n,
    ephemeralStoreFactory: pluginEphemeralStores.create,
    botCapabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid),
    explainPermission: (input) => pluginPolicy.explain(input)
  });
  const flowEngine = new FlowEngine(transport);
  const decisionPollManager = new DecisionPollManager(undefined, undefined, queue);
  const decisionPollLocks = new DecisionPollLockDispatcher();
  const identityAccess = new IdentityAccessService();
  const identityResolver = new IdentityResolver();
  const knownAccounts = new KnownAccountService();
  const messageLedger = new MessageLedger();
  const chatArchive = new ChatArchiveService();
  const pluginPolicy = new PolicyEngine(prisma);
  let currentBotWid: string | undefined;
  let worker: ReturnType<typeof createBotJobWorker> | undefined;
  const server = createServer({
    config,
    runtimeActions: createRuntimeAdminActions({
      groups: groupManager,
      accounts: accountManager,
      owners: ownerManager,
      i18n,
      transport
    })
  });

  const startEmbeddedWorker = (): void => {
    if (worker) {
      return;
    }
    worker = createBotJobWorker(config, {
      transport,
      outbox,
      decisionPolls: decisionPollManager,
      decisionPollLocks,
      groups: groupManager,
      contacts: new ContactCacheService(),
      pluginEvents: pluginEventDispatcher
    });
    logger.info('Embedded job worker started');
  };

  const archiveIncomingMessage = async (message: NormalizedMessage): Promise<void> => {
    if (!config.CHAT_ARCHIVE_ENABLED) {
      return;
    }
    try {
      await chatArchive.archiveMessageIfEligible(message, {
        includePrivateChats: config.CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS,
        includeBotMessages: config.CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES,
        includeCommands: config.CHAT_ARCHIVE_INCLUDE_COMMANDS,
        retentionDays: config.CHAT_ARCHIVE_RETENTION_DAYS
      });
    } catch (error) {
      logger.warn({
        error,
        messageId: message.id,
        chatId: message.chatId
      }, 'Chat archive write failed');
    }
  };

  const dispatchDecisionPollLock = async (
    lock: DecisionPollLock,
    activeTransport: TransportAdapter = transport
  ): Promise<boolean> => {
    const handled = await decisionPollLocks.dispatch(lock, activeTransport);
    if (!handled) {
      logger.warn({
        decisionPollId: lock.decisionPollId,
        purpose: lock.purpose,
        subjectType: lock.subjectType,
        subjectId: lock.subjectId
      }, 'No decision poll lock handler registered');
    }
    return handled;
  };

  const observePrivateDecisionPollReply = async (message: NormalizedMessage): Promise<boolean> => {
    if (message.context !== 'private') {
      return false;
    }
    const decision = message.quotedMsgId
      ? await decisionPollManager.observeQuotedReply({
          quotedMessageId: message.quotedMsgId,
          voterWid: message.senderWid,
          body: message.body,
          fromMe: message.fromMe,
          transport
        })
      : await decisionPollManager.observePlainReply({
          chatId: message.chatId,
          voterWid: message.senderWid,
          body: message.body,
          fromMe: message.fromMe,
          transport
        });
    if (!decision.handled) {
      return false;
    }
    if (decision.locked) {
      await dispatchDecisionPollLock(decision.lock);
    }
    return true;
  };

  decisionPollLocks.register(OWNER_ONBOARDING_DECISION_PURPOSE, (lock, activeTransport) =>
    ownerManager.handleDecisionPollLock(lock, activeTransport)
  );

  registerHelpCommand(router);
  registerOwnerCommands(router, ownerManager, decisionPollManager, dispatchDecisionPollLock);
  registerSubownerCommands(router, subownerManager);
  registerAccountCommands(router, accountManager);
  registerPermissionCommands(router, permissionManager);
  registerGroupCommands(router, groupManager);
  registerScopeCommands(router, scopeManager);
  registerAuditCommands(router, auditService);
  registerOpsCommands(router, opsService, outbox);
  registerPluginCommands(router, pluginManager, permissionManager);
  registerLanguageCommands(router, i18n);
  for (const plugin of loadedPlugins) {
    const pluginId = plugin.manifest.pluginId;
    const dataStore = new PrismaPluginDataStore(pluginId, prisma);
    plugin.registerCommands?.({
      router,
      permissions: permissionManager,
      config,
      flowEngine,
      queue,
      i18n,
      pluginId,
      manifest: plugin.manifest,
      dataStore,
      ephemeralStore: pluginEphemeralStores.create(pluginId),
      configFor: async (scopeId, actorWid) => (await pluginManager.resolveConfig(pluginId, scopeId, actorWid)).config,
      enabledFor: (scopeId) => pluginManager.isEnabled(pluginId, scopeId),
      catalog: {
        listManifests: () => loadedPluginManifests,
        enabledFor: (candidatePluginId, scopeId) => pluginManager.isEnabled(candidatePluginId, scopeId),
        configFor: async (candidatePluginId, scopeId, actorWid) =>
          (await pluginManager.resolveConfig(candidatePluginId, scopeId, actorWid)).config
      },
      botCapabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid),
      explainPermission: (input) => pluginPolicy.explain(input),
      setConfig: async (scopeId, patch) => {
        const current = (await pluginManager.resolveConfig(pluginId, scopeId)).config;
        await pluginManager.configure(pluginId, scopeId, { ...current, ...patch });
      },
      configureIdentity: (scopeId, targetWid, patch, actorWid) =>
        pluginManager.configureIdentity(pluginId, scopeId, targetWid, patch, actorWid),
      unsetIdentityConfig: (scopeId, targetWid, key, actorWid) =>
        pluginManager.unsetIdentityConfig(pluginId, scopeId, targetWid, key, actorWid),
      enqueuePluginJob: (input) => enqueuePluginJob(queue, {
        pluginId,
        ...input
      })
    });
  }
  await pluginEventDispatcher.initialize();
  assertHelpCoverage(router.listCommands(), loadedPluginManifests);

  await server.listen({ host: config.APP_HOST, port: config.APP_PORT });
  logger.info({ url: `${config.APP_BASE_URL}/health` }, 'HTTP server started');

  await transport.start({
    onReady: async (botWid) => {
      currentBotWid = botWid;
      await ownerManager.handleBotReady(botWid);
      await permissionManager.seedDefaults();
      await pluginManager.syncDefinitions();
      await scheduleContactRefresh(queue);
      startEmbeddedWorker();
    },
    onMessage: async (message) => {
      await messageLedger.remember(message);
      await archiveIncomingMessage(message);
      const actor = await resolveMessageActor(message, transport);
      const actorMessage = messageWithActor(message, actor);
      const ownerWid = await ownerManager.getOwnerWid();
      const ownerSelfMessage =
        actorMessage.fromMe &&
        actorMessage.context === 'private' &&
        actorMatchesWid(actor, ownerWid) &&
        (message.chatId === message.senderWid || await identityResolver.matches(message.chatId, ownerWid));
      if (await observePrivateDecisionPollReply(actorMessage)) {
        return;
      }
      if (actorMessage.fromMe && !ownerSelfMessage) {
        return;
      }
      const normalizedBody = actorMessage.body.trim().toLowerCase();
      const claimCode = parseBareClaim(actorMessage);
      if (actorMessage.context === 'private' && !(await anyActorWid(actor.aliases, (wid) => identityAccess.mayReceivePrivateMessage(wid)))) {
        if (await anyActorWid(actor.aliases, (wid) => ownerManager.hasAcceptedNewOwnerSession(wid))) {
          await routeClaimCompatibility({
            message: actorMessage,
            claimInput: claimCode ?? actorMessage.body,
            commandRouter: router,
            transport,
            actor,
            outbox,
            queue
          });
          return;
        }
        const classification = await classifyActorWids(actor.aliases, (wid) => knownAccounts.classify({ wid, transport }));
        if (!classification.known) {
          return;
        }
        const isHelpRequest = normalizedBody === '/help' || normalizedBody.startsWith('/help ');
        const isOwnerOnboardingRequest = normalizedBody === '/om new-owner' || normalizedBody.startsWith('/om new-owner ');
        if (classification.type === 'bot_contact' && !isHelpRequest && !isOwnerOnboardingRequest) {
          return;
        }
      }

      await identityAccess.rememberIdentityAliases({
        wid: actorMessage.senderWid,
        aliases: actor.aliases,
        displayName: actorMessage.senderDisplayName,
        source: actorMessage.fromMe ? 'self_message' : 'message'
      });

      if (actorMessage.context === 'group') {
        await identityAccess.rememberManagedGroupParticipant({
          wid: actorMessage.senderWid,
          aliases: actor.aliases,
          displayName: actorMessage.senderDisplayName,
          chatId: actorMessage.chatId
        });
        await pluginEventDispatcher.dispatchMessage({
          message: actorMessage,
          actorWid: actorMessage.senderWid,
          isCommandLike: actorMessage.body.trim().startsWith('/'),
          ...(currentBotWid ? { botWid: currentBotWid } : {}),
          receivedAt: new Date()
        });
      }

      if (claimCode && await ownerManager.hasAcceptedNewOwnerSession(actorMessage.senderWid)) {
        await routeClaimCompatibility({
          message: actorMessage,
          claimInput: claimCode,
          commandRouter: router,
          transport,
          actor,
          outbox,
          queue
        });
        return;
      }
      await routeReplyOrCommand({
        message: actorMessage,
        commandRouter: router,
        flowLookup: flowEngine,
        decisionPolls: decisionPollManager,
        onDecisionPollLock: dispatchDecisionPollLock,
        transport,
        outbox,
        queue,
        pluginActionExecutor,
        pluginManifests: loadedPluginManifests
      });
    },
    onPollVote: async (vote) => {
      const decision = await decisionPollManager.observeVote(vote, transport);
      if (decision.handled) {
        if (decision.locked) {
          await dispatchDecisionPollLock(decision.lock);
        }
      }
      await pluginEventDispatcher.dispatchPollVote({ vote, receivedAt: new Date() });
    },
    onParticipantChange: async (event) => {
      await pluginEventDispatcher.dispatchParticipantChange({ event, receivedAt: new Date() });
    }
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void Promise.all([
      worker?.close() ?? Promise.resolve(),
      queue.close(),
      pluginEphemeralStores.close(),
      transport.stop(),
      server.close()
    ]).finally(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

void main().catch((error) => {
  logger.error({ error }, 'Application failed');
  process.exitCode = 1;
});

const CONTROL_PANEL_ACTOR_WID = 'control-panel@system';

const runtimeActionSchemas = {
  groupChat: z.object({
    chatId: z.string().trim().regex(/^[^\s@]+@g\.us$/i).transform((value) => value.toLowerCase())
  }),
  groupAdd: z.object({
    chatId: z.string().trim().regex(/^[^\s@]+@g\.us$/i).transform((value) => value.toLowerCase()),
    displayName: z.string().trim().min(1).optional()
  }),
  ownerSession: z.object({
    sessionId: z.string().trim().min(1)
  })
};

function createRuntimeAdminActions(input: {
  groups: GroupManager;
  accounts: AccountManager;
  owners: OwnerManager;
  i18n: I18nService;
  transport: TransportAdapter;
}): RuntimeAdminActionRegistry {
  return {
    async execute(actionId, body) {
      switch (actionId) {
        case 'group.discover':
          return input.groups.discover(input.transport);
        case 'group.addGroup': {
          const parsed = runtimeActionSchemas.groupAdd.parse(body);
          const scopeId = await input.groups.addCurrentGroup(CONTROL_PANEL_ACTOR_WID, parsed.chatId, parsed.displayName);
          const [communityMetadata, participantCount] = await Promise.all([
            input.groups.syncGroupCommunityMetadata(parsed.chatId, input.transport),
            input.groups.syncCurrentGroupMembers(parsed.chatId, input.transport)
          ]);
          return { scopeId, chatId: parsed.chatId, communityMetadata, participantCount };
        }
        case 'group.health':
          return { text: await input.groups.health(runtimeActionSchemas.groupChat.parse(body).chatId, input.transport) };
        case 'account.refreshContacts':
          return { count: await input.accounts.refreshContacts(input.transport) };
        case 'owner.accept': {
          const sessionId = runtimeActionSchemas.ownerSession.parse(body).sessionId;
          const accepted = await input.owners.acceptNewOwnerSession(await boundOwnerWid(input.owners), sessionId);
          if (accepted) {
            const t = await input.i18n.translatorForIdentity(accepted.requesterWid);
            await input.transport.sendText(accepted.requesterWid, t('core.owner.requestApprovedNotification'));
          }
          return { accepted };
        }
        case 'owner.refuse': {
          const sessionId = runtimeActionSchemas.ownerSession.parse(body).sessionId;
          const requesterWid = await input.owners.refuseNewOwnerSession(await boundOwnerWid(input.owners), sessionId);
          if (requesterWid) {
            const t = await input.i18n.translatorForIdentity(requesterWid);
            await input.transport.sendText(requesterWid, t('core.owner.requestRefusedNotification'));
          }
          return { requesterWid };
        }
        case 'owner.block': {
          const sessionId = runtimeActionSchemas.ownerSession.parse(body).sessionId;
          const requesterWid = await input.owners.blockNewOwnerSession(await boundOwnerWid(input.owners), sessionId);
          if (requesterWid) {
            const t = await input.i18n.translatorForIdentity(requesterWid);
            await input.transport.sendText(requesterWid, t('core.owner.requestBlockedNotification'));
          }
          return { requesterWid };
        }
        default:
          throw httpError(404, `Unknown runtime admin action: ${actionId}`);
      }
    }
  };
}

async function boundOwnerWid(owners: OwnerManager): Promise<string> {
  const ownerWid = await owners.getOwnerWid();
  if (!ownerWid) {
    throw httpError(409, 'No bound owner is available for this runtime action.');
  }
  return ownerWid;
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

async function anyActorWid(wids: string[], predicate: (wid: string) => Promise<boolean>): Promise<boolean> {
  for (const wid of wids) {
    if (await predicate(wid)) {
      return true;
    }
  }
  return false;
}

async function classifyActorWids(
  wids: string[],
  classify: (wid: string) => Promise<KnownAccountClassification>
): Promise<KnownAccountClassification> {
  const classifications = await Promise.all(wids.map((wid) => classify(wid)));
  return classifications.sort(compareClassificationStrength)[0] ?? { known: false, accessPlanes: [] };
}

function compareClassificationStrength(left: KnownAccountClassification, right: KnownAccountClassification): number {
  return classificationRank(right) - classificationRank(left);
}

function classificationRank(classification: KnownAccountClassification): number {
  if (classification.type === 'bot_admin') {
    return 3;
  }
  if (classification.type === 'bot_group') {
    return 2;
  }
  if (classification.type === 'bot_contact') {
    return 1;
  }
  return 0;
}
