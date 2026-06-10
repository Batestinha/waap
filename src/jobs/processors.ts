import { loadConfig } from '../config';
import { logger } from '../logger';
import { OutboxService } from '../outbox/outboxService';
import { MockTransportAdapter, type TransportAdapter } from '../wa/transportTypes';
import { WhatsappWebJsAdapter } from '../wa/whatsappAdapter';
import { OWNER_ONBOARDING_DECISION_PURPOSE, OwnerManager } from '../features/ownerManager/ownerManager';
import { PermissionManager } from '../features/permissionManager/permissionManager';
import { FeatureManager } from '../features/featureManager/featureManager';
import { PollManager } from '../features/polls/pollManager';
import { DecisionPollManager } from '../features/decisionPolls/decisionPollManager';
import { DecisionPollLockDispatcher } from '../features/decisionPolls/decisionPollLockDispatcher';
import { GroupManager } from '../features/groupManager/groupManager';
import { GalleryManager } from '../features/gallery/galleryManager';
import { createBotJobWorker } from './botJobProcessor';

async function main(): Promise<void> {
  const config = loadConfig();
  const transport: TransportAdapter = config.ENABLE_WHATSAPP_RUNTIME
    ? new WhatsappWebJsAdapter(config)
    : new MockTransportAdapter('bot@mock');

  const ownerManager = new OwnerManager(config);
  const permissionManager = new PermissionManager();
  const featureManager = new FeatureManager();
  const decisionPollLocks = new DecisionPollLockDispatcher();
  decisionPollLocks.register(OWNER_ONBOARDING_DECISION_PURPOSE, (lock, activeTransport) =>
    ownerManager.handleDecisionPollLock(lock, activeTransport)
  );

  await transport.start({
    onReady: async (botWid) => {
      await ownerManager.handleBotReady(botWid);
      await permissionManager.seedDefaults();
      await featureManager.syncDefinitions();
    }
  });

  const worker = createBotJobWorker(config, {
    transport,
    outbox: new OutboxService(),
    polls: new PollManager(),
    decisionPolls: new DecisionPollManager(),
    decisionPollLocks,
    groups: new GroupManager(),
    gallery: new GalleryManager(config)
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
