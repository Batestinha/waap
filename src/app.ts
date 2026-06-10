import { loadConfig } from './config';
import { logger } from './logger';
import { CalendarService } from './calendar/calendarService';
import { createServer } from './server';
import { OutboxService } from './outbox/outboxService';
import { WhatsappWebJsAdapter } from './wa/whatsappAdapter';
import { MockTransportAdapter, type NormalizedMessage, type TransportAdapter } from './wa/transportTypes';
import { CommandRouter } from './router/commandRouter';
import { routeReplyOrCommand } from './router/replyRouter';
import { createBotJobWorker } from './jobs/botJobProcessor';
import { createJobQueue } from './jobs/queue';
import { registerHelpCommand } from './router/help';
import { assertHelpCoverage } from './router/helpCoverage';
import { OWNER_ONBOARDING_DECISION_PURPOSE, OwnerManager } from './features/ownerManager/ownerManager';
import { registerOwnerCommands, parseBareClaim } from './features/ownerManager/commands';
import { SubownerManager } from './features/subownerManager/subownerManager';
import { registerSubownerCommands } from './features/subownerManager/commands';
import { PermissionManager } from './features/permissionManager/permissionManager';
import { registerPermissionCommands } from './features/permissionManager/commands';
import { AccessManager } from './features/accessManager/accessManager';
import { registerAccessCommands } from './features/accessManager/commands';
import { GroupManager } from './features/groupManager/groupManager';
import { registerGroupCommands } from './features/groupManager/commands';
import { FeatureManager } from './features/featureManager/featureManager';
import { registerFeatureCommands } from './features/featureManager/commands';
import { FEATURE_MANIFESTS } from './features/featureRegistry';
import { FlowEngine } from './flows/flowEngine';
import { PollManager } from './features/polls/pollManager';
import { registerPollCommands } from './features/polls/commands';
import { DecisionPollManager, type DecisionPollLock } from './features/decisionPolls/decisionPollManager';
import { DecisionPollLockDispatcher } from './features/decisionPolls/decisionPollLockDispatcher';
import { EventManager } from './features/events/eventManager';
import { registerEventCommands } from './features/events/commands';
import { GalleryManager } from './features/gallery/galleryManager';
import { registerGalleryCommands } from './features/gallery/commands';
import { ModerationManager } from './features/moderation/moderationManager';
import { registerModerationCommands } from './features/moderation/commands';
import { TagManager } from './features/tags/tagManager';
import { registerTagCommands } from './features/tags/commands';
import { IdentityAccessService } from './authz/accessPlanes';
import { KnownAccountService, type KnownAccountClassification } from './authz/knownAccounts';
import { actorMatchesWid, messageWithActor, resolveMessageActor } from './identity/messageActor';
import { IdentityResolver } from './identity/identityResolver';

async function main(): Promise<void> {
  const config = loadConfig();
  const transport: TransportAdapter = config.ENABLE_WHATSAPP_RUNTIME
    ? new WhatsappWebJsAdapter(config)
    : new MockTransportAdapter('bot@mock', [{ chatId: 'dev-group@g.us', displayName: 'Dev Group' }]);

  const calendar = new CalendarService(config);
  const server = createServer({ config, calendar });
  const queue = createJobQueue(config);
  const outbox = new OutboxService();
  const router = new CommandRouter();
  const ownerManager = new OwnerManager(config);
  const subownerManager = new SubownerManager();
  const permissionManager = new PermissionManager();
  const accessManager = new AccessManager();
  const groupManager = new GroupManager();
  const featureManager = new FeatureManager();
  const flowEngine = new FlowEngine(transport);
  const pollManager = new PollManager();
  const decisionPollManager = new DecisionPollManager(undefined, undefined, queue);
  const decisionPollLocks = new DecisionPollLockDispatcher();
  const eventManager = new EventManager();
  const galleryManager = new GalleryManager(config);
  const moderationManager = new ModerationManager();
  const tagManager = new TagManager();
  const identityAccess = new IdentityAccessService();
  const identityResolver = new IdentityResolver();
  const knownAccounts = new KnownAccountService();
  let botJobWorker: ReturnType<typeof createBotJobWorker> | undefined;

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
  registerAccessCommands(router, accessManager);
  registerPermissionCommands(router, permissionManager);
  registerGroupCommands(router, groupManager);
  registerFeatureCommands(router, featureManager, permissionManager);
  registerPollCommands(router, pollManager);
  registerEventCommands({
    router,
    events: eventManager,
    calendar,
    permissions: permissionManager,
    flowEngine
  });
  registerGalleryCommands({
    router,
    gallery: galleryManager,
    permissions: permissionManager,
    config
  });
  registerModerationCommands({
    router,
    moderation: moderationManager,
    permissions: permissionManager
  });
  registerTagCommands({
    router,
    tags: tagManager,
    permissions: permissionManager
  });
  assertHelpCoverage(router.listCommands(), FEATURE_MANIFESTS);

  await server.listen({ host: config.APP_HOST, port: config.APP_PORT });
  logger.info({ url: `${config.APP_BASE_URL}/health` }, 'HTTP server started');

  await transport.start({
    onReady: async (botWid) => {
      await ownerManager.handleBotReady(botWid);
      await permissionManager.seedDefaults();
      await featureManager.syncDefinitions();
      botJobWorker ??= createBotJobWorker(config, {
        transport,
        outbox,
        polls: pollManager,
        decisionPolls: decisionPollManager,
        decisionPollLocks,
        groups: groupManager,
        gallery: galleryManager
      });
    },
    onMessage: async (message) => {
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
          const result = await ownerManager.claimSubowner(claimCode ?? actorMessage.body, actorMessage.senderWid, true);
          await transport.sendText(actorMessage.chatId, result.ok ? 'Subowner claim accepted.' : result.reason ?? 'Claim failed.');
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
      }

      if (claimCode && await ownerManager.hasAcceptedNewOwnerSession(actorMessage.senderWid)) {
        const result = await ownerManager.claimSubowner(claimCode, actorMessage.senderWid, true);
        await transport.sendText(actorMessage.chatId, result.ok ? 'Subowner claim accepted.' : result.reason ?? 'Claim failed.');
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
        queue
      });
    },
    onPollVote: async (vote) => {
      const decision = await decisionPollManager.observeVote(vote, transport);
      if (decision.handled) {
        if (decision.locked) {
          await dispatchDecisionPollLock(decision.lock);
        }
        return;
      }
      await pollManager.recordVote(vote);
    }
  });

  process.once('SIGINT', () => {
    void Promise.all([
      botJobWorker?.close() ?? Promise.resolve(),
      queue.close(),
      transport.stop(),
      server.close()
    ]).finally(() => {
      process.exit(0);
    });
  });
}

void main().catch((error) => {
  logger.error({ error }, 'Application failed');
  process.exitCode = 1;
});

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
