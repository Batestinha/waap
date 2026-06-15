#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  EnrollmentStatus,
  KnownAccessSourceKind,
  ManagementMode,
  OutboxStatus,
  PollSelectionRule,
  PrismaClient,
  ScopeKind
} from '@prisma/client';
import { loadRuntimeEnv } from '../src/platform/config/env';
import { loadConfig, resetConfigForTests, type AppConfig } from '../src/platform/config/runtimeConfig';
import type {
  GroupCapabilities,
  GroupParticipant,
  NormalizedMessage,
  NormalizedParticipantChangeEvent,
  PollVoteUpdate
} from '../src/platform/transport/transportTypes';

type JsonRecord = Record<string, unknown>;

interface CommandRecord {
  name: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdoutSnippet: string;
  stderrSnippet: string;
}

interface SoakCounters {
  httpRequests: number;
  httpErrors: number;
  commandsInjected: number;
  commandResponsesSent: number;
  pluginEvents: number;
  participantEvents: number;
  pollVotes: number;
  outboxJobs: number;
  scriptsRun: number;
  unhandledRejections: number;
  uncaughtExceptions: number;
}

interface SoakRuntime {
  config: AppConfig;
  db: PrismaClient;
  transport: any;
  queue: any;
  worker: any;
  outbox: any;
  decisionPollManager: any;
  decisionPollLocks: any;
  pluginManager: any;
  pluginEventDispatcher: any;
  pluginEphemeralStores: any;
  i18n: any;
  scopeId: string;
  groupId: string;
  globalScopeId: string;
  lockEvents: JsonRecord[];
}

const ROOT = process.cwd();
const SOAK_DIR = path.join(ROOT, 'tmp', 'soak');
const LOG_DIR = path.join(SOAK_DIR, 'logs');
const REPORT_PATH = path.join(SOAK_DIR, 'soak-report.md');
const JSON_REPORT_PATH = path.join(SOAK_DIR, 'soak-report.json');

const OWNER_WID = 'soak-owner@c.us';
const ADMIN_WID = 'soak-admin@c.us';
const MEMBER_WID = 'soak-member@c.us';
const CONTACT_WID = 'soak-contact@c.us';
const UNKNOWN_WID = 'soak-unknown@c.us';
const GROUP_WID = 'soak-managed-group@g.us';
const GROUP_NAME = 'Soak Managed Group';
const OUTBOX_DRAIN_TIMEOUT_MS = 90_000;

const counters: SoakCounters = {
  httpRequests: 0,
  httpErrors: 0,
  commandsInjected: 0,
  commandResponsesSent: 0,
  pluginEvents: 0,
  participantEvents: 0,
  pollVotes: 0,
  outboxJobs: 0,
  scriptsRun: 0,
  unhandledRejections: 0,
  uncaughtExceptions: 0
};

const commandRecords: CommandRecord[] = [];
const failures: string[] = [];

process.on('unhandledRejection', (reason) => {
  counters.unhandledRejections += 1;
  failures.push(`Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

process.on('uncaughtException', (error) => {
  counters.uncaughtExceptions += 1;
  failures.push(`Uncaught exception: ${error.message}`);
});

async function main(): Promise<void> {
  const startedAt = new Date();
  await mkdir(LOG_DIR, { recursive: true });
  await mkdir(path.join(SOAK_DIR, 'reports'), { recursive: true });
  await mkdir(path.join(SOAK_DIR, 'registry'), { recursive: true });
  await mkdir(path.join(SOAK_DIR, 'exports'), { recursive: true });

  loadRuntimeEnv();
  await overlaySelectedEnvFile();
  applyEnvironmentOverrides();
  resetConfigForTests();
  const config = loadConfig();
  assertSafeConfig(config);

  const options = soakOptions();
  const eventLoop = monitorEventLoopDelay({ resolution: 20 });
  eventLoop.enable();
  const cpuStart = process.cpuUsage();
  const memorySamples: NodeJS.MemoryUsage[] = [];
  const sampleMemory = () => memorySamples.push(process.memoryUsage());
  sampleMemory();

  const db = new PrismaClient();
  let runtime: SoakRuntime | undefined;
  let panelServer: any | undefined;
  let appLogStream: ReturnType<typeof createWriteStream> | undefined;

  try {
    await db.$queryRaw`SELECT 1`;
    runtime = await createRuntime(config, db);
    await seedSandbox(runtime);

    const startupResults = await runStartupShutdownLoops(config, options.appPort);
    sampleMemory();

    await exerciseOperatorConsole(runtime, options.panelPort);
    sampleMemory();

    await exerciseCommands(runtime, options.durationSeconds, options.concurrency);
    sampleMemory();

    await exerciseOutbox(runtime);
    sampleMemory();

    await exerciseDecisionPolls(runtime);
    sampleMemory();

    await exercisePluginRuntime(runtime);
    sampleMemory();

    await exerciseChatArchive(runtime);
    await exerciseLanguagePacks(runtime);
    await exerciseOperatorScripts(runtime);
    sampleMemory();

    const beforeCleanupQueueCounts = await runtime.queue.getJobCounts(
      'waiting',
      'active',
      'delayed',
      'failed',
      'completed',
      'paused'
    );
    const tableCounts = await collectTableCounts(db);
    await cleanupRuntimeState(runtime);
    const afterCleanupQueueCounts = await runtime.queue.getJobCounts(
      'waiting',
      'active',
      'delayed',
      'failed',
      'completed',
      'paused'
    );

    eventLoop.disable();
    const cpu = process.cpuUsage(cpuStart);
    const finishedAt = new Date();
    const report = {
      result: failures.length === 0 ? 'pass' : 'fail',
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationSeconds: Math.round((finishedAt.getTime() - startedAt.getTime()) / 1000),
      requestedDurationSeconds: options.durationSeconds,
      concurrency: options.concurrency,
      seed: options.seed,
      environment: {
        branch: await git(['branch', '--show-current']),
        commit: await git(['rev-parse', 'HEAD']),
        node: process.version,
        npm: await commandOutput('npm', ['--version']),
        os: await commandOutput('uname', ['-a']),
        envFile: process.env.BOT_ENV_FILE ?? '.env',
        botInstanceId: config.BOT_INSTANCE_ID,
        database: redactUrl(config.DATABASE_URL),
        redis: redactUrl(config.REDIS_URL),
        whatsappRuntime: config.ENABLE_WHATSAPP_RUNTIME ? 'live' : 'mock'
      },
      componentMap: componentMap(),
      startupResults,
      counters,
      commandRecords,
      monitoring: {
        memory: summarizeMemory(memorySamples),
        cpuUserMs: Math.round(cpu.user / 1000),
        cpuSystemMs: Math.round(cpu.system / 1000),
        eventLoopDelayMs: {
          min: nanosToMs(eventLoop.min),
          mean: nanosToMs(eventLoop.mean),
          max: nanosToMs(eventLoop.max),
          p95: nanosToMs(eventLoop.percentile(95))
        },
        queueCountsBeforeCleanup: beforeCleanupQueueCounts,
        queueCountsAfterCleanup: afterCleanupQueueCounts,
        tableCounts
      },
      failures,
      gaps: coverageGaps()
    };
    await writeReports(report);
    if (failures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (panelServer) {
      await panelServer.close().catch(() => undefined);
    }
    if (runtime) {
      await runtime.worker?.close().catch(() => undefined);
      await runtime.queue?.close().catch(() => undefined);
      await runtime.pluginEphemeralStores?.close().catch(() => undefined);
      await runtime.transport?.stop().catch(() => undefined);
    }
    appLogStream?.end();
    await db.$disconnect();
  }
}

function soakOptions() {
  const durationSeconds = parsePositiveInt(process.env.SOAK_DURATION_SECONDS, 600);
  return {
    durationSeconds,
    concurrency: parsePositiveInt(process.env.SOAK_CONCURRENCY, 5),
    appPort: parsePort(process.env.SOAK_APP_PORT ?? process.env.APP_PORT, 3000),
    panelPort: parsePort(process.env.SOAK_OPERATOR_CONSOLE_PORT ?? process.env.OPERATOR_CONSOLE_PORT, 3100),
    seed: process.env.SOAK_SEED || `seed-${Date.now()}`
  };
}

function applyEnvironmentOverrides(): void {
  const overrides: Record<string, string | undefined> = {
    APP_PORT: process.env.SOAK_APP_PORT,
    OPERATOR_CONSOLE_PORT: process.env.SOAK_OPERATOR_CONSOLE_PORT
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value) {
      process.env[key] = value;
    }
  }
}

async function overlaySelectedEnvFile(): Promise<void> {
  const envFile = process.env.BOT_ENV_FILE?.trim();
  if (!envFile) {
    return;
  }
  const envPath = path.resolve(ROOT, envFile);
  const parsed = dotenv.parse(await readFile(envPath));
  for (const [key, value] of Object.entries(parsed)) {
    process.env[key] = value;
  }
}

function assertSafeConfig(config: AppConfig): void {
  if (config.ENABLE_WHATSAPP_RUNTIME || process.env.SOAK_USE_LIVE_WHATSAPP === 'true') {
    throw new Error('Local soak refuses live WhatsApp. Keep ENABLE_WHATSAPP_RUNTIME=false and SOAK_USE_LIVE_WHATSAPP=false.');
  }
  if (config.ALLOW_WA_REBIND_IN_DEV) {
    throw new Error('Local soak refuses ALLOW_WA_REBIND_IN_DEV=true.');
  }
  if (config.PLUGIN_ALLOW_SIDELOAD || config.PLUGIN_ALLOW_LOCAL_DEV || config.PLUGIN_ALLOW_UNVERIFIED_LOAD) {
    throw new Error('Local soak expects plugin sideload/local-dev/unverified loading to be disabled.');
  }
}

async function createRuntime(config: AppConfig, db: PrismaClient): Promise<SoakRuntime> {
  const [
    transportTypes,
    queueModule,
    jobProcessor,
    startupRecovery,
    contactRefresh,
    outboxModule,
    i18nModule,
    pluginLoaderModule,
    pluginRegistryModule,
    pluginConfigModule,
    pluginManagerModule,
    pluginDataStoreModule,
    pluginActionModule,
    pluginDispatcherModule,
    pluginScopeModule,
    pluginStoreModule,
    flowModule,
    decisionPollModule,
    decisionLockModule,
    contactCacheModule,
    accessModule,
    policyModule,
    knownModule,
    actorModule,
    identityModule,
    ledgerModule,
    archiveModule,
    auditLogModule,
    routerModule,
    replyRouterModule,
    helpModule,
    helpCoverageModule,
    ownerModule,
    ownerCommands,
    subownerModule,
    subownerCommands,
    permissionModule,
    permissionCommands,
    accountModule,
    accountCommands,
    groupModule,
    groupCommands,
    scopeModule,
    scopeCommands,
    auditModule,
    opsModule,
    pluginCommands,
    languageCommands,
    loggerModule
  ] = await Promise.all([
    import('../src/platform/transport/transportTypes'),
    import('../src/platform/jobs/queue'),
    import('../src/platform/jobs/botJobProcessor'),
    import('../src/platform/jobs/startupRecovery'),
    import('../src/platform/jobs/contactRefresh'),
    import('../src/platform/outbox/outboxService'),
    import('../src/platform/i18n'),
    import('../src/platform/pluginRuntime/manager/pluginRuntimeLoader'),
    import('../src/platform/pluginRuntime/registry'),
    import('../src/platform/pluginRuntime/manager/pluginConfig'),
    import('../src/platform/pluginRuntime/manager/pluginManager'),
    import('../src/platform/pluginRuntime/manager/pluginDataStore'),
    import('../src/platform/pluginRuntime/runtime/pluginActionExecutor'),
    import('../src/platform/pluginRuntime/runtime/pluginEventDispatcher'),
    import('../src/platform/pluginRuntime/runtime/pluginScopeResolver'),
    import('../src/platform/pluginRuntime/runtime/pluginEphemeralStore'),
    import('../src/adminBot/flows/flowEngine'),
    import('../src/platform/decisionPolls/decisionPollManager'),
    import('../src/platform/decisionPolls/decisionPollLockDispatcher'),
    import('../src/platform/governance/authz/contactCache'),
    import('../src/platform/governance/authz/accessPlanes'),
    import('../src/platform/governance/authz/policyEngine'),
    import('../src/platform/governance/authz/knownAccounts'),
    import('../src/platform/identity/messageActor'),
    import('../src/platform/identity/identityResolver'),
    import('../src/platform/transport/messageLedger'),
    import('../src/platform/chatArchive'),
    import('../src/platform/audit/auditLog'),
    import('../src/adminBot/router/commandRouter'),
    import('../src/adminBot/router/replyRouter'),
    import('../src/adminBot/router/help'),
    import('../src/adminBot/router/helpCoverage'),
    import('../src/platform/governance/owners/ownerManager'),
    import('../src/adminBot/commands/ownerCommands'),
    import('../src/platform/governance/subowners/subownerManager'),
    import('../src/adminBot/commands/subownerCommands'),
    import('../src/platform/governance/permissions/permissionManager'),
    import('../src/adminBot/commands/permissionCommands'),
    import('../src/platform/governance/accounts/accountManager'),
    import('../src/adminBot/commands/accountCommands'),
    import('../src/platform/governance/groups/groupManager'),
    import('../src/adminBot/commands/groupCommands'),
    import('../src/platform/governance/scopes/scopeManager'),
    import('../src/adminBot/commands/scopeCommands'),
    import('../src/platform/audit'),
    import('../src/platform/operations'),
    import('../src/adminBot/commands/pluginCommands'),
    import('../src/adminBot/commands/languageCommands'),
    import('../src/platform/logging/logger')
  ]);

  class SoakTransportAdapter extends transportTypes.MockTransportAdapter {
    constructor() {
      super(
        OWNER_WID,
        [{ chatId: GROUP_WID, displayName: GROUP_NAME }],
        [
          { wid: CONTACT_WID, displayName: 'Soak Contact' },
          { wid: OWNER_WID, displayName: 'Soak Owner' }
        ],
        {},
        {},
        {
          [GROUP_WID]: {
            chatId: GROUP_WID,
            isCommunity: false,
            isCommunityAnnounce: false,
            metadataKeys: ['soak'],
            source: 'chat.groupMetadata',
            raw: { soak: true }
          }
        }
      );
    }

    async getGroupParticipants(chatId: string): Promise<GroupParticipant[]> {
      if (chatId !== GROUP_WID) {
        return [];
      }
      return [
        { wid: OWNER_WID, displayName: 'Soak Owner', isAdmin: true, isSuperAdmin: true },
        { wid: ADMIN_WID, displayName: 'Soak Admin', isAdmin: true, isSuperAdmin: false },
        { wid: MEMBER_WID, displayName: 'Soak Member', isAdmin: false, isSuperAdmin: false }
      ];
    }

    async getGroupCapabilities(): Promise<GroupCapabilities> {
      return {
        botIsMember: true,
        botIsAdmin: true,
        canSend: true,
        canChangeInfo: true,
        canAddMembers: true,
        canRemoveMembers: true,
        canPromoteDemote: true,
        canDeleteMessages: true,
        canApproveMembers: true,
        canManageInvite: true,
        canSetSubject: true,
        canSetDescription: true
      };
    }
  }

  const transport = new SoakTransportAdapter();
  const queue = queueModule.createJobQueue(config);
  await startupRecovery.recoverStartupJobs(queue, db);
  const outbox = new outboxModule.OutboxService(db, new auditLogModule.PrismaAuditLogger(db));
  const i18n = new i18nModule.I18nService({ db });
  await i18n.loadInstalledLanguagePacks();
  const pluginRuntime = await new pluginLoaderModule.PluginRuntimeLoader({
    db,
    bundledPlugins: pluginRegistryModule.BUNDLED_PLUGINS,
    policy: pluginConfigModule.pluginLoadPolicyFromConfig(config)
  }).loadPlugins();
  const loadedPlugins = pluginRuntime.plugins;
  const loadedPluginManifests = loadedPlugins.map((plugin: any) => plugin.manifest);
  for (const manifest of loadedPluginManifests) {
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), manifest.messageNamespace, manifest.defaultMessages);
  }

  const auditLogger = new auditLogModule.PrismaAuditLogger(db);
  const router = new routerModule.CommandRouter(undefined, auditLogger, true, i18n);
  const ownerManager = new ownerModule.OwnerManager(config, db, auditLogger, i18n);
  const subownerManager = new subownerModule.SubownerManager(db);
  const permissionManager = new permissionModule.PermissionManager(db, auditLogger);
  const accountManager = new accountModule.AccountManager(db);
  const groupManager = new groupModule.GroupManager(db, auditLogger);
  const scopeManager = new scopeModule.ScopeManager(db);
  const auditService = new auditModule.AuditService(db);
  const opsService = new opsModule.OpsService(db);
  const pluginManager = new pluginManagerModule.PluginManager(
    db,
    loadedPluginManifests,
    auditLogger,
    pluginConfigModule.pluginManagerOptionsFromConfig(config)
  );
  const pluginEphemeralStores = pluginStoreModule.createRedisPluginEphemeralStoreFactory(config.REDIS_URL);
  const pluginPolicy = new policyModule.PolicyEngine(db);
  const pluginActionExecutor = new pluginActionModule.PluginActionExecutor({
    transport,
    queue,
    audit: auditLogger,
    outbox
  });
  const pluginEventDispatcher = new pluginDispatcherModule.PluginEventDispatcher({
    plugins: loadedPlugins,
    pluginManager,
    actionExecutor: pluginActionExecutor,
    scopeResolver: new pluginScopeModule.PluginScopeResolver(db),
    logger: loggerModule.logger,
    audit: auditLogger,
    queue,
    i18n,
    dataStoreFactory: (pluginId: string) => new pluginDataStoreModule.PrismaPluginDataStore(pluginId, db),
    ephemeralStoreFactory: pluginEphemeralStores.create,
    botCapabilitiesFor: (groupWid: string) => transport.getGroupCapabilities(groupWid),
    explainPermission: (input: any) => pluginPolicy.explain(input)
  });
  const flowEngine = new flowModule.FlowEngine(transport);
  const decisionPollManager = new decisionPollModule.DecisionPollManager(db, auditLogger, queue);
  const decisionPollLocks = new decisionLockModule.DecisionPollLockDispatcher();
  const identityAccess = new accessModule.IdentityAccessService(db);
  const identityResolver = new identityModule.IdentityResolver(db);
  const knownAccounts = new knownModule.KnownAccountService(db, identityAccess, new contactCacheModule.ContactCacheService(db));
  const messageLedger = new ledgerModule.MessageLedger(db);
  const chatArchive = new archiveModule.ChatArchiveService(db);
  const lockEvents: JsonRecord[] = [];
  let currentBotWid: string | undefined;

  decisionPollLocks.register(ownerModule.OWNER_ONBOARDING_DECISION_PURPOSE, (lock: any, activeTransport: any) =>
    ownerManager.handleDecisionPollLock(lock, activeTransport)
  );
  decisionPollLocks.register('soak.decision', (lock: any) => {
    lockEvents.push({ purpose: lock.purpose, selected: lock.selectedOptions.map((option: any) => option.id) });
    return true;
  });

  helpModule.registerHelpCommand(router);
  ownerCommands.registerOwnerCommands(router, ownerManager, decisionPollManager, (lock: any) =>
    decisionPollLocks.dispatch(lock, transport)
  );
  subownerCommands.registerSubownerCommands(router, subownerManager);
  accountCommands.registerAccountCommands(router, accountManager);
  permissionCommands.registerPermissionCommands(router, permissionManager);
  groupCommands.registerGroupCommands(router, groupManager);
  scopeCommands.registerScopeCommands(router, scopeManager);
  auditModule.registerAuditCommands(router, auditService);
  opsModule.registerOpsCommands(router, opsService, outbox);
  pluginCommands.registerPluginCommands(router, pluginManager, permissionManager);
  languageCommands.registerLanguageCommands(router, i18n);
  for (const plugin of loadedPlugins) {
    const pluginId = plugin.manifest.pluginId;
    const dataStore = new pluginDataStoreModule.PrismaPluginDataStore(pluginId, db);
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
      configFor: async (scopeId: string, actorWid?: string) =>
        (await pluginManager.resolveConfig(pluginId, scopeId, actorWid)).config,
      enabledFor: (scopeId: string) => pluginManager.isEnabled(pluginId, scopeId),
      catalog: {
        listManifests: () => loadedPluginManifests,
        enabledFor: (candidatePluginId: string, scopeId: string) =>
          pluginManager.isEnabled(candidatePluginId, scopeId),
        configFor: async (candidatePluginId: string, scopeId: string, actorWid?: string) =>
          (await pluginManager.resolveConfig(candidatePluginId, scopeId, actorWid)).config
      },
      botCapabilitiesFor: (groupWid: string) => transport.getGroupCapabilities(groupWid),
      explainPermission: (input: any) => pluginPolicy.explain(input),
      setConfig: async (scopeId: string, patch: JsonRecord) => {
        const current = (await pluginManager.resolveConfig(pluginId, scopeId)).config;
        await pluginManager.configure(pluginId, scopeId, { ...current, ...patch });
      },
      configureIdentity: (scopeId: string, targetWid: string, patch: JsonRecord, actorWid?: string) =>
        pluginManager.configureIdentity(pluginId, scopeId, targetWid, patch, actorWid),
      unsetIdentityConfig: (scopeId: string, targetWid: string, key: string, actorWid?: string) =>
        pluginManager.unsetIdentityConfig(pluginId, scopeId, targetWid, key, actorWid),
      enqueuePluginJob: (input: any) => queueModule.enqueuePluginJob(queue, { pluginId, ...input })
    });
  }
  await pluginEventDispatcher.initialize();
  helpCoverageModule.assertHelpCoverage(router.listCommands(), loadedPluginManifests);

  const worker = jobProcessor.createBotJobWorker(config, {
    transport,
    outbox,
    decisionPolls: decisionPollManager,
    decisionPollLocks,
    groups: groupManager,
    contacts: new contactCacheModule.ContactCacheService(db),
    pluginEvents: pluginEventDispatcher
  });

  const archiveIncomingMessage = async (message: NormalizedMessage): Promise<void> => {
    if (!config.CHAT_ARCHIVE_ENABLED) {
      return;
    }
    await chatArchive.archiveMessageIfEligible(message, {
      includePrivateChats: config.CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS,
      includeBotMessages: config.CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES,
      includeCommands: config.CHAT_ARCHIVE_INCLUDE_COMMANDS,
      retentionDays: config.CHAT_ARCHIVE_RETENTION_DAYS
    });
  };

  const dispatchDecisionPollLock = async (lock: any, activeTransport: any = transport): Promise<boolean> =>
    decisionPollLocks.dispatch(lock, activeTransport);

  await transport.start({
    onReady: async (botWid: string) => {
      currentBotWid = botWid;
      await ownerManager.handleBotReady(botWid);
      await permissionManager.seedDefaults();
      await pluginManager.syncDefinitions();
      await contactRefresh.scheduleContactRefresh(queue);
    },
    onMessage: async (message: NormalizedMessage) => {
      await messageLedger.remember(message);
      await archiveIncomingMessage(message);
      const actor = await actorModule.resolveMessageActor(message, transport);
      const actorMessage = actorModule.messageWithActor(message, actor);
      const ownerWid = await ownerManager.getOwnerWid();
      const ownerSelfMessage =
        actorMessage.fromMe &&
        actorMessage.context === 'private' &&
        actorModule.actorMatchesWid(actor, ownerWid) &&
        (message.chatId === message.senderWid || await identityResolver.matches(message.chatId, ownerWid));
      if (await observePrivateDecisionPollReply(decisionPollManager, actorMessage, transport, dispatchDecisionPollLock)) {
        return;
      }
      if (actorMessage.fromMe && !ownerSelfMessage) {
        return;
      }
      const normalizedBody = actorMessage.body.trim().toLowerCase();
      const claimCode = ownerCommands.parseBareClaim(actorMessage);
      if (
        actorMessage.context === 'private' &&
        !(await anyActorWid(actor.aliases, (wid) => identityAccess.mayReceivePrivateMessage(wid)))
      ) {
        if (await anyActorWid(actor.aliases, (wid) => ownerManager.hasAcceptedNewOwnerSession(wid))) {
          await ownerCommands.routeClaimCompatibility({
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
        const classification = await classifyActorWids(actor.aliases, (wid) =>
          knownAccounts.classify({ wid, transport })
        );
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
        counters.pluginEvents += 1;
      }

      if (claimCode && await ownerManager.hasAcceptedNewOwnerSession(actorMessage.senderWid)) {
        await ownerCommands.routeClaimCompatibility({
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

      await replyRouterModule.routeReplyOrCommand({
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
    onPollVote: async (vote: PollVoteUpdate) => {
      const decision = await decisionPollManager.observeVote(vote, transport);
      if (decision.handled && decision.locked) {
        await dispatchDecisionPollLock(decision.lock);
      }
      await pluginEventDispatcher.dispatchPollVote({ vote, receivedAt: new Date() });
      counters.pollVotes += 1;
    },
    onParticipantChange: async (event: NormalizedParticipantChangeEvent) => {
      await pluginEventDispatcher.dispatchParticipantChange({ event, receivedAt: new Date() });
      counters.participantEvents += 1;
    }
  });

  return {
    config,
    db,
    transport,
    queue,
    worker,
    outbox,
    decisionPollManager,
    decisionPollLocks,
    pluginManager,
    pluginEventDispatcher,
    pluginEphemeralStores,
    i18n,
    scopeId: '',
    groupId: '',
    globalScopeId: '',
    lockEvents
  };
}

async function observePrivateDecisionPollReply(
  decisionPollManager: any,
  message: NormalizedMessage,
  transport: any,
  onLock: (lock: any) => Promise<unknown>
): Promise<boolean> {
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
    await onLock(decision.lock);
  }
  return true;
}

async function seedSandbox(runtime: SoakRuntime): Promise<void> {
  const { db, config } = runtime;
  const { IdentityRepository } = await import('../src/platform/governance/owners/identityRepository');
  const { PermissionManager } = await import('../src/platform/governance/permissions/permissionManager');
  const { GroupManager } = await import('../src/platform/governance/groups/groupManager');
  const { IdentityAccessService } = await import('../src/platform/governance/authz/accessPlanes');
  const { PrismaAuditLogger } = await import('../src/platform/audit/auditLog');

  const audit = new PrismaAuditLogger(db);
  const identities = new IdentityRepository(db);
  const permissions = new PermissionManager(db, audit);
  const groups = new GroupManager(db, audit);
  const access = new IdentityAccessService(db);

  await identities.ensureIdentity(OWNER_WID, 'Soak Owner');
  await identities.ensureIdentity(ADMIN_WID, 'Soak Admin');
  await identities.ensureIdentity(MEMBER_WID, 'Soak Member');
  await identities.ensureIdentity(CONTACT_WID, 'Soak Contact');
  await access.rememberBotAdmin({ wid: OWNER_WID, sourceKind: KnownAccessSourceKind.OWNER });
  await db.botInstance.upsert({
    where: { id: config.BOT_INSTANCE_ID },
    create: {
      id: config.BOT_INSTANCE_ID,
      boundWid: OWNER_WID,
      firstSeenAt: new Date(),
      lastReadyAt: new Date()
    },
    update: {
      boundWid: OWNER_WID,
      firstSeenAt: new Date(),
      lastReadyAt: new Date()
    }
  });
  await permissions.seedDefaults();
  runtime.globalScopeId = await permissions.ensureGlobalScope(OWNER_WID);
  runtime.scopeId = await groups.addCurrentGroup(OWNER_WID, GROUP_WID, GROUP_NAME);
  await groups.setMode(GROUP_WID, ManagementMode.MANAGE);
  await groups.syncGroupCommunityMetadata(GROUP_WID, runtime.transport);
  await groups.syncCurrentGroupMembers(GROUP_WID, runtime.transport);
  await permissions.grantRole({
    actorWid: OWNER_WID,
    targetWid: ADMIN_WID,
    roleName: 'scope_admin',
    scopeId: runtime.scopeId
  });
  await permissions.grantRole({
    actorWid: OWNER_WID,
    targetWid: MEMBER_WID,
    roleName: 'member',
    scopeId: runtime.scopeId
  });
  const group = await db.groupRegistry.findUniqueOrThrow({ where: { chatId: GROUP_WID } });
  runtime.groupId = group.id;
  await runtime.pluginManager.syncDefinitions();
}

async function runStartupShutdownLoops(config: AppConfig, appPort: number) {
  const results: JsonRecord[] = [];
  for (let index = 0; index < 2; index += 1) {
    const logPath = path.join(LOG_DIR, `app-loop-${index + 1}.log`);
    const app = spawnProcess('app', ['node_modules/.bin/tsx', 'src/runtime/botInstance/main.ts'], logPath, {
      ...process.env,
      BOT_ENV_FILE: process.env.BOT_ENV_FILE,
      APP_PORT: String(appPort),
      APP_BASE_URL: `http://127.0.0.1:${appPort}`
    });
    const started = performance.now();
    try {
      const health = await waitForJson(`http://127.0.0.1:${appPort}/health`, 20_000);
      if (health.ok !== true || health.runtime !== 'mock') {
        throw new Error(`Unexpected app health response: ${JSON.stringify(health)}`);
      }
      app.kill('SIGTERM');
      const exit = await waitForExit(app, 10_000);
      results.push({
        loop: index + 1,
        health,
        durationMs: Math.round(performance.now() - started),
        exit
      });
    } catch (error) {
      app.kill('SIGTERM');
      failures.push(`Startup loop ${index + 1} failed: ${error instanceof Error ? error.message : String(error)}`);
      results.push({ loop: index + 1, failed: true });
    }
  }
  return results;
}

async function exerciseOperatorConsole(runtime: SoakRuntime, panelPort: number): Promise<void> {
  const [
    configModule,
    authModule,
    defaultModules,
    registryModule,
    serverModule,
    instanceModule,
    operationsModule
  ] = await Promise.all([
    import('../src/platform/operatorConsole/config'),
    import('../src/platform/operatorConsole/auth'),
    import('../src/platform/operatorConsole/defaultModules'),
    import('../src/platform/operatorConsole/moduleRegistry'),
    import('../src/platform/operatorConsole/server'),
    import('../src/platform/operatorConsole/instanceService'),
    import('../src/platform/operatorConsole/operationsService')
  ]);
  process.env.OPERATOR_CONSOLE_PORT = String(panelPort);
  process.env.OPERATOR_CONSOLE_PUBLIC_ORIGIN = `http://127.0.0.1:${panelPort}`;
  process.env.OPERATOR_CONSOLE_AUTH_REQUIRED = 'true';
  process.env.OPERATOR_CONSOLE_OPEN_BROWSER = 'false';
  const panelConfig = configModule.loadOperatorConsoleConfig({ repoRoot: ROOT, env: process.env });
  const auth = new authModule.OperatorConsoleAuth(panelConfig);
  const server = serverModule.createOperatorConsoleServer({
    config: panelConfig,
    auth,
    registry: new registryModule.OperatorConsoleModuleRegistry(defaultModules.createDefaultOperatorConsoleModules()),
    instances: new instanceModule.OperatorConsoleInstanceService(panelConfig),
    operations: new operationsModule.OperatorConsoleOperationsService(runtime.db, runtime.config)
  });
  await server.listen({ host: '127.0.0.1', port: panelPort });
  try {
    await expectHttp(`http://127.0.0.1:${panelPort}/health`, 200);
    await expectHttp(`http://127.0.0.1:${panelPort}/api/v1/health`, 200);
    await expectHttp(`http://127.0.0.1:${panelPort}/api/v1/operator-console/manifest`, 200);
    await expectHttp(`http://127.0.0.1:${panelPort}/`, 200);
    await expectHttp(`http://127.0.0.1:${panelPort}/app.js`, 200);
    await expectHttp(`http://127.0.0.1:${panelPort}/styles.css`, 200);
    await expectHttp(`http://127.0.0.1:${panelPort}/api/v1/overview`, 401);

    const token = new URL(auth.loginUrl()).searchParams.get('token');
    if (!token) {
      throw new Error('Expected launch token for local auth-enabled operator console.');
    }
    const login = await fetchJson(`http://127.0.0.1:${panelPort}/api/v1/auth/session`, {
      method: 'POST',
      body: JSON.stringify({ token }),
      headers: { 'Content-Type': 'application/json' }
    });
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) {
      throw new Error('Operator-console auth did not set a session cookie.');
    }
    const authHeaders = { Cookie: cookie };
    for (const endpoint of [
      '/api/v1/overview',
      '/api/v1/database',
      '/api/v1/instances',
      '/api/v1/groups',
      '/api/v1/scopes',
      '/api/v1/scopes/tree',
      '/api/v1/plugin-store',
      '/api/v1/permissions',
      '/api/v1/audit',
      '/api/v1/outbox',
      '/api/v1/settings',
      '/api/v1/language-packs',
      '/api/v1/commands',
      '/api/v1/chat/search?q=archive'
    ]) {
      await expectHttp(`http://127.0.0.1:${panelPort}${endpoint}`, 200, authHeaders);
    }

    await expectHttp(`http://127.0.0.1:${panelPort}/api/v1/plugins/scopes/enable`, 401, undefined, {
      method: 'POST',
      body: JSON.stringify({ pluginId: 'official.insights', scopeId: runtime.scopeId }),
      headers: { 'Content-Type': 'application/json' }
    });
    await expectHttp(`http://127.0.0.1:${panelPort}/api/v1/plugins/scopes/enable`, 400, {
      ...authHeaders,
      Origin: 'http://untrusted.invalid',
      'Content-Type': 'application/json'
    }, {
      method: 'POST',
      body: JSON.stringify({ pluginId: 'official.insights', scopeId: runtime.scopeId })
    });

    const registryPath = path.join(SOAK_DIR, 'registry', 'index.json');
    await writeFile(registryPath, JSON.stringify({
      schemaVersion: 1,
      registryName: 'Soak Local Registry',
      generatedAt: new Date().toISOString(),
      plugins: []
    }, null, 2));
    const registryCreate = await fetchJson(`http://127.0.0.1:${panelPort}/api/v1/plugin-store/registries`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Soak Local Registry',
        url: pathToFileURL(registryPath).href,
        enabled: true
      })
    });
    const registryBody = await registryCreate.json() as any;
    await expectHttp(`http://127.0.0.1:${panelPort}/api/v1/plugin-store/registries/${registryBody.id}/check`, 200, authHeaders, {
      method: 'POST'
    });
    await expectHttp(`http://127.0.0.1:${panelPort}/api/v1/plugin-store/registries/${registryBody.id}`, 200, authHeaders, {
      method: 'DELETE'
    });

    for (const request of [
      { url: '/api/v1/plugins/scopes/enable', body: { pluginId: 'official.insights', scopeId: runtime.scopeId } },
      { url: '/api/v1/plugins/scopes/config', body: { pluginId: 'official.insights', scopeId: runtime.scopeId, config: { enabled: true } } },
      { url: '/api/v1/plugins/scopes/disable', body: { pluginId: 'official.insights', scopeId: runtime.scopeId } }
    ]) {
      await expectHttp(`http://127.0.0.1:${panelPort}${request.url}`, 200, {
        ...authHeaders,
        'Content-Type': 'application/json'
      }, {
        method: 'POST',
        body: JSON.stringify(request.body)
      });
    }
  } finally {
    await server.close();
  }
}

async function exerciseCommands(runtime: SoakRuntime, durationSeconds: number, concurrency: number): Promise<void> {
  const commands = [
    privateMessage(OWNER_WID, '/help'),
    privateMessage(OWNER_WID, '/whoami'),
    privateMessage(OWNER_WID, '/am me'),
    privateMessage(OWNER_WID, '/am list'),
    privateMessage(OWNER_WID, '/om list'),
    privateMessage(OWNER_WID, '/so list'),
    privateMessage(OWNER_WID, '/so audit'),
    privateMessage(OWNER_WID, '/plugin list'),
    privateMessage(OWNER_WID, '/plugin registry'),
    privateMessage(OWNER_WID, '/language status'),
    privateMessage(OWNER_WID, '/pm roles'),
    privateMessage(OWNER_WID, `/pm effective ${redactableArg(OWNER_WID)} ${runtime.scopeId}`),
    privateMessage(OWNER_WID, '/pm why plugin.configure'),
    privateMessage(OWNER_WID, '/pm simulate plugin.configure'),
    privateMessage(OWNER_WID, '/audit recent'),
    privateMessage(OWNER_WID, '/ops outbox'),
    privateMessage(CONTACT_WID, '/help'),
    privateMessage(CONTACT_WID, '/am me'),
    privateMessage(UNKNOWN_WID, '/help'),
    groupMessage(OWNER_WID, '/gm discover'),
    groupMessage(OWNER_WID, '/gm list'),
    groupMessage(OWNER_WID, `/gm status ${GROUP_WID}`),
    groupMessage(OWNER_WID, '/gm health'),
    groupMessage(OWNER_WID, '/gm mode ASSIST'),
    groupMessage(OWNER_WID, '/gm mode MANAGE'),
    groupMessage(OWNER_WID, '/scope list'),
    groupMessage(OWNER_WID, `/scope show ${runtime.scopeId}`),
    groupMessage(OWNER_WID, '/scope tree')
  ];
  const end = Date.now() + Math.min(durationSeconds, 180) * 1000;
  let index = 0;
  const workerCount = Math.max(1, Math.min(concurrency, 10));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    do {
      const message = { ...commands[index % commands.length]!, id: `soak-command-${index}-${randomUUID()}` };
      index += 1;
      await runtime.transport.injectMessage(message);
      counters.commandsInjected += 1;
      await sleep(20);
    } while (Date.now() < end && index < commands.length * Math.max(2, Math.ceil(durationSeconds / 30)));
  }));
  await waitForOutboxDrain(runtime.db, OUTBOX_DRAIN_TIMEOUT_MS, runtime.queue);
  counters.commandResponsesSent = runtime.transport.sentMessages.filter((entry: any) => entry.kind === 'text').length;
}

async function exerciseOutbox(runtime: SoakRuntime): Promise<void> {
  await runtime.outbox.enqueue({
    dedupeKey: 'soak:text:1',
    chatId: OWNER_WID,
    payload: { kind: 'text', text: 'soak text payload' }
  });
  await runtime.outbox.enqueue({
    dedupeKey: 'soak:text:1',
    chatId: OWNER_WID,
    payload: { kind: 'text', text: 'soak duplicate should dedupe' }
  });
  await runtime.outbox.enqueue({
    dedupeKey: 'soak:poll:1',
    chatId: OWNER_WID,
    payload: { kind: 'poll', question: 'Soak poll?', options: ['Yes', 'No'] }
  });
  await runtime.queue.add('outbox.send', { type: 'outbox.send', payload: { limit: 25 } });
  counters.outboxJobs += 1;
  await waitForOutboxDrain(runtime.db, OUTBOX_DRAIN_TIMEOUT_MS, runtime.queue);
  await runtime.transport.sendDocument(OWNER_WID, {
    filename: 'soak.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('soak')
  });

  const failureTransport = {
    ...runtime.transport,
    sendText: async () => {
      throw new Error('intentional soak send failure');
    }
  };
  await runtime.db.outboxMessage.create({
    data: {
      dedupeKey: 'soak:failed:retry',
      chatId: OWNER_WID,
      payloadJson: { kind: 'text', text: 'retry me' },
      status: OutboxStatus.PENDING,
      attempts: 4
    }
  });
  await runtime.outbox.sendPending(failureTransport as never, 1);
}

async function exerciseDecisionPolls(runtime: SoakRuntime): Promise<void> {
  const single = await runtime.decisionPollManager.prompt({
    purpose: 'soak.decision',
    subjectId: 'single',
    question: 'Choose one',
    options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    recipientWids: [OWNER_WID],
    eligibleVoterWids: [OWNER_WID],
    selectionRule: PollSelectionRule.SINGLE
  }, runtime.transport);
  await runtime.transport.injectMessage(privateMessage(OWNER_WID, '1', { quotedMsgId: single.messageIds[0] }));

  const plain = await runtime.decisionPollManager.prompt({
    purpose: 'soak.decision',
    subjectId: 'plain',
    question: 'Plain reply?',
    options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
    recipientWids: [OWNER_WID],
    eligibleVoterWids: [OWNER_WID],
    selectionRule: PollSelectionRule.SINGLE
  }, runtime.transport);
  await runtime.transport.injectMessage(privateMessage(OWNER_WID, '2'));

  const multi = await runtime.decisionPollManager.prompt({
    purpose: 'soak.decision',
    subjectId: 'multi',
    question: 'Choose two',
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }],
    recipientWids: [OWNER_WID],
    eligibleVoterWids: [OWNER_WID],
    selectionRule: PollSelectionRule.MULTIPLE,
    minSelections: 2,
    maxSelections: 2
  }, runtime.transport);
  await runtime.transport.injectPollVote(pollVote(multi.messageIds[0], OWNER_WID, [1, 2]));
  await runtime.transport.injectPollVote(pollVote(multi.messageIds[0], OWNER_WID, [3]));
  await runtime.queue.add('decisionPoll.reconcile', {
    type: 'decisionPoll.reconcile',
    payload: { decisionPollId: plain.decisionPollId }
  });
  await waitForQueueIdle(runtime.queue, 30_000);
}

async function exercisePluginRuntime(runtime: SoakRuntime): Promise<void> {
  await runtime.pluginManager.setEnabled('official.moderation-basic', runtime.scopeId, true);
  await runtime.pluginManager.configure('official.moderation-basic', runtime.scopeId, {
    enabled: true,
    dryRun: false,
    bannedPhrases: ['blocked phrase'],
    bannedPhrasePolicy: 'delete-and-warn',
    flood: { enabled: true, maxMessages: 1, windowSeconds: 60, policy: 'lock' },
    raid: { enabled: true, maxJoins: 1, windowSeconds: 60, lockDurationSeconds: 1, revokeInvite: true }
  });
  await runtime.pluginManager.setEnabled('official.onboarding-rules', runtime.scopeId, true);
  await runtime.pluginManager.configure('official.onboarding-rules', runtime.scopeId, {
    enabled: true,
    welcome: { enabled: true, message: 'Welcome, {user}.' },
    rules: { enabled: true, text: 'Rules text', requireAcceptance: true, acceptancePhrase: 'I agree' },
    captcha: { enabled: true, ttlSeconds: 1, removeOnTimeout: false },
    membershipRequests: { autoApprove: true, autoReject: false },
    probation: { enabled: true, durationSeconds: 1 }
  });
  await runtime.pluginManager.setEnabled('official.scheduler-announcements', runtime.scopeId, true);
  await runtime.pluginManager.configure('official.scheduler-announcements', runtime.scopeId, {
    enabled: true,
    quietHours: { enabled: true, start: '22:00', end: '07:00', lockGroup: true }
  });
  await runtime.pluginManager.setEnabled('official.insights', runtime.scopeId, true);
  await runtime.pluginManager.configure('official.insights', runtime.scopeId, {
    enabled: true,
    collect: { messages: true, participants: true, perUserActivity: true },
    reports: { weeklyEnabled: true, weeklyDay: 'mon', weeklyTime: '09:00' }
  });
  await runtime.pluginManager.setEnabled('official.nl-assistant', runtime.scopeId, true);
  await runtime.pluginManager.configure('official.nl-assistant', runtime.scopeId, {
    enabled: true,
    respondToMentions: true,
    model: { provider: 'deterministic', name: 'deterministic-local' }
  });

  await runtime.transport.injectMessage(groupMessage(MEMBER_WID, 'this contains blocked phrase https://bad.example/path'));
  await runtime.transport.injectParticipantChange({
    id: `participant-${randomUUID()}`,
    chatId: GROUP_WID,
    actorWid: ADMIN_WID,
    affectedWids: ['new-user@c.us'],
    action: 'membership_request',
    timestamp: new Date()
  });
  await runtime.transport.injectParticipantChange({
    id: `participant-${randomUUID()}`,
    chatId: GROUP_WID,
    actorWid: ADMIN_WID,
    affectedWids: ['new-user@c.us'],
    action: 'join',
    timestamp: new Date()
  });
  await runtime.transport.injectMessage(groupMessage(OWNER_WID, `@bot what can you do?`, {
    mentionedWids: [OWNER_WID]
  }));
  await runtime.transport.injectPollVote({
    pollWaMsgId: 'plugin-poll',
    pollChatId: GROUP_WID,
    voterWid: MEMBER_WID,
    selectedOptions: [{ number: 1, name: '1) Yes' }],
    selectedOptionIds: [],
    selectedOptionNames: ['1) Yes'],
    selectedOptionNumbers: [1],
    interactedAt: new Date()
  });
  await runtime.pluginEventDispatcher.dispatchPluginJob({
    pluginId: 'official.scheduler-announcements',
    jobName: 'quiet-hours.lock',
    scopeId: runtime.scopeId,
    groupId: runtime.groupId,
    groupWid: GROUP_WID,
    payload: {},
    runAt: new Date()
  });
  await runtime.pluginEventDispatcher.dispatchPluginJob({
    pluginId: 'official.insights',
    jobName: 'weekly.report',
    scopeId: runtime.scopeId,
    groupId: runtime.groupId,
    groupWid: GROUP_WID,
    payload: {},
    runAt: new Date()
  });
  await runtime.pluginEventDispatcher.dispatchPluginJob({
    pluginId: 'official.moderation-basic',
    jobName: 'raid.unlock',
    scopeId: runtime.scopeId,
    groupId: runtime.groupId,
    groupWid: GROUP_WID,
    payload: { groupWid: GROUP_WID },
    runAt: new Date()
  });
  await runtime.pluginEventDispatcher.dispatchPluginJob({
    pluginId: 'official.onboarding-rules',
    jobName: 'probation.expire',
    scopeId: runtime.scopeId,
    groupId: runtime.groupId,
    groupWid: GROUP_WID,
    payload: { userWid: 'new-user@c.us', groupWid: GROUP_WID },
    runAt: new Date()
  });
  await waitForOutboxDrain(runtime.db, OUTBOX_DRAIN_TIMEOUT_MS, runtime.queue);
}

async function exerciseChatArchive(runtime: SoakRuntime): Promise<void> {
  await runtime.transport.injectMessage(groupMessage(MEMBER_WID, 'archive alpha searchable message'));
  await runtime.transport.injectMessage(privateMessage(MEMBER_WID, 'archive private should not store'));
  await runtime.transport.injectMessage(groupMessage(MEMBER_WID, '/archive command should not store'));
  const results = await new (await import('../src/platform/chatArchive')).ChatArchiveService(runtime.db).search({
    query: 'alpha searchable',
    limit: 10
  });
  if (results.length === 0) {
    failures.push('Chat archive search returned no rows for eligible group message.');
  }
}

async function exerciseLanguagePacks(runtime: SoakRuntime): Promise<void> {
  await runtime.i18n.validateDirectory(path.join(ROOT, 'language-packs', 'pt-PT'));
  await runtime.i18n.installFromDirectory(path.join(ROOT, 'language-packs', 'pt-PT'), {
    kind: 'SCOPE',
    subjectId: runtime.scopeId
  });
  await runtime.i18n.setPackLocaleEnabled('pt-PT', false, { kind: 'SCOPE', subjectId: runtime.scopeId });
  await runtime.i18n.setPackLocaleEnabled('pt-PT', true, { kind: 'SCOPE', subjectId: runtime.scopeId });
  await runtime.i18n.reloadInstalledLanguagePacks();
}

async function exerciseOperatorScripts(runtime: SoakRuntime): Promise<void> {
  const failed = await runtime.db.outboxMessage.findFirst({ where: { dedupeKey: 'soak:failed:retry' } });
  if (failed) {
    await runCommand('outbox:retry preview', ['npm', 'run', 'outbox:retry', '--', '--id', failed.id]);
    await runCommand('outbox:retry confirm', ['npm', 'run', 'outbox:retry', '--', '--id', failed.id, '--confirm']);
    await runtime.queue.add('outbox.send', { type: 'outbox.send', payload: { limit: 25 } });
    await waitForOutboxDrain(runtime.db, OUTBOX_DRAIN_TIMEOUT_MS, runtime.queue);
  }
  await runCommand('outbox:status', ['npm', 'run', 'outbox:status', '--', '--limit', '20', '--format', 'jsonl']);
  const today = new Date().toISOString().slice(0, 10);
  await runCommand('audit:export', [
    'npm',
    'run',
    'audit:export',
    '--',
    '--since',
    today,
    '--until',
    today,
    '--out',
    'tmp/soak/exports/audit.jsonl'
  ]);
  await runCommand('backup full', ['npm', 'run', 'backup', '--', '--reason=soak']);
  const backup = commandRecords.find((record) => record.name === 'backup full');
  if (backup && backup.exitCode !== 0) {
    await runCommand('backup skip-db fallback', ['npm', 'run', 'backup', '--', '--reason=soak', '--skip-db']);
  }
  counters.scriptsRun = commandRecords.length;
}

async function cleanupRuntimeState(runtime: SoakRuntime): Promise<void> {
  await runtime.db.pluginRegistrySource.deleteMany({ where: { url: { contains: '/tmp/soak/' } } });
  await runtime.db.pluginInstance.deleteMany({ where: { scopeId: runtime.scopeId } });
  await runtime.queue.obliterate({ force: true });
}

async function runCommand(name: string, commandLine: string[]): Promise<void> {
  const started = performance.now();
  const [command, ...args] = commandLine;
  if (!command) {
    throw new Error('Missing command');
  }
  const child = spawn(command, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      BOT_ENV_FILE: process.env.BOT_ENV_FILE
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const result = await waitForExit(child, 60_000);
  commandRecords.push({
    name,
    exitCode: result.code,
    signal: result.signal,
    durationMs: Math.round(performance.now() - started),
    stdoutSnippet: sanitizeSnippet(stdout),
    stderrSnippet: sanitizeSnippet(stderr)
  });
}

function spawnProcess(name: string, commandLine: string[], logPath: string, env: NodeJS.ProcessEnv): ChildProcess {
  const [command, ...args] = commandLine;
  if (!command) {
    throw new Error(`Missing command for ${name}`);
  }
  const log = createWriteStream(logPath, { flags: 'a' });
  const child = spawn(command, args, {
    cwd: ROOT,
    env,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout?.on('data', (chunk) => log.write(redactText(chunk.toString())));
  child.stderr?.on('data', (chunk) => log.write(redactText(chunk.toString())));
  child.once('close', () => log.end());
  return child;
}

async function waitForJson(url: string, timeoutMs: number): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      counters.httpRequests += 1;
      if (response.ok) {
        return response.json();
      }
      counters.httpErrors += 1;
      lastError = new Error(`${url} ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function expectHttp(
  url: string,
  status: number,
  headers?: Record<string, string> | undefined,
  init: RequestInit = {}
): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(headers ?? {}),
      ...(init.headers as Record<string, string> | undefined)
    }
  });
  counters.httpRequests += 1;
  if (response.status !== status) {
    counters.httpErrors += 1;
    throw new Error(`${url} expected ${status}, got ${response.status}: ${await response.text()}`);
  }
  return response;
}

async function fetchJson(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  counters.httpRequests += 1;
  if (!response.ok) {
    counters.httpErrors += 1;
    throw new Error(`${url} failed: ${response.status} ${await response.text()}`);
  }
  return response;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, signal: 'SIGKILL' });
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    });
  });
}

async function waitForOutboxDrain(db: PrismaClient, timeoutMs: number, queue?: any): Promise<void> {
  let deadline = Date.now() + timeoutMs;
  let firstPendingCount: number | undefined;
  let nextPulseAt = 0;
  while (Date.now() < deadline) {
    const count = await db.outboxMessage.count({
      where: { status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] } }
    });
    if (count === 0) {
      return;
    }
    if (firstPendingCount === undefined) {
      firstPendingCount = count;
      deadline = Date.now() + Math.max(timeoutMs, firstPendingCount * 1_100 + 30_000);
    }
    if (queue && Date.now() >= nextPulseAt) {
      await queue.add('outbox.send', { type: 'outbox.send', payload: { limit: 25 } });
      nextPulseAt = Date.now() + 3_000;
    }
    await sleep(250);
  }
  failures.push('Outbox did not drain before timeout.');
}

async function waitForQueueIdle(queue: any, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const counts = await queue.getJobCounts('waiting', 'active', 'failed');
    if ((counts.waiting ?? 0) === 0 && (counts.active ?? 0) === 0 && (counts.failed ?? 0) === 0) {
      return;
    }
    await sleep(250);
  }
  failures.push('Queue did not become idle before timeout.');
}

function privateMessage(senderWid: string, body: string, extra: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: `soak-msg-${randomUUID()}`,
    chatId: senderWid,
    authorWid: senderWid,
    senderWid,
    senderDisplayName: displayName(senderWid),
    fromMe: false,
    timestamp: new Date(),
    type: 'chat',
    body,
    hasMedia: false,
    links: links(body),
    mentionedWids: [],
    context: 'private',
    ...extra
  };
}

function groupMessage(senderWid: string, body: string, extra: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: `soak-msg-${randomUUID()}`,
    chatId: GROUP_WID,
    authorWid: senderWid,
    senderWid,
    senderDisplayName: displayName(senderWid),
    fromMe: false,
    timestamp: new Date(),
    type: 'chat',
    body,
    hasMedia: false,
    links: links(body),
    mentionedWids: [],
    context: 'group',
    ...extra
  };
}

function pollVote(pollWaMsgId: string, voterWid: string, numbers: number[]): PollVoteUpdate {
  return {
    pollWaMsgId,
    voterWid,
    selectedOptions: numbers.map((number) => ({ number, name: `${number}) Option ${number}` })),
    selectedOptionIds: [],
    selectedOptionNames: numbers.map((number) => `${number}) Option ${number}`),
    selectedOptionNumbers: numbers,
    interactedAt: new Date()
  };
}

function displayName(wid: string): string {
  if (wid === OWNER_WID) return 'Soak Owner';
  if (wid === ADMIN_WID) return 'Soak Admin';
  if (wid === MEMBER_WID) return 'Soak Member';
  if (wid === CONTACT_WID) return 'Soak Contact';
  return 'Soak Unknown';
}

function links(body: string) {
  return [...body.matchAll(/\bhttps?:\/\/[^\s]+/g)].map((match) => {
    const raw = match[0]!;
    return { raw, url: raw, hostname: new URL(raw).hostname };
  });
}

async function collectTableCounts(db: PrismaClient): Promise<Record<string, number>> {
  const models = {
    botInstances: db.botInstance,
    identities: db.waIdentity,
    groups: db.groupRegistry,
    scopes: db.scope,
    pluginDefinitions: db.pluginDefinition,
    pluginInstances: db.pluginInstance,
    languagePacks: db.languagePackInstallation,
    chatArchiveDocuments: db.waMessageSearchDocument,
    decisionPolls: db.decisionPoll,
    outboxMessages: db.outboxMessage,
    auditLogs: db.auditLog
  } as const;
  const entries: Array<[string, number]> = [];
  for (const [name, model] of Object.entries(models)) {
    entries.push([name, await model.count()]);
  }
  return Object.fromEntries(entries);
}

async function writeReports(report: any): Promise<void> {
  await writeFile(JSON_REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(REPORT_PATH, markdownReport(report));
}

function markdownReport(report: any): string {
  return [
    '# Local Mock Soak Report',
    '',
    `Result: ${report.result}`,
    `Duration: ${report.durationSeconds}s (requested ${report.requestedDurationSeconds}s)`,
    `Concurrency: ${report.concurrency}`,
    `Seed: ${report.seed}`,
    '',
    '## Environment',
    '',
    `- Branch: ${report.environment.branch}`,
    `- Commit: ${report.environment.commit}`,
    `- Node: ${report.environment.node}`,
    `- npm: ${report.environment.npm}`,
    `- Env file: ${report.environment.envFile}`,
    `- Bot instance: ${report.environment.botInstanceId}`,
    `- Database: ${report.environment.database}`,
    `- Redis: ${report.environment.redis}`,
    `- Runtime: ${report.environment.whatsappRuntime}`,
    '',
    '## Workload',
    '',
    `- HTTP requests: ${report.counters.httpRequests}, errors: ${report.counters.httpErrors}`,
    `- Commands injected: ${report.counters.commandsInjected}`,
    `- Plugin message events: ${report.counters.pluginEvents}`,
    `- Participant events: ${report.counters.participantEvents}`,
    `- Poll votes: ${report.counters.pollVotes}`,
    `- Scripts run: ${report.counters.scriptsRun}`,
    '',
    '## Monitoring',
    '',
    `- RSS max MiB: ${report.monitoring.memory.rssMaxMiB}`,
    `- Heap max MiB: ${report.monitoring.memory.heapUsedMaxMiB}`,
    `- CPU user/system ms: ${report.monitoring.cpuUserMs}/${report.monitoring.cpuSystemMs}`,
    `- Event loop delay p95 ms: ${report.monitoring.eventLoopDelayMs.p95}`,
    `- Queue before cleanup: ${JSON.stringify(report.monitoring.queueCountsBeforeCleanup)}`,
    `- Queue after cleanup: ${JSON.stringify(report.monitoring.queueCountsAfterCleanup)}`,
    '',
    '## Commands',
    '',
    ...report.commandRecords.map((record: CommandRecord) =>
      `- ${record.name}: exit=${record.exitCode}, durationMs=${record.durationMs}`
    ),
    '',
    '## Component Map',
    '',
    ...report.componentMap.map((row: any) =>
      `- ${row.component}: entrypoints=${row.entrypoints.join(', ')}; tested=${row.tested}; gaps=${row.gaps}`
    ),
    '',
    '## Failures',
    '',
    ...(report.failures.length ? report.failures.map((failure: string) => `- ${failure}`) : ['- None recorded by harness.']),
    '',
    '## Gaps',
    '',
    ...report.gaps.map((gap: string) => `- ${gap}`),
    ''
  ].join('\n');
}

function componentMap() {
  return [
    {
      component: 'Bot instance runtime',
      entrypoints: ['src/runtime/botInstance/main.ts', 'src/runtime/botInstance/httpServer.ts'],
      tested: 'mock startup/shutdown loops, /health, startup recovery, embedded worker startup',
      gaps: 'no live WhatsApp browser/auth path'
    },
    {
      component: 'Transport',
      entrypoints: ['src/platform/transport/transportTypes.ts', 'src/platform/transport/whatsappAdapter.ts', 'src/platform/transport/normalizer.ts'],
      tested: 'MockTransport message, poll-vote, participant-change, text/poll/document sends, ledger',
      gaps: 'whatsapp-web.js live events not exercised'
    },
    {
      component: 'Commands and RBAC',
      entrypoints: ['src/adminBot/router/**', 'src/adminBot/commands/**', 'src/platform/governance/**'],
      tested: 'owner/contact/unknown sender, private and group commands through guards/audit/outbox',
      gaps: 'no human WhatsApp sender'
    },
    {
      component: 'Persistence',
      entrypoints: ['prisma/schema.prisma', 'prisma/migrations/**'],
      tested: 'fresh migrate deploy, table counts, CRUD through services',
      gaps: 'no backup restore drill'
    },
    {
      component: 'Queues/workers/outbox',
      entrypoints: ['src/platform/jobs/**', 'src/platform/outbox/outboxService.ts'],
      tested: 'BullMQ scoped queue, outbox send/dedupe/failure/retry, decision reconcile, plugin.job',
      gaps: 'no multi-process worker race test'
    },
    {
      component: 'Plugins',
      entrypoints: ['src/platform/pluginRuntime/**', 'src/plugins/official/**'],
      tested: 'definition sync, official plugin enable/config, message/participant/poll/job events, action audit',
      gaps: 'no untrusted package runtime load'
    },
    {
      component: 'Operator console',
      entrypoints: ['src/platform/operatorConsole/**', 'public/operator-console/**'],
      tested: 'static assets, auth, operator actions, registry lifecycle, plugin scope lifecycle',
      gaps: 'no browser UI automation'
    },
    {
      component: 'Language/audit/backup scripts',
      entrypoints: ['src/platform/i18n/**', 'scripts/*.ts', 'scripts/*.mjs'],
      tested: 'language install/enable/reload, audit export, outbox scripts, full backup when pg_dump is available',
      gaps: 'dependency updater intentionally not run; backup restore drill not run'
    }
  ];
}

function coverageGaps(): string[] {
  return [
    'Live WhatsApp runtime, QR/pairing, real groups, contacts, and external side effects were not exercised.',
    'OpenAI, Vault, Piwigo, remote plugin registries, GitHub, npm registry, and paid/external APIs were not called.',
    'Operator-console browser rendering was not automated with Playwright.',
    'True multi-process app plus separate worker mode was not soaked.',
    'Backup restore, chaos/restart under load, and long 10+ minute run should be repeated in CI or a supervised shell.'
  ];
}

function summarizeMemory(samples: NodeJS.MemoryUsage[]) {
  const max = (key: keyof NodeJS.MemoryUsage) => Math.max(...samples.map((sample) => sample[key]));
  return {
    samples: samples.length,
    rssMaxMiB: bytesToMiB(max('rss')),
    heapUsedMaxMiB: bytesToMiB(max('heapUsed')),
    externalMaxMiB: bytesToMiB(max('external'))
  };
}

function bytesToMiB(value: number): number {
  return Math.round((value / 1024 / 1024) * 10) / 10;
}

function nanosToMs(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.round((value / 1_000_000) * 100) / 100;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePort(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

async function commandOutput(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.once('exit', () => resolve(stdout.trim()));
  });
}

async function git(args: string[]): Promise<string> {
  return commandOutput('git', args);
}

function redactText(value: string): string {
  return value
    .replace(/[A-Za-z0-9._%+-]+@[cg]\.us/g, redactWid)
    .replace(/postgresql:\/\/[^@\s]+@/g, 'postgresql://<redacted>@')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer <redacted>');
}

function sanitizeSnippet(value: string): string {
  return redactText(value).slice(0, 2000);
}

function redactWid(value: string): string {
  return `<wid:${createHash('sha256').update(value).digest('hex').slice(0, 12)}>`;
}

function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.password) {
      url.password = '<redacted>';
    }
    if (url.username) {
      url.username = '<redacted>';
    }
    return url.toString();
  } catch {
    return '<redacted>';
  }
}

function redactableArg(value: string): string {
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  classify: (wid: string) => Promise<{ known: boolean; type?: string; accessPlanes: string[] }>
): Promise<{ known: boolean; type?: string; accessPlanes: string[] }> {
  const classifications = await Promise.all(wids.map((wid) => classify(wid)));
  return classifications.sort(compareClassificationStrength)[0] ?? { known: false, accessPlanes: [] };
}

function compareClassificationStrength(
  left: { type?: string },
  right: { type?: string }
): number {
  return classificationRank(right) - classificationRank(left);
}

function classificationRank(classification: { type?: string }): number {
  if (classification.type === 'bot_admin') return 3;
  if (classification.type === 'bot_group') return 2;
  if (classification.type === 'bot_contact') return 1;
  return 0;
}

void main().catch(async (error) => {
  failures.push(error instanceof Error ? error.message : String(error));
  await writeReports({
    result: 'fail',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationSeconds: 0,
    requestedDurationSeconds: parsePositiveInt(process.env.SOAK_DURATION_SECONDS, 600),
    concurrency: parsePositiveInt(process.env.SOAK_CONCURRENCY, 5),
    seed: process.env.SOAK_SEED ?? '',
    environment: {
      branch: await git(['branch', '--show-current']),
      commit: await git(['rev-parse', 'HEAD']),
      node: process.version,
      npm: await commandOutput('npm', ['--version']),
      os: await commandOutput('uname', ['-a']),
      envFile: process.env.BOT_ENV_FILE ?? '.env',
      botInstanceId: process.env.BOT_INSTANCE_ID ?? '',
      database: redactUrl(process.env.DATABASE_URL ?? ''),
      redis: redactUrl(process.env.REDIS_URL ?? ''),
      whatsappRuntime: 'mock'
    },
    componentMap: componentMap(),
    startupResults: [],
    counters,
    commandRecords,
    monitoring: {
      memory: summarizeMemory([process.memoryUsage()]),
      cpuUserMs: 0,
      cpuSystemMs: 0,
      eventLoopDelayMs: { min: 0, mean: 0, max: 0, p95: 0 },
      queueCountsBeforeCleanup: {},
      queueCountsAfterCleanup: {},
      tableCounts: {}
    },
    failures,
    gaps: coverageGaps()
  });
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
