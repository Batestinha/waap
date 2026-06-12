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
import { DEFAULT_PLUGINS } from '../platform/plugins/registry';
import { DecisionPollManager } from '../core/decisionPolls/decisionPollManager';
import { DecisionPollLockDispatcher } from '../core/decisionPolls/decisionPollLockDispatcher';
import { GroupManager } from '../core/groupManager/groupManager';
import { ContactCacheService } from '../authz/contactCache';
import { createBotJobWorker } from './botJobProcessor';
import { createJobQueue } from './queue';
import { recoverStartupJobs } from './startupRecovery';
import { scheduleContactRefresh } from './contactRefresh';

async function main(): Promise<void> {
  const config = loadConfig();
  const transport: TransportAdapter = config.ENABLE_WHATSAPP_RUNTIME
    ? new WhatsappWebJsAdapter(config)
    : new MockTransportAdapter('bot@mock');

  const ownerManager = new OwnerManager(config);
  const permissionManager = new PermissionManager();
  const pluginRuntime = await new PluginRuntimeLoader({
    bundledPlugins: DEFAULT_PLUGINS,
    policy: pluginLoadPolicyFromConfig(config)
  }).loadPlugins();
  const pluginManager = new PluginManager(
    undefined,
    pluginRuntime.plugins.map((plugin) => plugin.manifest),
    undefined,
    pluginManagerOptionsFromConfig(config)
  );
  const decisionPollLocks = new DecisionPollLockDispatcher();
  const queue = createJobQueue(config);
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
    outbox: new OutboxService(),
    decisionPolls: new DecisionPollManager(),
    decisionPollLocks,
    groups: new GroupManager(),
    contacts: new ContactCacheService()
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void Promise.all([worker.close(), queue.close(), transport.stop()]).finally(() => {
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
