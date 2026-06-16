import { loadConfigWithDbOverrides } from '../config/configModel';
import { logger } from '../logging/logger';
import { OutboxService } from '../outbox/outboxService';
import { MockTransportAdapter, type TransportAdapter } from '../transport/transportTypes';
import { WhatsappWebJsAdapter } from '../transport/whatsappAdapter';
import { OWNER_ONBOARDING_DECISION_PURPOSE, OwnerManager } from '../governance/owners/ownerManager';
import { PermissionManager } from '../governance/permissions/permissionManager';
import { PluginManager } from '../pluginRuntime/manager/pluginManager';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from '../pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader } from '../pluginRuntime/manager/pluginRuntimeLoader';
import { BUNDLED_PLUGINS } from '../pluginRuntime/registry';
import { PluginActionExecutor } from '../pluginRuntime/runtime/pluginActionExecutor';
import { PluginEventDispatcher } from '../pluginRuntime/runtime/pluginEventDispatcher';
import { createRedisPluginEphemeralStoreFactory } from '../pluginRuntime/runtime/pluginEphemeralStore';
import { PluginScopeResolver } from '../pluginRuntime/runtime/pluginScopeResolver';
import { DecisionPollManager } from '../decisionPolls/decisionPollManager';
import { DecisionPollLockDispatcher } from '../decisionPolls/decisionPollLockDispatcher';
import { GroupManager } from '../governance/groups/groupManager';
import { ContactCacheService } from '../governance/authz/contactCache';
import { PolicyEngine } from '../governance/authz/policyEngine';
import { createBotJobWorker } from './botJobProcessor';
import { createJobQueue } from './queue';
import { recoverStartupJobs } from './startupRecovery';
import { scheduleContactRefresh } from './contactRefresh';
import { PrismaAuditLogger } from '../audit/auditLog';
import { prisma } from '../db/prisma';
import { I18nService } from '../i18n';
import { assertContainerRuntime } from '../runtime/containerRuntime';

async function main(): Promise<void> {
  assertContainerRuntime('Standalone worker', 'docker compose --profile worker up worker');
  const config = await loadConfigWithDbOverrides();
  const transport: TransportAdapter = config.ENABLE_WHATSAPP_RUNTIME
    ? new WhatsappWebJsAdapter(config)
    : new MockTransportAdapter('bot@mock');

  const ownerManager = new OwnerManager(config);
  const permissionManager = new PermissionManager(prisma, new PrismaAuditLogger(prisma), config.BOT_INSTANCE_ID);
  const i18n = new I18nService({ db: prisma, botInstanceId: config.BOT_INSTANCE_ID });
  await i18n.loadInstalledLanguagePacks();
  const pluginRuntime = await new PluginRuntimeLoader({
    db: prisma,
    bundledPlugins: BUNDLED_PLUGINS,
    policy: pluginLoadPolicyFromConfig(config)
  }).loadPlugins();
  for (const plugin of pluginRuntime.plugins) {
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), plugin.manifest.messageNamespace, plugin.manifest.defaultMessages);
  }
  const pluginManager = new PluginManager(
    prisma,
    pluginRuntime.plugins.map((plugin) => plugin.manifest),
    new PrismaAuditLogger(prisma),
    pluginManagerOptionsFromConfig(config)
  );
  const pluginPolicy = new PolicyEngine(prisma, config.BOT_INSTANCE_ID);
  const decisionPollLocks = new DecisionPollLockDispatcher();
  const queue = createJobQueue(config);
  const outbox = new OutboxService();
  const pluginEphemeralStores = createRedisPluginEphemeralStoreFactory(config.REDIS_URL);
  const pluginEvents = new PluginEventDispatcher({
    plugins: pluginRuntime.plugins,
    config,
    pluginManager,
    actionExecutor: new PluginActionExecutor({
      transport,
      queue,
      audit: new PrismaAuditLogger(prisma),
      outbox
    }),
    scopeResolver: new PluginScopeResolver(prisma, config.BOT_INSTANCE_ID),
    logger,
    audit: new PrismaAuditLogger(prisma),
    queue,
    i18n,
    ephemeralStoreFactory: pluginEphemeralStores.create,
    botCapabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid),
    explainPermission: (input) => pluginPolicy.explain(input)
  });
  await pluginEvents.initialize();
  const startupRecovery = await recoverStartupJobs(queue);
  logger.info(startupRecovery, 'Startup job recovery completed');
  decisionPollLocks.register(OWNER_ONBOARDING_DECISION_PURPOSE, (lock, activeTransport) =>
    ownerManager.handleDecisionPollLock(lock, activeTransport)
  );

  await transport.start({
    onReady: async (botWid) => {
      await ownerManager.handleBotReady(botWid);
      await permissionManager.seedDefaults();
      await pluginManager.syncDefinitions();
      await scheduleContactRefresh(queue);
    }
  });

  const worker = createBotJobWorker(config, {
    transport,
    outbox,
    decisionPolls: new DecisionPollManager(),
    decisionPollLocks,
    groups: new GroupManager(prisma, new PrismaAuditLogger(prisma), config.BOT_INSTANCE_ID),
    contacts: new ContactCacheService(),
    pluginEvents
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void Promise.all([worker.close(), queue.close(), pluginEphemeralStores.close(), transport.stop()]).finally(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

void main().catch((error) => {
  logger.error({ error }, 'Worker failed');
  process.exitCode = 1;
});
