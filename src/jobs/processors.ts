import { loadConfig } from '../config';
import { logger } from '../logger';
import { OutboxService } from '../outbox/outboxService';
import { MockTransportAdapter, type TransportAdapter } from '../wa/transportTypes';
import { WhatsappWebJsAdapter } from '../wa/whatsappAdapter';
import { OWNER_ONBOARDING_DECISION_PURPOSE, OwnerManager } from '../core/ownerManager/ownerManager';
import { PermissionManager } from '../core/permissionManager/permissionManager';
import { PluginManager } from '../core/pluginManager/pluginManager';
import { DecisionPollManager } from '../core/decisionPolls/decisionPollManager';
import { DecisionPollLockDispatcher } from '../core/decisionPolls/decisionPollLockDispatcher';
import { GroupManager } from '../core/groupManager/groupManager';
import { createBotJobWorker } from './botJobProcessor';

async function main(): Promise<void> {
  const config = loadConfig();
  const transport: TransportAdapter = config.ENABLE_WHATSAPP_RUNTIME
    ? new WhatsappWebJsAdapter(config)
    : new MockTransportAdapter('bot@mock');

  const ownerManager = new OwnerManager(config);
  const permissionManager = new PermissionManager();
  const pluginManager = new PluginManager();
  const decisionPollLocks = new DecisionPollLockDispatcher();
  decisionPollLocks.register(OWNER_ONBOARDING_DECISION_PURPOSE, (lock, activeTransport) =>
    ownerManager.handleDecisionPollLock(lock, activeTransport)
  );

  await transport.start({
    onReady: async (botWid) => {
      await ownerManager.handleBotReady(botWid);
      await permissionManager.seedDefaults();
      await pluginManager.syncDefinitions();
    }
  });

  const worker = createBotJobWorker(config, {
    transport,
    outbox: new OutboxService(),
    decisionPolls: new DecisionPollManager(),
    decisionPollLocks,
    groups: new GroupManager()
  });

  process.once('SIGINT', () => {
    void Promise.all([worker.close(), transport.stop()]).finally(() => {
      process.exit(0);
    });
  });
}

void main().catch((error) => {
  logger.error({ error }, 'Worker failed');
  process.exitCode = 1;
});
