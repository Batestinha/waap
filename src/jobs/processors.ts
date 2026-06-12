import { loadConfig } from '../config';
import { logger } from '../logger';
import { OutboxService } from '../outbox/outboxService';
import { MockTransportAdapter, type TransportAdapter } from '../wa/transportTypes';
import { WhatsappWebJsAdapter } from '../wa/whatsappAdapter';
import { OWNER_ONBOARDING_DECISION_PURPOSE, OwnerManager } from '../core/ownerManager/ownerManager';
import { PermissionManager } from '../core/permissionManager/permissionManager';
import { PluginManager } from '../platform/plugins/manager/pluginManager';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from '../platform/plugins/manager/pluginConfig';
import { PluginRuntimeLoader } from '../platform/plugins/manager/pluginRuntimeLoader';
import { BUNDLED_PLUGINS } from '../platform/plugins/registry';
import { PluginActionExecutor } from '../platform/plugins/runtime/pluginActionExecutor';
import { PluginEventDispatcher } from '../platform/plugins/runtime/pluginEventDispatcher';
import { createRedisPluginEphemeralStoreFactory } from '../platform/plugins/runtime/pluginEphemeralStore';
import { PluginScopeResolver } from '../platform/plugins/runtime/pluginScopeResolver';
import { DecisionPollManager } from '../core/decisionPolls/decisionPollManager';
import { DecisionPollLockDispatcher } from '../core/decisionPolls/decisionPollLockDispatcher';
import { GroupManager } from '../core/groupManager/groupManager';
import { ContactCacheService } from '../authz/contactCache';
import { PolicyEngine } from '../authz/policyEngine';
import { createBotJobWorker } from './botJobProcessor';
import { createJobQueue } from './queue';
import { recoverStartupJobs } from './startupRecovery';
import { scheduleContactRefresh } from './contactRefresh';
import { PrismaAuditLogger } from '../audit/auditLog';
import { prisma } from '../db/prisma';
import { I18nService } from '../core/i18n';

async function main(): Promise<void> {
  const config = loadConfig();
  const transport: TransportAdapter = config.ENABLE_WHATSAPP_RUNTIME
    ? new WhatsappWebJsAdapter(config)
    : new MockTransportAdapter('bot@mock');

  const ownerManager = new OwnerManager(config);
  const permissionManager = new PermissionManager();
  const i18n = new I18nService({ db: prisma });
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
  const pluginPolicy = new PolicyEngine(prisma);
  const decisionPollLocks = new DecisionPollLockDispatcher();
  const queue = createJobQueue(config);
  const outbox = new OutboxService();
  const pluginEphemeralStores = createRedisPluginEphemeralStoreFactory(config.REDIS_URL);
  const pluginEvents = new PluginEventDispatcher({
    plugins: pluginRuntime.plugins,
    pluginManager,
    actionExecutor: new PluginActionExecutor({
      transport,
      queue,
      audit: new PrismaAuditLogger(prisma),
      outbox
    }),
    scopeResolver: new PluginScopeResolver(prisma),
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
    groups: new GroupManager(),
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
