import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { ConfigRestartRequirement, WhatsAppAccountRouteKind, type Prisma, type PrismaClient } from '@prisma/client';
import type {
  BotProfileMetadata,
  BotProfileSettings,
  BotProfileState,
  BotProfileDetail,
  WhatsAppSessionSummary,
  BotProfileTemplateConfig,
  BotProfileTemplateSummary,
  BotRuntimeState,
  BotRuntimeConnectionStatus,
  WhatsAppAccountRouteState,
  BotProfileNamesInput,
  OperatorConsoleConfig,
  CreateBotProfileInput,
  CreateBotProfileTemplateInput,
  ExternalBotState,
  LauncherState,
  ManagedExitState,
  RemoteAccessSettingsState,
  RuntimeBridgeStatus,
  RuntimeContextState,
  WhatsappConnectionState,
  WhatsappSessionState
} from './types';
import {
  whatsappSessionBaileysAuthPath,
  whatsappSessionLocalAuthPath,
  DEFAULT_BOT_ENV_FILE,
  EDITABLE_ENV_KEYS,
  listBotEnvFiles,
  loadProfileSettings,
  normalizeCreateProfileInput,
  optionalDisplayName,
  normalizeSettings,
  readEnvMap,
  readEnvText,
  resolveProfileMetadata,
  safeFileComponent,
  selectedBotEnvFile,
  SHARED_RUNTIME_DEPLOYMENT_KEYS,
  settingsToEnvUpdates,
  writeEnvFile
} from './envFile';
import { prisma } from '../db/prisma';
import {
  normalizeRemoteAccessSettings,
  remoteAccessRestartRequired,
  remoteAccessSettingsToEnvUpdates,
  remoteAccessViewFromConfig,
  remoteAccessViewFromEnvMap,
  REMOTE_ACCESS_ENV_KEYS
} from './remoteAccessSettings';
import {
  composeProjectName,
  composeEnvFileArgs,
  dockerComposeCommand,
  isAppHealthResponding,
  type CommandSpec
} from './processUtils';
import { ensureLocalAuthPathWritable } from './localAuthPermissions';
import { setOperatorConsoleBootServiceEnabled } from './bootService';
import { BotSettingsService, OPERATOR_CONSOLE_START_ON_BOOT_SETTING_KEY } from '../settings';
import {
  BUILTIN_TRANSPORT_PROVIDERS,
  DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID,
  isPrimaryEligibleTransportProviderId,
  normalizeTransportProviderId
} from '../transport/providerRegistry';

const START_ON_OPERATOR_CONSOLE_BOOT_KEY = 'START_ON_OPERATOR_CONSOLE_BOOT';
const SHARED_INFRA_COMPOSE_MODE = 'external';
const DEFAULT_COMPOSE_PROJECT_NAME = 'whatsapp-bot-platform';
const LOCAL_POSTGRES_HOST = 'postgres';
const LOCAL_REDIS_HOST = 'redis';
const LEGACY_SHARED_BOT_HOST = 'wabp-bot';
const LEGACY_SHARED_POSTGRES_HOST = 'wabp-postgres';
const LEGACY_SHARED_REDIS_HOST = 'wabp-redis';
const DEFAULT_LOCAL_DATABASE_URL = 'postgresql://wa_bot:wa_bot@postgres:5432/wa_bot?schema=public';
const DEFAULT_LOCAL_REDIS_URL = 'redis://redis:6379';

interface ManagedRuntime {
  process: ChildProcess | null;
  label: string | null;
  startedAt: string | null;
  exit: ManagedExitState | null;
  generation: number;
  logs: string[];
}

interface OperatorConsoleProfileServiceDeps {
  setBootServiceEnabled?: typeof setOperatorConsoleBootServiceEnabled | undefined;
  db?: PrismaClient | undefined;
  healthResponding?: typeof isAppHealthResponding | undefined;
  spawnProcess?: typeof spawn | undefined;
}

interface HealthProbeTarget {
  host: string;
  port: number;
  label: string;
}

interface RuntimeBridgeTarget {
  envFile: string;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  botProfileId: string;
  appBaseUrl: string;
  token: string;
}

export class OperatorConsoleProfileService {
  private readonly managed = new Map<string, ManagedRuntime>();
  private readonly launcherLogs: string[] = [];
  private readonly infrastructureServices = ['postgres', 'redis'];
  private readonly setBootServiceEnabled: typeof setOperatorConsoleBootServiceEnabled;
  private readonly db: PrismaClient;
  private readonly settings: BotSettingsService;
  private readonly healthResponding: typeof isAppHealthResponding;
  private readonly spawnProcess: typeof spawn;
  private sessionLinkActive: (whatsAppSessionId: string) => boolean = () => false;

  constructor(private readonly config: OperatorConsoleConfig, deps: OperatorConsoleProfileServiceDeps = {}) {
    this.setBootServiceEnabled = deps.setBootServiceEnabled ?? setOperatorConsoleBootServiceEnabled;
    this.db = deps.db ?? prisma;
    this.settings = new BotSettingsService(this.db);
    this.healthResponding = deps.healthResponding ?? isAppHealthResponding;
    this.spawnProcess = deps.spawnProcess ?? spawn;
  }

  setSessionLinkActiveChecker(checker: (whatsAppSessionId: string) => boolean): void {
    this.sessionLinkActive = checker;
  }

  async launcherState(): Promise<LauncherState> {
    const profiles = await Promise.all(this.listEnvFiles().map((envFile) => this.profileState(envFile)));
    const [sessions, profileTemplates] = await Promise.all([
      this.sessionSummaries(profiles),
      this.profileTemplateSummaries()
    ]);
    const selected = selectedBotEnvFile(process.env);
    const selectedProfile = profiles.find((instance) => instance.envFile === selected) ?? profiles[0];
    return {
      selectedEnvFile: selectedProfile?.envFile ?? DEFAULT_BOT_ENV_FILE,
      ...(selectedProfile ? { selectedProfile } : {}),
      profiles,
      sessions,
      profileTemplates,
      transportProviders: BUILTIN_TRANSPORT_PROVIDERS.map((provider) => ({
        ...provider,
        capabilities: [...provider.capabilities]
      })),
      launcher: {
        host: this.config.host,
        port: this.config.port,
        publicOrigin: this.config.publicOrigin,
        remoteEnabled: this.config.remoteEnabled,
        requireAuth: this.config.requireAuth,
        logs: this.launcherLogs.join('')
      }
    };
  }

  async runtimeContext(): Promise<RuntimeContextState> {
    const profiles = await Promise.all(this.listEnvFiles().map((envFile) => this.profileState(envFile)));
    const bots = profiles.map((profile) => ({
      runtimeBindingId: profile.runtimeBindingId,
      label: profile.runtimeBindingDisplayName?.trim()
        || profile.whatsAppSessionDisplayName?.trim()
        || profile.botProfileDisplayName?.trim()
        || profile.runtimeBindingId,
      envFile: profile.envFile,
      whatsAppSessionId: profile.whatsAppSessionId,
      whatsAppSessionDisplayName: profile.whatsAppSessionDisplayName,
      whatsAppSessionState: profile.whatsAppSessionState,
      botProfileId: profile.botProfileId,
      botProfileDisplayName: profile.botProfileDisplayName,
      appPort: profile.appPort,
      appBaseUrl: profile.appBaseUrl,
      running: profile.bot.running,
      managed: profile.bot.managed,
      task: profile.bot.task
    }));
    return {
      bots,
      counts: {
        total: bots.length,
        running: bots.filter((bot) => bot.running).length
      }
    };
  }

  async profileStateForRuntimeBinding(runtimeBindingId: string): Promise<BotProfileState> {
    const profiles = await Promise.all(this.listEnvFiles().map((envFile) => this.profileState(envFile)));
    const profile = profiles.find((candidate) => candidate.runtimeBindingId === runtimeBindingId);
    if (!profile) {
      throw Object.assign(new Error(`Unknown bot runtime binding ${runtimeBindingId}.`), { statusCode: 404 });
    }
    return profile;
  }

  async profileStatesForRuntimeBindings(runtimeBindingIds: string[]): Promise<BotProfileState[]> {
    const requested = uniqueStrings(runtimeBindingIds);
    const profiles = await Promise.all(this.listEnvFiles().map((envFile) => this.profileState(envFile)));
    const byRuntimeBindingId = new Map(profiles.map((profile) => [profile.runtimeBindingId, profile]));
    return requested.map((runtimeBindingId) => {
      const profile = byRuntimeBindingId.get(runtimeBindingId);
      if (!profile) {
        throw Object.assign(new Error(`Unknown bot runtime binding ${runtimeBindingId}.`), { statusCode: 404 });
      }
      return profile;
    });
  }

  async containerRuntimeState() {
    const state = await this.launcherState();
    const selected = state.selectedProfile;
    const pendingRestart = selected?.settings
      ? [
          selected.settings.enableWhatsappRuntime ? 'bot service restart applies WhatsApp runtime config changes' : null
        ].filter(Boolean)
      : [];
    const serviceSpecs = [
      { service: 'postgres', actions: ['compose.infrastructure.start'] },
      { service: 'redis', actions: ['compose.infrastructure.start'] },
      { service: 'bot', actions: ['compose.bot.start', 'compose.bot.stop', 'compose.bot.restart'] },
      { service: 'operator-console', actions: ['compose.operator-console.restart'] },
      { service: 'worker', actions: ['compose.worker.start', 'compose.worker.stop'] },
      { service: 'migrate', actions: ['compose.migrate'] }
    ];
    return {
      runtime: 'docker-compose',
      adminWarning: 'operator-console mounts /var/run/docker.sock and is host/runtime admin level.',
      startSequence: [
        'Ensure postgres and redis.',
        'Run migrate.',
        'Start bot.',
        'Wait for /health.',
        'Show logs.'
      ],
      services: serviceSpecs.map(({ service, actions }) => ({
        service,
        actions,
        composeStatus: service === 'bot' && selected?.bot.running ? 'running-or-health-responding' : 'unknown',
        health: service === 'bot' && selected?.bot.external ? 'healthy' : 'unknown',
        containerId: null,
        containerName: null,
        image: service === 'postgres' ? 'postgres:16-alpine' : service === 'redis' ? 'redis:7-alpine' : 'whatsapp-bot-platform app image',
        publishedPorts: service === 'operator-console'
          ? [`127.0.0.1:${this.config.port}:${this.config.port}`]
          : service === 'bot' && selected ? [`${selected.appPort}:${selected.appPort}`] : [],
        lastStartOrRestart: service === 'bot' ? selected?.bot.startedAt ?? null : null,
        recentLogs: service === 'bot' ? selected?.logs ?? '' : '',
        pendingRestart: service === 'bot' ? pendingRestart : []
      })),
      volumes: [
        { name: 'postgres-data', warning: 'Database persistence. Back up before destructive maintenance.' },
        { name: 'redis-data', warning: 'Queue/cache persistence.' },
        { name: 'whatsapp-auth', warning: 'Do not delete unless intending to relink WhatsApp.' },
        { name: 'baileys-auth', warning: 'Baileys linked-device credentials. Do not delete unless intending to relink Baileys.' },
        { name: 'media-storage', warning: 'Stored media may contain private content.' },
        { name: 'plugin-installations', warning: 'Plugin installations execute trusted Node code when loaded.' },
        { name: 'app-logs', warning: 'Logs can include operational metadata.' },
        { name: 'app-tmp', warning: 'Temporary runtime data.' },
        { name: 'backups', warning: 'Backups may include secrets/auth material.' }
      ],
      platformActions: [
        'compose.build',
        'compose.logs',
        'compose.backup.now',
        'compose.dependencies.check'
      ],
      actions: [
        'compose.build',
        'compose.migrate',
        'compose.infrastructure.start',
        'compose.bot.start',
        'compose.bot.stop',
        'compose.bot.restart',
        'compose.worker.start',
        'compose.worker.stop',
        'compose.operator-console.restart',
        'compose.logs',
        'compose.backup.now',
        'compose.dependencies.check'
      ]
    };
  }

  async runtimeBridgeStatus(envFile?: string | undefined): Promise<RuntimeBridgeStatus> {
    let target: RuntimeBridgeTarget;
    try {
      target = this.runtimeBridgeTarget(envFile);
    } catch (error) {
      if (isHttpStatus(error, 404)) {
        return this.noBotRuntimeBridgeStatus(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    const tokenConfigured = Boolean(target.token);
    const url = new URL(target.appBaseUrl);
    const healthReachable = await this.healthResponding({
      host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname,
      port: Number(url.port || 80)
    });
    return {
      envFile: target.envFile,
      whatsAppSessionId: target.whatsAppSessionId,
      runtimeBindingId: target.runtimeBindingId,
      botProfileId: target.botProfileId,
      appBaseUrl: target.appBaseUrl,
      healthReachable,
      internalAdminToken: tokenConfigured ? 'configured' : 'missing',
      bridgeActionAvailability: healthReachable && tokenConfigured ? 'available' : 'unavailable',
      lastBridgeError: healthReachable ? null : {
        kind: 'runtime_bridge_unavailable',
        message: `Bot /health is not reachable at ${target.appBaseUrl}. Live WhatsApp actions require the running bot service.`
      },
      liveWhatsappActionsAvailable: healthReachable && tokenConfigured
    };
  }

  private noBotRuntimeBridgeStatus(message: string): RuntimeBridgeStatus {
    return {
      envFile: '',
      whatsAppSessionId: '',
      runtimeBindingId: '',
      botProfileId: '',
      appBaseUrl: '',
      healthReachable: false,
      internalAdminToken: 'missing',
      bridgeActionAvailability: 'unavailable',
      lastBridgeError: {
        kind: 'bot_unconfigured',
        message
      },
      liveWhatsappActionsAvailable: false
    };
  }

  async whatsappConnectionStatus(envFile?: string | undefined): Promise<WhatsappConnectionState> {
    const target = this.runtimeBridgeTarget(envFile);
    const [instance, bridge] = await Promise.all([
      this.profileState(target.envFile),
      this.runtimeBridgeStatus(target.envFile)
    ]);
    let runtimeStatus: BotRuntimeConnectionStatus | null = null;
    let runtimeStatusError: WhatsappConnectionState['runtimeStatusError'] = bridge.lastBridgeError;
    if (bridge.healthReachable) {
      try {
        runtimeStatus = await this.fetchRuntimeStatus(target);
        runtimeStatusError = null;
      } catch (error) {
        runtimeStatusError = {
          kind: 'runtime_status_unavailable',
          message: error instanceof Error ? error.message : String(error)
        };
      }
    }
    return {
      envFile: target.envFile,
      whatsAppSessionId: target.whatsAppSessionId,
      runtimeBindingId: target.runtimeBindingId,
      botProfileId: target.botProfileId,
      appBaseUrl: target.appBaseUrl,
      whatsappSession: instance.whatsappSession,
      settings: instance.settings,
      bot: instance.bot,
      bridge,
      runtimeStatus,
      runtimeStatusError
    };
  }

  runtimeBridgeTarget(envFile?: string | undefined): RuntimeBridgeTarget {
    const targetEnvFile = this.resolveRuntimeEnvFile(envFile);
    this.assertKnownEnvFile(targetEnvFile);
    envFile = targetEnvFile;
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
    return {
      envFile,
      whatsAppSessionId: metadata.whatsAppSessionId,
      runtimeBindingId: metadata.runtimeBindingId,
      botProfileId: metadata.botProfileId,
      appBaseUrl: metadata.appBaseUrl,
      token: envMap.BOT_INTERNAL_ADMIN_TOKEN || readEnvSecretFile(envMap.BOT_INTERNAL_ADMIN_TOKEN_FILE) || process.env.BOT_INTERNAL_ADMIN_TOKEN || readEnvSecretFile(process.env.BOT_INTERNAL_ADMIN_TOKEN_FILE) || ''
    };
  }

  private async fetchRuntimeStatus(target: RuntimeBridgeTarget): Promise<BotRuntimeConnectionStatus> {
    const url = new URL('/internal/runtime/status', target.appBaseUrl);
    const headers: Record<string, string> = {};
    if (target.token.trim()) {
      headers['x-wa-bot-admin-token'] = target.token.trim();
    }

    let response: Response;
    try {
      response = await fetch(url, { headers });
    } catch (error) {
      throw new Error(`Unable to reach bot runtime status: ${error instanceof Error ? error.message : String(error)}`);
    }

    const payload = await response.json().catch(() => null) as unknown;
    if (!response.ok) {
      throw new Error(
        isRecord(payload) && typeof payload.error === 'string'
          ? payload.error
          : `Bot runtime status returned HTTP ${response.status}.`
      );
    }
    if (!isBotRuntimeConnectionStatus(payload)) {
      throw new Error('Bot runtime status returned an invalid response.');
    }
    if (payload.whatsAppSessionId !== target.whatsAppSessionId) {
      throw new Error(`Bot runtime WhatsApp session mismatch: expected ${target.whatsAppSessionId}, got ${payload.whatsAppSessionId}.`);
    }
    if (payload.runtimeBindingId !== target.runtimeBindingId) {
      throw new Error(`Bot runtime binding mismatch: expected ${target.runtimeBindingId}, got ${payload.runtimeBindingId}.`);
    }
    if (payload.botProfileId !== target.botProfileId) {
      throw new Error(`Bot runtime status mismatch: expected ${target.botProfileId}, got ${payload.botProfileId}.`);
    }
    return payload;
  }

  listEnvFiles(): string[] {
    return listBotEnvFiles(this.config.repoRoot);
  }

  private resolveRuntimeEnvFile(envFile?: string | undefined): string {
    if (envFile?.trim()) {
      return envFile.trim();
    }
    const selected = selectedBotEnvFile(process.env);
    if (this.listEnvFiles().includes(selected)) {
      return selected;
    }
    const first = this.listEnvFiles()[0];
    if (!first) {
      throw Object.assign(new Error('No bot has been created yet. Link a WhatsApp account first.'), { statusCode: 404 });
    }
    return first;
  }

  private envFilesForBotProfile(botProfileId: string): string[] {
    const envFiles: string[] = [];
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      if (metadata.botProfileId === botProfileId) {
        envFiles.push(envFile);
      }
    }
    return envFiles;
  }

  async profileState(envFile: string): Promise<BotProfileState> {
    this.assertKnownEnvFile(envFile);
    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    const [dbConfig, names] = await Promise.all([
      this.botProfileConfig(metadata.botProfileId),
      this.profileNames(metadata.whatsAppSessionId, metadata.runtimeBindingId, metadata.botProfileId)
    ]);
    const runtime = this.managed.get(envFile);
    const external = runtime?.process ? null : await this.findExternalBot(metadata, false, envFile);
    return {
      ...metadata,
      ...names,
      whatsappSession: this.whatsappSessionState(metadata, envMap, dbConfig),
      settings: this.profileSettings(envMap, metadata.envPath, dbConfig),
      bot: {
        running: Boolean(runtime?.process) || Boolean(external),
        managed: Boolean(runtime?.process),
        external,
        pid: runtime?.process?.pid ?? external?.pid ?? null,
        task: runtime?.label ?? external?.source ?? null,
        startedAt: runtime?.startedAt ?? null,
        exit: runtime?.exit ?? null
      },
      logs: this.profileLogs(envFile)
    };
  }

  async createProfile(rawInput: unknown): Promise<void> {
    const input = normalizeCreateProfileInput(rawInput);
    await this.createNormalizedProfile(input);
  }

  async createBotForLinkedSession(whatsAppSessionId: string): Promise<BotProfileState> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { id: true, displayName: true, wid: true }
    });
    if (!session) {
      throw new Error(`Unknown WhatsApp session ${whatsAppSessionId}.`);
    }
    if (!session.wid) {
      throw new Error(`WhatsApp session ${whatsAppSessionId} is not linked yet.`);
    }

    const existing = await this.db.runtimeBinding.findFirst({
      where: { whatsAppSessionId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    if (existing?.envFile) {
      if (!this.listEnvFiles().includes(existing.envFile)) {
        await this.restoreMissingRuntimeBindingEnvFiles();
      }
      return this.profileState(existing.envFile);
    }

    const botName = session.displayName?.trim() || session.wid || session.id;
    const safeSessionId = safeFileComponent(session.id).toLowerCase();
    const botProfileId = await this.uniqueBotProfileId(`profile-${safeSessionId}`);
    const runtimeBindingId = await this.uniqueRuntimeBindingId(`bot-${safeSessionId}`);
    const envFile = `.env.${safeFileComponent(runtimeBindingId)}`;
    const appPort = await this.nextAvailablePort();
    const settings = defaultProfileSettings();

    await this.db.botProfile.create({
      data: {
        id: botProfileId,
        displayName: `${botName} Profile`
      }
    });
    await this.createNormalizedProfile({
      whatsAppSessionId: session.id,
      runtimeBindingId,
      runtimeBindingDisplayName: botName,
      botProfileId,
      botProfileDisplayName: `${botName} Profile`,
      envFile,
      appPort,
      appBaseUrl: `http://host.docker.internal:${appPort}`,
      waLocalAuthPath: whatsappSessionLocalAuthPath(session.id),
      settings
    });
    this.appendProfileLog(envFile, `Created bot ${runtimeBindingId} from the default profile template for WhatsApp session ${session.id}.`);
    return this.profileState(envFile);
  }

  async createProfileTemplate(rawInput: unknown): Promise<void> {
    const input = normalizeCreateProfileTemplateInput(rawInput);
    const existing = await this.db.botProfile.findUnique({
      where: { id: input.botProfileId },
      select: { id: true }
    });
    if (existing) {
      throw new Error(`Reusable bot profile ${input.botProfileId} already exists.`);
    }
    await this.db.botProfile.create({
      data: {
        id: input.botProfileId,
        displayName: input.botProfileDisplayName ?? null
      }
    });
    if (input.settings) {
      await this.upsertProfileConfig(input.botProfileId, {
        ...settingsToEnvUpdates(input.settings),
        [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: input.settings.startOnOperatorConsoleBoot
      });
    }
    this.appendLauncherLog(`[operator-console] Created reusable bot profile ${input.botProfileId}.`);
  }

  async profileTemplateDetail(botProfileId: string): Promise<BotProfileDetail> {
    const id = botProfileId.trim();
    if (!id) {
      throw new Error('Reusable bot profile ID is required.');
    }
    const profile = (await this.profileTemplateSummaries()).find((candidate) => candidate.botProfileId === id);
    if (!profile) {
      throw new Error(`Reusable bot profile ${id} does not exist.`);
    }
    const allProfiles = await Promise.all(this.listEnvFiles().map((envFile) => this.profileState(envFile)));
    const attachedProfiles = allProfiles
      .filter((state) => state.botProfileId === id)
      .sort((left, right) =>
        (left.whatsAppSessionDisplayName ?? left.whatsAppSessionId).localeCompare(right.whatsAppSessionDisplayName ?? right.whatsAppSessionId) ||
        left.runtimeBindingId.localeCompare(right.runtimeBindingId)
      );
    const attachedSessionIds = new Set(attachedProfiles.map((state) => state.whatsAppSessionId));
    const availableSessions = (await this.sessionSummaries(allProfiles))
      .filter((session) => !attachedSessionIds.has(session.whatsAppSessionId));
    return {
      profile,
      config: await this.profileTemplateConfig(id, profile.botProfileDisplayName),
      attachedProfiles,
      availableSessions
    };
  }

  async saveProfileTemplateConfig(botProfileId: string, rawInput: unknown): Promise<BotProfileDetail> {
    const id = botProfileId.trim();
    if (!id) {
      throw new Error('Reusable bot profile ID is required.');
    }
    const input = isRecord(rawInput) ? rawInput : {};
    const profile = await this.db.botProfile.findUnique({
      where: { id },
      select: { id: true }
    });
    if (!profile) {
      throw new Error(`Reusable bot profile ${id} does not exist.`);
    }
    if (Object.hasOwn(input, 'botProfileDisplayName')) {
      await this.db.botProfile.update({
        where: { id },
        data: { displayName: optionalDisplayName(input.botProfileDisplayName) ?? null }
      });
    }
    if (Object.hasOwn(input, 'settings')) {
      const settings = normalizeSettings(input.settings);
      await this.upsertProfileConfig(id, {
        ...settingsToEnvUpdates(settings),
        [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: settings.startOnOperatorConsoleBoot
      });
    }
    this.appendLauncherLog(`[operator-console] Saved reusable bot profile ${id} config.`);
    return this.profileTemplateDetail(id);
  }

  async deleteProfileTemplate(botProfileId: string): Promise<{ botProfileId: string; deletedBindings: number; deleted: true }> {
    const id = botProfileId.trim();
    if (!id) {
      throw new Error('Reusable bot profile ID is required.');
    }
    const template = (await this.profileTemplateSummaries()).find((profile) => profile.botProfileId === id);
    if (!template) {
      throw new Error(`Reusable bot profile ${id} does not exist.`);
    }
    const envFiles = this.envFilesForBotProfile(id);
    if (envFiles.includes(DEFAULT_BOT_ENV_FILE)) {
      throw new Error(`Reusable bot profile ${id} is attached to the default .env binding, which cannot be deleted.`);
    }
    const states = await Promise.all(envFiles.map((envFile) => this.profileState(envFile)));
    const running = states.find((state) => state.bot.running || this.managed.get(state.envFile)?.process);
    if (running) {
      throw new Error(`Stop runtime binding ${running.runtimeBindingId} before deleting reusable bot profile ${id}.`);
    }
    for (const state of states) {
      await this.deleteProfile(state.envFile);
    }
    const removedBindings = await this.db.runtimeBinding.deleteMany({ where: { botProfileId: id } });
    await this.db.botProfile.delete({ where: { id } });
    const deletedBindings = states.length + removedBindings.count;
    this.appendLauncherLog(`[operator-console] Deleted reusable bot profile ${id} and ${deletedBindings} runtime binding${deletedBindings === 1 ? '' : 's'}.`);
    return { botProfileId: id, deletedBindings, deleted: true };
  }

  async createSession(rawInput: unknown): Promise<void> {
    const body = isRecord(rawInput) ? rawInput : {};
    const whatsAppSessionId = String(body.whatsAppSessionId || '').trim();
    if (!whatsAppSessionId) {
      throw new Error('WhatsApp session ID is required.');
    }
    const whatsAppSessionDisplayName = optionalDisplayName(body.whatsAppSessionDisplayName);
    await this.db.whatsAppSession.upsert({
      where: { id: whatsAppSessionId },
      create: {
        id: whatsAppSessionId,
        displayName: whatsAppSessionDisplayName ?? null,
        localAuthPath: whatsappSessionLocalAuthPath(whatsAppSessionId)
      },
      update: whatsAppSessionDisplayName !== undefined ? { displayName: whatsAppSessionDisplayName ?? null } : {}
    });
    this.appendLauncherLog(`[operator-console] Created WhatsApp session ${whatsAppSessionId}.`);
  }

  async accountRoutes(whatsAppAccountId: string): Promise<{ routes: WhatsAppAccountRouteState[] }> {
    const accountId = whatsAppAccountId.trim();
    if (!accountId) {
      throw new Error('WhatsApp account ID is required.');
    }
    const account = await this.db.whatsAppAccount.findUnique({
      where: { id: accountId },
      select: { id: true }
    });
    if (!account) {
      throw Object.assign(new Error(`Unknown WhatsApp account ${accountId}.`), { statusCode: 404 });
    }
    return { routes: await this.routeStates(accountId) };
  }

  async saveAccountRoute(whatsAppAccountId: string, rawInput: unknown): Promise<{ routes: WhatsAppAccountRouteState[] }> {
    const accountId = whatsAppAccountId.trim();
    if (!accountId) {
      throw new Error('WhatsApp account ID is required.');
    }
    const input = await this.normalizeAccountRouteInput(accountId, rawInput);
    if (input.id) {
      await this.db.whatsAppAccountRoute.update({
        where: { id: input.id },
        data: {
          kind: input.kind,
          matchValue: input.matchValue,
          botProfileId: input.botProfileId,
          scopeId: input.scopeId,
          enabled: input.enabled,
          priority: input.priority
        }
      });
    } else {
      await this.db.whatsAppAccountRoute.upsert({
        where: {
          whatsAppAccountId_kind_matchValue: {
            whatsAppAccountId: accountId,
            kind: input.kind,
            matchValue: input.matchValue
          }
        },
        create: {
          whatsAppAccountId: accountId,
          kind: input.kind,
          matchValue: input.matchValue,
          botProfileId: input.botProfileId,
          scopeId: input.scopeId,
          enabled: input.enabled,
          priority: input.priority
        },
        update: {
          botProfileId: input.botProfileId,
          scopeId: input.scopeId,
          enabled: input.enabled,
          priority: input.priority
        }
      });
    }
    this.appendLauncherLog(`[operator-console] Saved WhatsApp account route for ${accountId}.`);
    return { routes: await this.routeStates(accountId) };
  }

  async deleteAccountRoute(whatsAppAccountId: string, routeId: string): Promise<{ routes: WhatsAppAccountRouteState[] }> {
    const accountId = whatsAppAccountId.trim();
    if (!accountId) {
      throw new Error('WhatsApp account ID is required.');
    }
    await this.db.whatsAppAccountRoute.deleteMany({
      where: {
        id: routeId,
        whatsAppAccountId: accountId
      }
    });
    this.appendLauncherLog(`[operator-console] Deleted WhatsApp account route ${routeId} for ${accountId}.`);
    return { routes: await this.routeStates(accountId) };
  }

  async restoreMissingRuntimeBindingEnvFiles(): Promise<number> {
    const bindings = await this.db.runtimeBinding.findMany({
      where: { envFile: { not: null } },
      include: {
        whatsAppSession: {
          select: {
            id: true,
            authStrategy: true,
            localAuthPath: true
          }
        }
      }
    });
    let restored = 0;
    for (const binding of bindings) {
      if (!binding.envFile || binding.envFile === DEFAULT_BOT_ENV_FILE) {
        continue;
      }
      const envPath = this.envPathForFile(binding.envFile);
      if (existsSync(envPath)) {
        continue;
      }
      const dbConfig = await this.botProfileConfig(binding.botProfileId);
      const fallbackSettings = defaultProfileSettings();
      const appPort = binding.appPort ?? positiveIntegerValue(dbConfig?.APP_PORT, 3000);
      const appBaseUrl = binding.appBaseUrl ?? stringValue(dbConfig?.APP_BASE_URL, `http://host.docker.internal:${appPort}`);
      const settings = {
        enableWhatsappRuntime: parseDbBoolean(dbConfig?.ENABLE_WHATSAPP_RUNTIME, fallbackSettings.enableWhatsappRuntime),
        startOnOperatorConsoleBoot: parseDbBoolean(dbConfig?.[START_ON_OPERATOR_CONSOLE_BOOT_KEY], fallbackSettings.startOnOperatorConsoleBoot),
        waPrimaryTransportProvider: normalizePrimaryTransportProvider(dbConfig?.WA_PRIMARY_TRANSPORT_PROVIDER),
        waLinkMethod: dbConfig?.WA_LINK_METHOD === 'pairing_code' ? 'pairing_code' as const : 'qr' as const,
        waPairingPhoneNumber: stringValue(dbConfig?.WA_PAIRING_PHONE_NUMBER, fallbackSettings.waPairingPhoneNumber),
        waPairingCodeShowNotification: parseDbBoolean(dbConfig?.WA_PAIRING_CODE_SHOW_NOTIFICATION, fallbackSettings.waPairingCodeShowNotification),
        waPairingCodeIntervalMs: positiveIntegerValue(dbConfig?.WA_PAIRING_CODE_INTERVAL_MS, fallbackSettings.waPairingCodeIntervalMs)
      };
      writeEnvFile(
        envPath,
        this.readEnvText(DEFAULT_BOT_ENV_FILE),
        {
          BOT_ENV_FILE: binding.envFile,
          ...this.sharedRuntimeInfraEnv({
            ...this.readEnvMap(DEFAULT_BOT_ENV_FILE),
            ...(typeof dbConfig?.DATABASE_URL === 'string' ? { DATABASE_URL: dbConfig.DATABASE_URL } : {}),
            ...(typeof dbConfig?.REDIS_URL === 'string' ? { REDIS_URL: dbConfig.REDIS_URL } : {})
          }),
          WHATSAPP_SESSION_ID: binding.whatsAppSessionId,
          RUNTIME_BINDING_ID: binding.id,
          BOT_PROFILE_ID: binding.botProfileId,
          APP_PORT: String(appPort),
          APP_BASE_URL: appBaseUrl,
          WA_AUTH_STRATEGY: stringValue(dbConfig?.WA_AUTH_STRATEGY, binding.whatsAppSession.authStrategy || 'local'),
          WA_LOCAL_AUTH_PATH: stringValue(dbConfig?.WA_LOCAL_AUTH_PATH, binding.whatsAppSession.localAuthPath || whatsappSessionLocalAuthPath(binding.whatsAppSessionId)),
          WA_BAILEYS_AUTH_PATH: stringValue(dbConfig?.WA_BAILEYS_AUTH_PATH, whatsappSessionBaileysAuthPath(binding.whatsAppSessionId)),
          ...settingsToEnvUpdates(settings),
          [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: String(settings.startOnOperatorConsoleBoot)
        },
        [...EDITABLE_ENV_KEYS, START_ON_OPERATOR_CONSOLE_BOOT_KEY]
      );
      restored += 1;
      this.appendLauncherLog(`[operator-console] Restored runtime binding env file ${binding.envFile} from database.`);
    }
    return restored;
  }

  async startConfiguredProfilesOnBoot(): Promise<void> {
    for (const envFile of this.listEnvFiles()) {
      try {
        const env = this.envForFile(envFile);
        const envMap = this.readEnvMap(envFile);
        const metadata = this.metadataFor(envFile, env, envMap);
        const dbConfig = await this.botProfileConfig(metadata.botProfileId);
        const settings = this.profileSettings(envMap, metadata.envPath, dbConfig);
        if (!settings.startOnOperatorConsoleBoot) {
          this.appendProfileLog(envFile, 'Skipped operator-console boot start by instance policy.');
          continue;
        }
        await this.startBot(envFile);
      } catch (error) {
        this.appendProfileLog(envFile, `Operator-console boot start failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async remoteAccessSettings(): Promise<RemoteAccessSettingsState> {
    const envFile = selectedBotEnvFile(process.env);
    const envMap = this.readEnvMap(envFile);
    const startOnBoot = await this.operatorConsoleStartOnBoot();
    const effective = { ...remoteAccessViewFromConfig(this.config), startOnBoot };
    const saved = remoteAccessViewFromEnvMap(envMap, startOnBoot);
    return {
      envFile,
      envPath: this.envPathForFile(envFile),
      effective,
      saved,
      restartRequired: remoteAccessRestartRequired(effective, saved)
    };
  }

  async saveRemoteAccessSettings(rawSettings: unknown): Promise<RemoteAccessSettingsState> {
    const envFile = selectedBotEnvFile(process.env);
    const envMap = this.readEnvMap(envFile);
    const currentStartOnBoot = await this.operatorConsoleStartOnBoot();
    const current = remoteAccessViewFromEnvMap(envMap, currentStartOnBoot);
    const normalized = normalizeRemoteAccessSettings(rawSettings, envMap, currentStartOnBoot);
    if (normalized.settings.startOnBoot || current.startOnBoot !== normalized.settings.startOnBoot) {
      const result = this.setBootServiceEnabled({
        repoRoot: this.config.repoRoot,
        envFile,
        enabled: normalized.settings.startOnBoot
      });
      const action = normalized.settings.startOnBoot ? 'Enabled' : 'Disabled';
      this.appendLauncherLog(`[operator-console] ${action} machine boot service ${result.serviceName}.`);
      for (const warning of result.warnings) {
        this.appendLauncherLog(`[operator-console] ${warning}`);
      }
    }
    await this.settings.setBoolean(
      OPERATOR_CONSOLE_START_ON_BOOT_SETTING_KEY,
      normalized.settings.startOnBoot,
      'Enable the operator console Compose wrapper boot service.'
    );
    writeEnvFile(
      this.envPathForFile(envFile),
      this.readEnvText(envFile),
      remoteAccessSettingsToEnvUpdates(normalized),
      REMOTE_ACCESS_ENV_KEYS
    );
    this.appendLauncherLog(`[operator-console] Saved remote access settings to ${envFile}; restart required to apply bind/auth changes.`);
    return this.remoteAccessSettings();
  }

  async saveSettings(envFile: string, rawSettings: unknown): Promise<void> {
    this.assertKnownEnvFile(envFile);
    const settings = normalizeSettings(rawSettings);
    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    await this.upsertBotProfileConfig(metadata.botProfileId, metadata.whatsAppSessionId, metadata.runtimeBindingId, {
      ...settingsToEnvUpdates(settings),
      [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: settings.startOnOperatorConsoleBoot
    });
    writeEnvFile(
      this.envPathForFile(envFile),
      this.readEnvText(envFile),
      settingsToEnvUpdates(settings),
      EDITABLE_ENV_KEYS
    );
    this.appendProfileLog(envFile, 'Saved WhatsApp runtime settings.');
  }

  async saveProfileNames(envFile: string, rawInput: BotProfileNamesInput): Promise<BotProfileState> {
    this.assertKnownEnvFile(envFile);
    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    const hasSessionName = Object.hasOwn(rawInput, 'whatsAppSessionDisplayName');
    const hasRuntimeBindingName = Object.hasOwn(rawInput, 'runtimeBindingDisplayName');
    const hasProfileName = Object.hasOwn(rawInput, 'botProfileDisplayName');
    const whatsAppSessionDisplayName = optionalDisplayName(rawInput.whatsAppSessionDisplayName);
    const runtimeBindingDisplayName = optionalDisplayName(rawInput.runtimeBindingDisplayName);
    const botProfileDisplayName = optionalDisplayName(rawInput.botProfileDisplayName);

    if (hasSessionName) {
      await this.db.whatsAppSession.upsert({
        where: { id: metadata.whatsAppSessionId },
        create: {
          id: metadata.whatsAppSessionId,
          displayName: whatsAppSessionDisplayName ?? null,
          localAuthPath: envMap.WA_LOCAL_AUTH_PATH || whatsappSessionLocalAuthPath(metadata.whatsAppSessionId)
        },
        update: { displayName: whatsAppSessionDisplayName ?? null }
      });
    }
    if (hasRuntimeBindingName) {
      await this.db.runtimeBinding.upsert({
        where: { id: metadata.runtimeBindingId },
        create: {
          id: metadata.runtimeBindingId,
          whatsAppSessionId: metadata.whatsAppSessionId,
          botProfileId: metadata.botProfileId,
          displayName: runtimeBindingDisplayName ?? null,
          envFile: metadata.envFile,
          appPort: metadata.appPort,
          appBaseUrl: metadata.appBaseUrl
        },
        update: { displayName: runtimeBindingDisplayName ?? null }
      });
    }
    if (hasProfileName) {
      await this.db.botProfile.upsert({
        where: { id: metadata.botProfileId },
        create: { id: metadata.botProfileId, displayName: botProfileDisplayName ?? null },
        update: { displayName: botProfileDisplayName ?? null }
      });
    }
    this.appendProfileLog(envFile, 'Saved WhatsApp session/profile names.');
    return this.profileState(envFile);
  }

  async startBot(envFile: string, rawSettings?: unknown): Promise<void> {
    this.assertKnownEnvFile(envFile);
    if (rawSettings !== undefined) {
      await this.saveSettings(envFile, rawSettings);
    }
    const runtime = this.ensureRuntime(envFile);
    if (runtime.process) {
      this.appendProfileLog(envFile, 'Bot is already running.');
      return;
    }

    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    this.prepareLocalAuthPermissions(envFile, metadata, envMap);
    if (this.sessionLinkActive(metadata.whatsAppSessionId)) {
      const message = `WhatsApp session ${metadata.whatsAppSessionId} is currently being linked. Stop the WhatsApp linker before starting a bot runtime for this session.`;
      runtime.exit = {
        task: 'session-link-check',
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: message
      };
      this.appendProfileLog(envFile, message);
      return;
    }
    const sessionDuplicate = await this.findRunningBotForSession(metadata, envFile);
    if (sessionDuplicate) {
      runtime.exit = {
        task: 'session-runtime-check',
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: sessionDuplicate.message
      };
      this.appendProfileLog(envFile, sessionDuplicate.message);
      return;
    }
    const duplicate = await this.findExternalBot(metadata, true, envFile);
    if (duplicate) {
      runtime.exit = {
        task: 'duplicate-check',
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: duplicate.message
      };
      this.appendProfileLog(envFile, duplicate.message);
      return;
    }

    const childEnv = this.composeProcessEnv(envFile);
    const generation = runtime.generation + 1;
    runtime.generation = generation;
    runtime.exit = null;
    runtime.startedAt = new Date().toISOString();
    this.appendProfileLog(envFile, `Using ${metadata.composeInfraMode} Compose infrastructure mode.`);
    if (metadata.composeInfraMode === 'external') {
      this.appendProfileLog(envFile, 'Skipping local Docker infrastructure services; DATABASE_URL and REDIS_URL must point to reachable external services.');
      this.runMigrationThenBot(envFile, metadata, childEnv, generation);
      return;
    }
    this.runInfrastructureThenMigration(envFile, metadata, childEnv, generation);
  }

  async stopBot(envFile: string): Promise<void> {
    this.assertKnownEnvFile(envFile);
    const runtime = this.ensureRuntime(envFile);
    if (runtime.process) {
      this.appendProfileLog(envFile, `Docker lifecycle command ${runtime.label ?? 'unknown'} is already running.`);
      return;
    }

    const generation = runtime.generation + 1;
    runtime.generation = generation;
    runtime.exit = null;
    this.runManagedProcess(
      envFile,
      'docker stop bot',
      this.composeCommand(envFile, ['stop', 'bot']),
      this.composeProcessEnv(envFile),
      generation,
      () => {
        const current = this.ensureRuntime(envFile);
        if (generation === current.generation) {
          current.startedAt = null;
        }
      }
    );
  }

  async restartBot(envFile: string): Promise<void> {
    this.assertKnownEnvFile(envFile);
    const runtime = this.ensureRuntime(envFile);
    if (runtime.process) {
      this.appendProfileLog(envFile, `Docker lifecycle command ${runtime.label ?? 'unknown'} is already running.`);
      return;
    }
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
    this.prepareLocalAuthPermissions(envFile, metadata, envMap);

    const generation = runtime.generation + 1;
    runtime.generation = generation;
    runtime.exit = null;
    runtime.startedAt = new Date().toISOString();
    this.runManagedProcess(
      envFile,
      'docker recreate bot',
      this.composeCommand(envFile, ['up', '-d', '--force-recreate', 'bot']),
      this.composeProcessEnv(envFile),
      generation
    );
  }

  async runningRuntimeForSession(whatsAppSessionId: string): Promise<{ envFile: string; runtimeBindingId: string; botProfileId: string } | null> {
    return (await this.runningRuntimesForSession(whatsAppSessionId))[0] ?? null;
  }

  async runningRuntimesForSession(whatsAppSessionId: string): Promise<Array<{ envFile: string; runtimeBindingId: string; botProfileId: string }>> {
    const runtimes: Array<{ envFile: string; runtimeBindingId: string; botProfileId: string }> = [];
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      if (metadata.whatsAppSessionId !== whatsAppSessionId) {
        continue;
      }
      const runtime = this.managed.get(envFile);
      if (runtime?.process) {
        runtimes.push({ envFile, runtimeBindingId: metadata.runtimeBindingId, botProfileId: metadata.botProfileId });
        continue;
      }
      const target = await this.findRespondingHealthTarget(metadata);
      if (target) {
        runtimes.push({ envFile, runtimeBindingId: metadata.runtimeBindingId, botProfileId: metadata.botProfileId });
      }
    }
    return runtimes;
  }

  envFilesForWhatsAppSession(whatsAppSessionId: string): string[] {
    const envFiles: string[] = [];
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      if (metadata.whatsAppSessionId === whatsAppSessionId) {
        envFiles.push(envFile);
      }
    }
    return envFiles;
  }

  async deleteSessionBindings(whatsAppSessionId: string): Promise<{ whatsAppSessionId: string; deletedBindings: number; deletedEnvFiles: string[] }> {
    const envFiles = this.envFilesForWhatsAppSession(whatsAppSessionId);
    const states = await Promise.all(envFiles.map((envFile) => this.profileState(envFile)));
    const running = states.find((state) => state.bot.running || this.managed.get(state.envFile)?.process);
    if (running) {
      throw new Error(`Stop runtime binding ${running.runtimeBindingId} before deleting WhatsApp session ${whatsAppSessionId}.`);
    }
    const deletedEnvFiles: string[] = [];
    for (const state of states) {
      if (state.envFile === DEFAULT_BOT_ENV_FILE) {
        await this.detachDefaultProfileFromSession(state);
        continue;
      }
      await this.deleteProfile(state.envFile);
      deletedEnvFiles.push(state.envFile);
    }
    const removedBindings = await this.db.runtimeBinding.deleteMany({ where: { whatsAppSessionId } });
    return {
      whatsAppSessionId,
      deletedBindings: states.length + removedBindings.count,
      deletedEnvFiles
    };
  }

  private async detachDefaultProfileFromSession(state: BotProfileState): Promise<void> {
    const settings = {
      enableWhatsappRuntime: false,
      startOnOperatorConsoleBoot: false,
      waPrimaryTransportProvider: state.settings.waPrimaryTransportProvider,
      waLinkMethod: state.settings.waLinkMethod,
      waPairingPhoneNumber: state.settings.waPairingPhoneNumber,
      waPairingCodeShowNotification: state.settings.waPairingCodeShowNotification,
      waPairingCodeIntervalMs: state.settings.waPairingCodeIntervalMs
    };
    const updates = {
      ...settingsToEnvUpdates(settings),
      [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: 'false'
    };
    await this.upsertProfileConfig(state.botProfileId, {
      ...settingsToEnvUpdates(settings),
      [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: false
    });
    await this.db.runtimeBinding.deleteMany({ where: { id: state.runtimeBindingId } });
    writeEnvFile(
      this.envPathForFile(DEFAULT_BOT_ENV_FILE),
      this.readEnvText(DEFAULT_BOT_ENV_FILE),
      updates,
      [...EDITABLE_ENV_KEYS, START_ON_OPERATOR_CONSOLE_BOOT_KEY]
    );
    this.managed.delete(DEFAULT_BOT_ENV_FILE);
    this.appendProfileLog(DEFAULT_BOT_ENV_FILE, `Detached default runtime binding ${state.runtimeBindingId} from WhatsApp session ${state.whatsAppSessionId}.`);
  }

  async deleteProfile(envFile: string, rawInput?: unknown): Promise<{ envFile: string; botProfileId: string; deleted: true }> {
    this.assertKnownEnvFile(envFile);
    if (envFile === DEFAULT_BOT_ENV_FILE) {
      throw new Error('The default .env bot profile cannot be deleted. Delete a named bot profile instead.');
    }
    const state = await this.profileState(envFile);
    const runtime = this.ensureRuntime(envFile);
    if (state.bot.running || runtime.process) {
      const input = isRecord(rawInput) ? rawInput : {};
      if (input.stopRunningRuntime !== true) {
        throw new Error('Stop the bot profile before deleting it.');
      }
      await this.stopBot(envFile);
      await this.waitForRuntimeStopped(envFile, state.runtimeBindingId);
    }
    await this.db.runtimeBinding.deleteMany({
      where: { id: state.runtimeBindingId }
    });
    const envPath = this.envPathForFile(envFile);
    if (existsSync(envPath)) {
      unlinkSync(envPath);
    }
    this.managed.delete(envFile);
    this.appendLauncherLog(`[operator-console] Deleted runtime binding ${state.runtimeBindingId} (${envFile}).`);
    return { envFile, botProfileId: state.botProfileId, deleted: true };
  }

  private async waitForRuntimeStopped(envFile: string, runtimeBindingId: string): Promise<void> {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const state = await this.profileState(envFile);
      const runtime = this.managed.get(envFile);
      if (!state.bot.running && !runtime?.process) {
        return;
      }
      await sleep(500);
    }
    throw new Error(`Timed out stopping bot runtime ${runtimeBindingId}.`);
  }

  async shutdown(): Promise<void> {
    const children: ChildProcess[] = [];
    for (const [envFile, runtime] of this.managed) {
      if (runtime.process) {
        children.push(runtime.process);
        this.appendProfileLog(envFile, `Waiting for ${runtime.label ?? 'Docker Compose'} command ${runtime.process.pid} before shutdown.`);
      }
    }
    await Promise.all(children.map((child) => this.waitForProcessExit(child, 5000)));
  }

  appendLauncherLog(message: string): void {
    this.pushBounded(this.launcherLogs, normalizeLogLine(message));
  }

  private async assertUniqueProfileConfig(input: CreateBotProfileInput): Promise<void> {
    const requestedAuthPath = input.waLocalAuthPath ?? whatsappSessionLocalAuthPath(input.whatsAppSessionId);
    const requestedAppBaseUrl = input.appBaseUrl ?? `http://host.docker.internal:${input.appPort}`;
    const requestedBindingId = input.runtimeBindingId ?? input.botProfileId;
    const requestedProjectName = composeProjectName(safeFileComponent(requestedBindingId));
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      if (metadata.runtimeBindingId === requestedBindingId) {
        throw new Error(`Runtime binding ID ${requestedBindingId} already exists in ${envFile}.`);
      }
      if (metadata.appPort === input.appPort) {
        throw new Error(`APP_PORT ${input.appPort} is already used by ${metadata.runtimeBindingId} (${envFile}).`);
      }
      if (metadata.appBaseUrl === requestedAppBaseUrl) {
        throw new Error(`APP_BASE_URL ${requestedAppBaseUrl} is already used by ${metadata.runtimeBindingId} (${envFile}).`);
      }
      const authPath = envMap.WA_LOCAL_AUTH_PATH || whatsappSessionLocalAuthPath(metadata.whatsAppSessionId);
      if (authPath === requestedAuthPath && metadata.whatsAppSessionId !== input.whatsAppSessionId) {
        throw new Error(`WA_LOCAL_AUTH_PATH ${requestedAuthPath} is already used by WhatsApp session ${metadata.whatsAppSessionId} (${envFile}).`);
      }
      if (composeProjectName(metadata.safeBindingId) === requestedProjectName) {
        throw new Error(`Compose project ${requestedProjectName} is already used by ${metadata.runtimeBindingId} (${envFile}).`);
      }
    }
    if (await this.portHasRespondingRuntime(input.appPort)) {
      throw new Error(`APP_PORT ${input.appPort} already has a responding bot runtime on the host. Stop the stale runtime or choose another port.`);
    }
  }

  private async uniqueBotProfileId(baseId: string): Promise<string> {
    const base = safeFileComponent(baseId).toLowerCase();
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const id = attempt === 0 ? base : `${base}-${attempt + 1}`;
      const existing = await this.db.botProfile.findUnique({ where: { id }, select: { id: true } });
      if (!existing) {
        return id;
      }
    }
    throw new Error(`Unable to allocate a unique bot profile ID for ${base}.`);
  }

  private async uniqueRuntimeBindingId(baseId: string): Promise<string> {
    const base = safeFileComponent(baseId).toLowerCase();
    const envFiles = new Set(this.listEnvFiles());
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const id = attempt === 0 ? base : `${base}-${attempt + 1}`;
      const existing = await this.db.runtimeBinding.findUnique({ where: { id }, select: { id: true } });
      if (!existing && !envFiles.has(`.env.${safeFileComponent(id)}`)) {
        return id;
      }
    }
    throw new Error(`Unable to allocate a unique bot ID for ${base}.`);
  }

  private async nextAvailablePort(startPort = 3200): Promise<number> {
    const used = new Set<number>();
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      used.add(metadata.appPort);
    }
    const bindings = await this.db.runtimeBinding.findMany({
      where: { appPort: { not: null } },
      select: { appPort: true }
    });
    for (const binding of bindings) {
      if (binding.appPort) {
        used.add(binding.appPort);
      }
    }
    for (let port = startPort; port <= 65535; port += 1) {
      if (!used.has(port)) {
        if (await this.portHasRespondingRuntime(port)) {
          used.add(port);
          continue;
        }
        return port;
      }
    }
    throw new Error('No available app port was found for the new bot.');
  }

  private async portHasRespondingRuntime(port: number): Promise<boolean> {
    for (const host of runtimePortProbeHosts()) {
      try {
        if (await this.healthResponding({ host, port })) {
          return true;
        }
      } catch {
        // Port probes are best-effort; failed host views should not mask a later responding view.
      }
    }
    return false;
  }

  private async createNormalizedProfile(input: CreateBotProfileInput): Promise<void> {
    const runtimeBindingId = input.runtimeBindingId ?? input.botProfileId;
    const existingProfile = await this.db.botProfile.findUnique({
      where: { id: input.botProfileId },
      select: { id: true }
    });
    if (!existingProfile) {
      throw new Error(`Reusable bot profile ${input.botProfileId} does not exist. Create it before attaching it to a WhatsApp session.`);
    }
    if (!input.envFile?.startsWith('.env.')) {
      throw new Error('New bot env files must use the .env.<name> format.');
    }
    if (this.listEnvFiles().includes(input.envFile)) {
      throw new Error(`${input.envFile} already exists.`);
    }
    await this.assertUniqueProfileConfig(input);
    const updates = {
      BOT_ENV_FILE: input.envFile,
      ...this.sharedRuntimeInfraEnv(this.readEnvMap(DEFAULT_BOT_ENV_FILE)),
      WHATSAPP_SESSION_ID: input.whatsAppSessionId,
      RUNTIME_BINDING_ID: runtimeBindingId,
      BOT_PROFILE_ID: input.botProfileId,
      APP_PORT: String(input.appPort),
      APP_BASE_URL: input.appBaseUrl ?? `http://host.docker.internal:${input.appPort}`,
      WA_AUTH_STRATEGY: 'local',
      WA_LOCAL_AUTH_PATH: input.waLocalAuthPath ?? whatsappSessionLocalAuthPath(input.whatsAppSessionId),
      WA_BAILEYS_AUTH_PATH: whatsappSessionBaileysAuthPath(input.whatsAppSessionId),
      ...settingsToEnvUpdates(input.settings)
    };
    await this.upsertBotProfileConfig(input.botProfileId, input.whatsAppSessionId, runtimeBindingId, {
      BOT_ENV_FILE: input.envFile,
      ...this.sharedRuntimeInfraEnv(this.readEnvMap(DEFAULT_BOT_ENV_FILE)),
      WHATSAPP_SESSION_ID: input.whatsAppSessionId,
      RUNTIME_BINDING_ID: runtimeBindingId,
      BOT_PROFILE_ID: input.botProfileId,
      APP_PORT: String(input.appPort),
      APP_BASE_URL: input.appBaseUrl ?? `http://host.docker.internal:${input.appPort}`,
      WA_AUTH_STRATEGY: 'local',
      WA_LOCAL_AUTH_PATH: input.waLocalAuthPath ?? whatsappSessionLocalAuthPath(input.whatsAppSessionId),
      WA_BAILEYS_AUTH_PATH: whatsappSessionBaileysAuthPath(input.whatsAppSessionId),
      ...settingsToEnvUpdates(input.settings),
      [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: input.settings.startOnOperatorConsoleBoot
    });
    if (input.whatsAppSessionDisplayName !== undefined) {
      await this.db.whatsAppSession.update({
        where: { id: input.whatsAppSessionId },
        data: { displayName: input.whatsAppSessionDisplayName }
      });
    }
    if (input.botProfileDisplayName !== undefined) {
      await this.db.botProfile.update({
        where: { id: input.botProfileId },
        data: { displayName: input.botProfileDisplayName }
      });
    }
    if (input.runtimeBindingDisplayName !== undefined) {
      await this.db.runtimeBinding.update({
        where: { id: runtimeBindingId },
        data: { displayName: input.runtimeBindingDisplayName }
      });
    }
    writeEnvFile(this.envPathForFile(input.envFile), this.readEnvText(DEFAULT_BOT_ENV_FILE), updates, EDITABLE_ENV_KEYS);
    this.appendProfileLog(input.envFile, `Created bot config ${input.envFile}.`);
  }

  private runInfrastructureThenMigration(
    envFile: string,
    metadata: BotProfileMetadata,
    childEnv: NodeJS.ProcessEnv,
    generation: number
  ): void {
    this.appendProfileLog(envFile, `Starting Docker infrastructure services: ${this.infrastructureServices.join(', ')}.`);
    this.runManagedProcess(
      envFile,
      'docker infrastructure',
      this.composeCommand(envFile, ['up', '-d', ...this.infrastructureServices]),
      childEnv,
      generation,
      async (dockerCode) => {
        const currentRuntime = this.ensureRuntime(envFile);
        if (generation !== currentRuntime.generation) {
          currentRuntime.startedAt = null;
          return;
        }
        if (dockerCode !== 0) {
          currentRuntime.startedAt = null;
          return;
        }
        this.runMigrationThenBot(envFile, metadata, childEnv, generation);
      }
    );
  }

  private runMigrationThenBot(
    envFile: string,
    metadata: BotProfileMetadata,
    childEnv: NodeJS.ProcessEnv,
    generation: number
  ): void {
    this.appendProfileLog(envFile, 'Applying database migrations before starting the bot.');
    this.runManagedProcess(
      envFile,
      'migration',
      this.composeCommand(envFile, ['--profile', 'tools', 'run', '--rm', 'migrate']),
      childEnv,
      generation,
      async (code) => {
        const runtime = this.ensureRuntime(envFile);
        if (generation !== runtime.generation) {
          runtime.startedAt = null;
          return;
        }
        if (code !== 0) {
          runtime.startedAt = null;
          return;
        }
        this.appendProfileLog(envFile, 'Database migrations applied.');
        const duplicateAfterMigration = await this.findExternalBot(metadata, true, envFile);
        if (duplicateAfterMigration) {
          runtime.startedAt = null;
          runtime.exit = {
            task: 'duplicate-check',
            code: null,
            signal: null,
            exitedAt: new Date().toISOString(),
            reason: duplicateAfterMigration.message
          };
          this.appendProfileLog(envFile, duplicateAfterMigration.message);
          return;
        }
        this.runManagedProcess(envFile, 'docker up bot', this.composeCommand(envFile, ['up', '-d', 'bot']), childEnv, generation);
      }
    );
  }

  private runManagedProcess(
    envFile: string,
    label: string,
    commandSpec: CommandSpec,
    childEnv: NodeJS.ProcessEnv,
    generation: number,
    onExit?: ((code: number | null, signal: NodeJS.Signals | null, generation: number) => Promise<void> | void) | undefined
  ): void {
    const runtime = this.ensureRuntime(envFile);
    const child = this.spawnProcess(commandSpec.command, commandSpec.args, {
      cwd: this.config.repoRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    });
    runtime.process = child;
    runtime.label = label;
    this.appendProfileLog(envFile, `Running ${label}: ${commandSpec.display} (pid ${child.pid}).`);

    child.stdout?.on('data', (chunk) => this.appendProfileLog(envFile, chunk.toString()));
    child.stderr?.on('data', (chunk) => this.appendProfileLog(envFile, chunk.toString()));
    child.on('error', (error) => {
      this.appendProfileLog(envFile, `${label} failed to start: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      runtime.exit = { task: label, code, signal, exitedAt: new Date().toISOString() };
      this.appendProfileLog(envFile, `${label} exited with code=${code ?? 'null'} signal=${signal ?? 'null'}.`);
      if (runtime.process === child) {
        runtime.process = null;
        runtime.label = null;
      }
      const exitResult = onExit?.(code, signal, generation);
      if (exitResult && typeof exitResult.catch === 'function') {
        exitResult.catch((error: unknown) => this.appendProfileLog(envFile, error instanceof Error ? error.message : String(error)));
      }
    });
  }

  private async findExternalBot(
    metadata: BotProfileMetadata,
    _cleanStalePid: boolean,
    _envFile: string
  ): Promise<ExternalBotState | null> {
    const target = await this.findRespondingHealthTarget(metadata);
    if (target) {
      return {
        source: 'health',
        pid: null,
        port: target.port,
        message: `Bot appears to already be running at ${target.label} (/health responded). Not starting another bot.`
      };
    }
    return null;
  }

  private async findRunningBotForSession(metadata: BotProfileMetadata, envFile: string): Promise<ExternalBotState | null> {
    for (const candidateEnvFile of this.listEnvFiles()) {
      if (candidateEnvFile === envFile) {
        continue;
      }
      const candidateEnv = this.envForFile(candidateEnvFile);
      const candidateEnvMap = this.readEnvMap(candidateEnvFile);
      const candidate = this.metadataFor(candidateEnvFile, candidateEnv, candidateEnvMap);
      if (candidate.whatsAppSessionId !== metadata.whatsAppSessionId) {
        continue;
      }
      const runtime = this.managed.get(candidateEnvFile);
      if (runtime?.process) {
        return {
          source: 'health',
          pid: runtime.process.pid ?? null,
          port: candidate.appPort,
          message: `WhatsApp session ${metadata.whatsAppSessionId} already has profile ${candidate.botProfileId} running lifecycle command ${runtime.label ?? 'unknown'}. Wait for it to finish before starting another profile for the same WhatsApp session.`
        };
      }
      const target = await this.findRespondingHealthTarget(candidate);
      if (!target) {
        continue;
      }
      return {
        source: 'health',
        pid: null,
        port: target.port,
        message: `WhatsApp session ${metadata.whatsAppSessionId} already has running profile ${candidate.botProfileId} at ${target.label}. Stop it before starting another profile for the same WhatsApp session.`
      };
    }
    return null;
  }

  private async findRespondingHealthTarget(metadata: BotProfileMetadata): Promise<HealthProbeTarget | null> {
    for (const target of botHealthProbeTargets(metadata)) {
      try {
        if (await this.healthResponding({ host: target.host, port: target.port })) {
          return target;
        }
      } catch {
        // Health probes are best-effort; failed targets fall through to the next address.
      }
    }
    return null;
  }

  private waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const timeout = setTimeout(() => resolve(false), timeoutMs);
      timeout.unref();
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve(true);
      });
    });
  }

  private ensureRuntime(envFile: string): ManagedRuntime {
    let runtime = this.managed.get(envFile);
    if (!runtime) {
      runtime = { process: null, label: null, startedAt: null, exit: null, generation: 0, logs: [] };
      this.managed.set(envFile, runtime);
    }
    return runtime;
  }

  private profileLogs(envFile: string): string {
    return this.ensureRuntime(envFile).logs.join('');
  }

  private async operatorConsoleStartOnBoot(): Promise<boolean> {
    return this.settings.getBoolean(OPERATOR_CONSOLE_START_ON_BOOT_SETTING_KEY, true);
  }

  private appendProfileLog(envFile: string, message: string): void {
    const text = normalizeLogLine(message);
    const runtime = this.ensureRuntime(envFile);
    this.pushBounded(runtime.logs, text);
    this.appendDiskLog(envFile, text);
  }

  private appendDiskLog(envFile: string, text: string): void {
    try {
      const env = this.envForFile(envFile);
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, env, envMap);
      mkdirSync(path.dirname(metadata.logPath), { recursive: true });
      appendFileSync(metadata.logPath, text, 'utf8');
    } catch (error) {
      this.appendLauncherLog(`[operator-console] failed to write ${envFile} log: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private pushBounded(target: string[], text: string): void {
    target.push(text);
    while (target.length > this.config.logLimit) {
      target.shift();
    }
  }

  private assertKnownEnvFile(envFile: string): void {
    if (!this.listEnvFiles().includes(envFile)) {
      throw new Error(`Unknown bot env file: ${envFile}`);
    }
  }

  private envForFile(envFile: string): NodeJS.ProcessEnv {
    return { ...process.env, BOT_ENV_FILE: envFile };
  }

  private envPathForFile(envFile: string): string {
    return path.resolve(this.config.repoRoot, envFile);
  }

  private composeCommand(envFile: string, args: string[]): CommandSpec {
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
    return dockerComposeCommand([...composeEnvFileArgs(envFile, metadata.safeBindingId, metadata.composeInfraMode), ...args]);
  }

  private composeProcessEnv(envFile: string): NodeJS.ProcessEnv {
    const envPath = this.envPathForFile(envFile);
    const envMap = existsSync(envPath) ? readEnvMap(envPath, this.config.exampleEnvPath) : {};
    const merged = { ...process.env, ...envMap, BOT_ENV_FILE: envFile };
    if (envFile === DEFAULT_BOT_ENV_FILE) {
      return merged;
    }
    return {
      ...merged,
      ...this.sharedRuntimeInfraEnv(merged)
    };
  }

  private prepareLocalAuthPermissions(envFile: string, metadata: BotProfileMetadata, envMap: Record<string, string>): void {
    const authStrategy = envMap.WA_AUTH_STRATEGY === 'remote' ? 'remote' : 'local';
    if (authStrategy !== 'local') {
      return;
    }
    const localAuthPath = envMap.WA_LOCAL_AUTH_PATH || whatsappSessionLocalAuthPath(metadata.whatsAppSessionId);
    try {
      ensureLocalAuthPathWritable(localAuthPath, metadata.whatsAppSessionId);
    } catch (error) {
      this.appendProfileLog(envFile, `Unable to prepare WhatsApp Web LocalAuth directory ${localAuthPath}; continuing with whatsmeow-owned runtime startup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private readEnvText(envFile: string): string {
    return readEnvText(this.envPathForFile(envFile), this.config.exampleEnvPath);
  }

  private readEnvMap(envFile: string): Record<string, string> {
    return readEnvMap(this.envPathForFile(envFile), this.config.exampleEnvPath);
  }

  private metadataFor(envFile: string, env: NodeJS.ProcessEnv, envMap: Record<string, string>): BotProfileMetadata {
    return resolveProfileMetadata({
      repoRoot: this.config.repoRoot,
      env: { ...env, BOT_ENV_FILE: envFile },
      envMap: envFile === DEFAULT_BOT_ENV_FILE ? envMap : {
        ...envMap,
        COMPOSE_INFRA_MODE: SHARED_INFRA_COMPOSE_MODE
      }
    });
  }

  private sharedRuntimeInfraEnv(envMap: Record<string, string | undefined>): Record<string, string> {
    const infraAliases = sharedNetworkAliases(envMap);
    const defaultAliases = defaultSharedNetworkAliases(envMap);
    const defaultSharedDatabaseUrl = rewriteUrlHost(
      DEFAULT_LOCAL_DATABASE_URL,
      [LOCAL_POSTGRES_HOST],
      defaultAliases.postgres,
      DEFAULT_LOCAL_DATABASE_URL
    );
    const defaultSharedRedisUrl = rewriteUrlHost(
      DEFAULT_LOCAL_REDIS_URL,
      [LOCAL_REDIS_HOST],
      defaultAliases.redis,
      DEFAULT_LOCAL_REDIS_URL
    );
    const databaseUrl = sharedRuntimeValue(
      envMap.DATABASE_URL,
      process.env.DATABASE_URL,
      [DEFAULT_LOCAL_DATABASE_URL, defaultSharedDatabaseUrl]
    );
    const redisUrl = sharedRuntimeValue(
      envMap.REDIS_URL,
      process.env.REDIS_URL,
      [DEFAULT_LOCAL_REDIS_URL, defaultSharedRedisUrl]
    );
    const sharedEnv: Record<string, string> = {
      COMPOSE_INFRA_MODE: SHARED_INFRA_COMPOSE_MODE,
      WABP_BOT_NETWORK_ALIAS: infraAliases.bot,
      WABP_POSTGRES_NETWORK_ALIAS: infraAliases.postgres,
      WABP_REDIS_NETWORK_ALIAS: infraAliases.redis,
      DATABASE_URL: rewriteUrlHost(
        databaseUrl,
        [LOCAL_POSTGRES_HOST, LEGACY_SHARED_POSTGRES_HOST],
        infraAliases.postgres,
        DEFAULT_LOCAL_DATABASE_URL
      ),
      REDIS_URL: rewriteUrlHost(
        redisUrl,
        [LOCAL_REDIS_HOST, LEGACY_SHARED_REDIS_HOST],
        infraAliases.redis,
        DEFAULT_LOCAL_REDIS_URL
      )
    };
    for (const key of SHARED_RUNTIME_DEPLOYMENT_KEYS) {
      if (key === 'WABP_BOT_NETWORK_ALIAS' || key === 'WABP_POSTGRES_NETWORK_ALIAS' || key === 'WABP_REDIS_NETWORK_ALIAS') {
        continue;
      }
      const value = sharedRuntimeValue(envMap[key], process.env[key], sharedRuntimePlaceholderValue(key));
      if (value) {
        sharedEnv[key] = value;
      }
    }
    return sharedEnv;
  }

  private async sessionSummaries(profiles: BotProfileState[]): Promise<WhatsAppSessionSummary[]> {
    const sessionMap = new Map<string, WhatsAppSessionSummary>();
    const rows = await this.db.whatsAppSession.findMany({
      select: {
        id: true,
        displayName: true,
        wid: true,
        role: true,
        state: true,
        readyAt: true,
        account: {
          select: {
            id: true,
            displayName: true,
            wid: true
          }
        }
      },
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }]
    });
    for (const row of rows) {
      const profile = profiles.find((candidate) => candidate.whatsAppSessionId === row.id);
      sessionMap.set(row.id, {
        whatsAppSessionId: row.id,
        whatsAppAccountId: row.account?.id ?? profile?.whatsAppAccountId ?? null,
        whatsAppAccountDisplayName: row.account?.displayName ?? profile?.whatsAppAccountDisplayName ?? null,
        whatsAppAccountWid: row.account?.wid ?? profile?.whatsAppAccountWid ?? null,
        whatsAppSessionRole: row.role ?? profile?.whatsAppSessionRole ?? null,
        whatsAppSessionDisplayName: row.displayName ?? profile?.whatsAppSessionDisplayName ?? null,
        whatsAppSessionWid: row.wid ?? profile?.whatsAppSessionWid ?? null,
        whatsAppSessionState: row.state ?? profile?.whatsAppSessionState ?? null,
        whatsAppSessionLastReadyAt: latestTimestamp(dateString(row.readyAt), profile?.whatsAppSessionLastReadyAt ?? null)
      });
    }
    return [...sessionMap.values()].sort((left, right) =>
      (left.whatsAppSessionDisplayName ?? left.whatsAppSessionId).localeCompare(right.whatsAppSessionDisplayName ?? right.whatsAppSessionId)
    );
  }

  private async routeStates(whatsAppAccountId: string): Promise<WhatsAppAccountRouteState[]> {
    const routes = await this.db.whatsAppAccountRoute.findMany({
      where: { whatsAppAccountId },
      include: {
        botProfile: { select: { displayName: true } },
        scope: { select: { name: true } }
      },
      orderBy: [
        { priority: 'asc' },
        { createdAt: 'asc' },
        { id: 'asc' }
      ]
    });
    return routes.map((route) => ({
      id: route.id,
      whatsAppAccountId: route.whatsAppAccountId,
      kind: route.kind,
      matchValue: route.matchValue,
      botProfileId: route.botProfileId,
      botProfileDisplayName: route.botProfile.displayName,
      scopeId: route.scopeId,
      scopeName: route.scope?.name ?? null,
      enabled: route.enabled,
      priority: route.priority,
      createdAt: route.createdAt.toISOString(),
      updatedAt: route.updatedAt.toISOString()
    }));
  }

  private async normalizeAccountRouteInput(whatsAppAccountId: string, rawInput: unknown): Promise<{
    id?: string | undefined;
    kind: WhatsAppAccountRouteKind;
    matchValue: string;
    botProfileId: string;
    scopeId: string | null;
    enabled: boolean;
    priority: number;
  }> {
    const input = isRecord(rawInput) ? rawInput : {};
    const account = await this.db.whatsAppAccount.findUnique({
      where: { id: whatsAppAccountId },
      select: { id: true }
    });
    if (!account) {
      throw Object.assign(new Error(`Unknown WhatsApp account ${whatsAppAccountId}.`), { statusCode: 404 });
    }
    const kind = normalizeRouteKind(input.kind);
    const matchValue = normalizeRouteMatchValue(kind, input.matchValue);
    const botProfileId = String(input.botProfileId || '').trim();
    if (!botProfileId) {
      throw new Error('Route bot preset is required.');
    }
    const profile = await this.db.botProfile.findUnique({
      where: { id: botProfileId },
      select: { id: true }
    });
    if (!profile) {
      throw new Error(`Unknown bot preset ${botProfileId}.`);
    }
    const scopeId = String(input.scopeId || '').trim() || null;
    if (scopeId) {
      const scope = await this.db.scope.findUnique({
        where: { id: scopeId },
        select: { botProfileId: true }
      });
      if (!scope) {
        throw new Error(`Unknown scope ${scopeId}.`);
      }
      if (scope.botProfileId !== botProfileId) {
        throw new Error(`Scope ${scopeId} belongs to bot preset ${scope.botProfileId}, not ${botProfileId}.`);
      }
    }
    return {
      id: String(input.id || '').trim() || undefined,
      kind,
      matchValue,
      botProfileId,
      scopeId,
      enabled: input.enabled !== false,
      priority: Number.isInteger(input.priority) ? Number(input.priority) : positiveIntegerValue(input.priority, 100)
    };
  }

  private async profileTemplateSummaries(): Promise<BotProfileTemplateSummary[]> {
    const rows = await this.db.botProfile.findMany({
      select: { id: true, displayName: true, _count: { select: { runtimeBindings: true } } },
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }]
    });
    return rows.map((row) => ({
      botProfileId: row.id,
      botProfileDisplayName: row.displayName,
      bindingCount: row._count.runtimeBindings
    }));
  }

  private async profileNames(whatsAppSessionId: string, runtimeBindingId: string, botProfileId: string): Promise<{
    whatsAppAccountId: string | null;
    whatsAppAccountDisplayName: string | null;
    whatsAppAccountWid: string | null;
    whatsAppSessionRole: string | null;
    whatsAppSessionDisplayName: string | null;
    whatsAppSessionWid: string | null;
    whatsAppSessionState: string | null;
    whatsAppSessionLastReadyAt: string | null;
    runtimeBindingDisplayName: string | null;
    botProfileDisplayName: string | null;
  }> {
    const [session, profile, runtimeBinding] = await Promise.all([
      this.db.whatsAppSession.findUnique({
        where: { id: whatsAppSessionId },
        select: {
          displayName: true,
          wid: true,
          role: true,
          state: true,
          readyAt: true,
          account: {
            select: {
              id: true,
              displayName: true,
              wid: true
            }
          }
        }
      }),
      this.db.botProfile.findUnique({ where: { id: botProfileId }, select: { displayName: true } }),
      this.db.runtimeBinding.findUnique({ where: { id: runtimeBindingId }, select: { displayName: true } })
    ]);
    return {
      whatsAppAccountId: session?.account?.id ?? null,
      whatsAppAccountDisplayName: session?.account?.displayName ?? null,
      whatsAppAccountWid: session?.account?.wid ?? null,
      whatsAppSessionRole: session?.role ?? null,
      whatsAppSessionDisplayName: session?.displayName ?? null,
      whatsAppSessionWid: session?.wid ?? null,
      whatsAppSessionState: session?.state ?? null,
      whatsAppSessionLastReadyAt: dateString(session?.readyAt),
      runtimeBindingDisplayName: runtimeBinding?.displayName ?? null,
      botProfileDisplayName: profile?.displayName ?? null
    };
  }

  private async botProfileConfig(botProfileId: string): Promise<Record<string, unknown> | undefined> {
    const row = await this.db.botProfileConfig.findUnique({
      where: { botProfileId },
      select: { configJson: true }
    });
    return isRecord(row?.configJson) ? row.configJson : undefined;
  }

  private async profileTemplateConfig(
    botProfileId: string,
    botProfileDisplayName: string | null
  ): Promise<BotProfileTemplateConfig> {
    const dbConfig = await this.botProfileConfig(botProfileId);
    return {
      botProfileDisplayName,
      settings: this.profileSettingsFromConfig(dbConfig)
    };
  }

  private profileSettingsFromConfig(dbConfig: Record<string, unknown> | undefined): Omit<BotProfileSettings, 'envExists'> {
    const fallback = defaultProfileSettings();
    if (!dbConfig) {
      return fallback;
    }
    return {
      enableWhatsappRuntime: parseDbBoolean(dbConfig.ENABLE_WHATSAPP_RUNTIME, fallback.enableWhatsappRuntime),
      startOnOperatorConsoleBoot: parseDbBoolean(
        dbConfig[START_ON_OPERATOR_CONSOLE_BOOT_KEY],
        fallback.startOnOperatorConsoleBoot
      ),
      waPrimaryTransportProvider: normalizePrimaryTransportProvider(dbConfig.WA_PRIMARY_TRANSPORT_PROVIDER),
      waLinkMethod: dbConfig.WA_LINK_METHOD === 'pairing_code' ? 'pairing_code' : 'qr',
      waPairingPhoneNumber: stringValue(dbConfig.WA_PAIRING_PHONE_NUMBER, fallback.waPairingPhoneNumber),
      waPairingCodeShowNotification: parseDbBoolean(
        dbConfig.WA_PAIRING_CODE_SHOW_NOTIFICATION,
        fallback.waPairingCodeShowNotification
      ),
      waPairingCodeIntervalMs: positiveIntegerValue(dbConfig.WA_PAIRING_CODE_INTERVAL_MS, fallback.waPairingCodeIntervalMs)
    };
  }

  private profileSettings(
    envMap: Record<string, string>,
    envPath: string,
    dbConfig: Record<string, unknown> | undefined
  ): BotProfileSettings {
    const fallback = loadProfileSettings(envMap, envPath);
    if (!dbConfig) {
      return fallback;
    }
    return {
      enableWhatsappRuntime: parseDbBoolean(dbConfig.ENABLE_WHATSAPP_RUNTIME, fallback.enableWhatsappRuntime),
      startOnOperatorConsoleBoot: parseDbBoolean(
        dbConfig[START_ON_OPERATOR_CONSOLE_BOOT_KEY],
        fallback.startOnOperatorConsoleBoot
      ),
      waPrimaryTransportProvider: normalizePrimaryTransportProvider(dbConfig.WA_PRIMARY_TRANSPORT_PROVIDER),
      waLinkMethod: dbConfig.WA_LINK_METHOD === 'qr' ? 'qr' : fallback.waLinkMethod,
      waPairingPhoneNumber: stringValue(dbConfig.WA_PAIRING_PHONE_NUMBER, fallback.waPairingPhoneNumber),
      waPairingCodeShowNotification: parseDbBoolean(
        dbConfig.WA_PAIRING_CODE_SHOW_NOTIFICATION,
        fallback.waPairingCodeShowNotification
      ),
      waPairingCodeIntervalMs: positiveIntegerValue(dbConfig.WA_PAIRING_CODE_INTERVAL_MS, fallback.waPairingCodeIntervalMs),
      envExists: fallback.envExists
    };
  }

  private whatsappSessionState(
    metadata: BotProfileMetadata,
    envMap: Record<string, string>,
    dbConfig: Record<string, unknown> | undefined
  ): WhatsappSessionState {
    const authStrategy = dbConfig?.WA_AUTH_STRATEGY === 'remote' || envMap.WA_AUTH_STRATEGY === 'remote' ? 'remote' : 'local';
    if (authStrategy === 'remote') {
      return {
        authStrategy,
        whatsAppSessionId: metadata.whatsAppSessionId,
        runtimeBindingId: metadata.runtimeBindingId,
        botProfileId: metadata.botProfileId,
        clientId: metadata.whatsAppSessionId,
        storageScope: 'remote',
        localAuthPath: null,
        recommendedLocalAuthPath: null,
        relinkRequired: false,
        message: 'WhatsApp Web feature-provider RemoteAuth is keyed by WhatsApp session id. Whatsmeow device state is stored separately in SQL.'
      };
    }

    const recommendedLocalAuthPath = whatsappSessionLocalAuthPath(metadata.whatsAppSessionId);
    const localAuthPath = stringValue(dbConfig?.WA_LOCAL_AUTH_PATH, envMap.WA_LOCAL_AUTH_PATH || recommendedLocalAuthPath);
    const storageScope = localAuthPath === recommendedLocalAuthPath ? 'session' : 'custom';

    return {
      authStrategy,
      whatsAppSessionId: metadata.whatsAppSessionId,
      runtimeBindingId: metadata.runtimeBindingId,
      botProfileId: metadata.botProfileId,
      clientId: metadata.whatsAppSessionId,
      storageScope,
      localAuthPath,
      recommendedLocalAuthPath,
      relinkRequired: false,
      message: storageScope === 'custom'
        ? 'This runtime uses a custom WhatsApp Web LocalAuth path. Whatsmeow device state is stored separately in SQL.'
        : 'Whatsmeow device state is stored in SQL. The WhatsApp Web LocalAuth path is keyed by WhatsApp session id.'
    };
  }

  private async upsertBotProfileConfig(
    botProfileId: string,
    whatsAppSessionId: string,
    runtimeBindingId: string,
    updates: Record<string, unknown>
  ): Promise<void> {
    const localAuthPath = String(updates.WA_LOCAL_AUTH_PATH ?? whatsappSessionLocalAuthPath(whatsAppSessionId));
    await this.db.whatsAppSession.upsert({
      where: { id: whatsAppSessionId },
      create: {
        id: whatsAppSessionId,
        localAuthPath
      },
      update: {
        localAuthPath
      }
    });
    await this.db.botProfile.upsert({
      where: { id: botProfileId },
      create: { id: botProfileId },
      update: {}
    });
    await this.db.runtimeBinding.upsert({
      where: { id: runtimeBindingId },
      create: {
        id: runtimeBindingId,
        whatsAppSessionId,
        botProfileId,
        envFile: String(updates.BOT_ENV_FILE ?? `.env.${safeFileComponent(runtimeBindingId)}`),
        appPort: Number(updates.APP_PORT ?? 3000),
        appBaseUrl: String(updates.APP_BASE_URL ?? `http://host.docker.internal:${Number(updates.APP_PORT ?? 3000)}`)
      },
      update: {
        whatsAppSessionId,
        botProfileId,
        ...(updates.BOT_ENV_FILE !== undefined ? { envFile: String(updates.BOT_ENV_FILE) } : {}),
        ...(updates.APP_PORT !== undefined ? { appPort: Number(updates.APP_PORT) } : {}),
        ...(updates.APP_BASE_URL !== undefined ? { appBaseUrl: String(updates.APP_BASE_URL) } : {})
      }
    });
    const existing = await this.botProfileConfig(botProfileId);
    const configJson = {
      ...(existing ?? {}),
      ...updates
    } as Prisma.InputJsonObject;
    await this.db.botProfileConfig.upsert({
      where: { botProfileId },
      create: {
        botProfileId,
        configJson,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      },
      update: {
        configJson,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }
    });
  }

  private async upsertProfileConfig(botProfileId: string, updates: Record<string, unknown>): Promise<void> {
    await this.db.botProfile.upsert({
      where: { id: botProfileId },
      create: { id: botProfileId },
      update: {}
    });
    const existing = await this.botProfileConfig(botProfileId);
    const configJson = {
      ...(existing ?? {}),
      ...updates
    } as Prisma.InputJsonObject;
    await this.db.botProfileConfig.upsert({
      where: { botProfileId },
      create: {
        botProfileId,
        configJson,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      },
      update: {
        configJson,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }
    });
  }
}

function normalizeLogLine(message: string): string {
  return message.endsWith('\n') ? message : `${message}\n`;
}

function parseDbBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function stringValue(value: unknown, fallback: string): string {
  return value === undefined || value === null ? fallback : String(value);
}

function dateString(value: Date | string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : String(value);
}

function latestTimestamp(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return right > left ? right : left;
}

function positiveIntegerValue(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizePrimaryTransportProvider(value: unknown): string {
  const providerId = normalizeTransportProviderId(value);
  if (!isPrimaryEligibleTransportProviderId(providerId)) {
    throw new Error(`Unsupported primary WhatsApp transport provider: ${providerId}.`);
  }
  return providerId;
}

function normalizeRouteKind(value: unknown): WhatsAppAccountRouteKind {
  const kind = String(value || '').trim().toUpperCase();
  if (kind === WhatsAppAccountRouteKind.CHAT) {
    return WhatsAppAccountRouteKind.CHAT;
  }
  if (kind === WhatsAppAccountRouteKind.COMMAND_PREFIX) {
    return WhatsAppAccountRouteKind.COMMAND_PREFIX;
  }
  return WhatsAppAccountRouteKind.DEFAULT;
}

function normalizeRouteMatchValue(kind: WhatsAppAccountRouteKind, value: unknown): string {
  const matchValue = String(value || '').trim();
  if (kind === WhatsAppAccountRouteKind.DEFAULT) {
    return '';
  }
  if (!matchValue) {
    throw new Error(kind === WhatsAppAccountRouteKind.CHAT ? 'Route chat ID is required.' : 'Route command prefix is required.');
  }
  if (kind === WhatsAppAccountRouteKind.COMMAND_PREFIX && !matchValue.startsWith('/')) {
    throw new Error('Command-prefix routes must start with /.');
  }
  return matchValue;
}

function sharedNetworkAliases(envMap: Record<string, string | undefined>): { bot: string; postgres: string; redis: string } {
  const defaults = defaultSharedNetworkAliases(envMap);
  return {
    bot: configuredAliasOrDefault(
      envMap.WABP_BOT_NETWORK_ALIAS,
      process.env.WABP_BOT_NETWORK_ALIAS,
      LEGACY_SHARED_BOT_HOST,
      defaults.bot
    ),
    postgres: configuredAliasOrDefault(
      envMap.WABP_POSTGRES_NETWORK_ALIAS,
      process.env.WABP_POSTGRES_NETWORK_ALIAS,
      LEGACY_SHARED_POSTGRES_HOST,
      defaults.postgres
    ),
    redis: configuredAliasOrDefault(
      envMap.WABP_REDIS_NETWORK_ALIAS,
      process.env.WABP_REDIS_NETWORK_ALIAS,
      LEGACY_SHARED_REDIS_HOST,
      defaults.redis
    )
  };
}

function defaultSharedNetworkAliases(envMap: Record<string, string | undefined>): { bot: string; postgres: string; redis: string } {
  const projectName = sharedAliasProjectName(envMap);
  return {
    bot: `wabp-${projectName}-bot`,
    postgres: `wabp-${projectName}-postgres`,
    redis: `wabp-${projectName}-redis`
  };
}

function sharedAliasProjectName(envMap: Record<string, string | undefined>): string {
  return safeNetworkAliasComponent(
    envMap.COMPOSE_PROJECT_NAME?.trim()
    || process.env.COMPOSE_PROJECT_NAME?.trim()
    || DEFAULT_COMPOSE_PROJECT_NAME
  );
}

function configuredAliasOrDefault(
  configuredValue: string | undefined,
  liveValue: string | undefined,
  legacyValue: string,
  defaultValue: string
): string {
  const value = sharedRuntimeValue(configuredValue, liveValue, [legacyValue, defaultValue]);
  return value && value !== legacyValue ? value : defaultValue;
}

function safeNetworkAliasComponent(value: string): string {
  return String(value || DEFAULT_COMPOSE_PROJECT_NAME)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || DEFAULT_COMPOSE_PROJECT_NAME;
}

function rewriteUrlHost(rawValue: string, sourceHosts: readonly string[], targetHost: string, fallbackValue: string): string {
  const value = rawValue.trim() || fallbackValue;
  try {
    const url = new URL(value);
    if (sourceHosts.includes(url.hostname)) {
      url.hostname = targetHost;
    }
    return url.toString();
  } catch {
    return value;
  }
}

function normalizeCreateProfileTemplateInput(input: unknown): CreateBotProfileTemplateInput {
  if (!input || typeof input !== 'object') {
    throw new Error('Create reusable profile input must be an object.');
  }
  const value = input as Record<string, unknown>;
  const botProfileId = String(value.botProfileId || '').trim();
  if (!botProfileId) {
    throw new Error('Reusable bot profile ID is required.');
  }
  const botProfileDisplayName = optionalDisplayName(value.botProfileDisplayName);
  const settings = Object.hasOwn(value, 'settings') ? normalizeSettings(value.settings) : undefined;
  return {
    botProfileId,
    ...(botProfileDisplayName !== undefined ? { botProfileDisplayName } : {}),
    ...(settings ? { settings } : {})
  };
}

function defaultProfileSettings(): Omit<BotProfileSettings, 'envExists'> {
  return {
    enableWhatsappRuntime: true,
    startOnOperatorConsoleBoot: false,
    waPrimaryTransportProvider: DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID,
    waLinkMethod: 'qr',
    waPairingPhoneNumber: '',
    waPairingCodeShowNotification: true,
    waPairingCodeIntervalMs: 180000
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function isRuntimeProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isHttpStatus(error: unknown, statusCode: number): boolean {
  return isRecord(error) && error.statusCode === statusCode;
}

function isBotRuntimeConnectionStatus(value: unknown): value is BotRuntimeConnectionStatus {
  if (!isRecord(value)) {
    return false;
  }
  return value.ok === true &&
    ['whatsmeow', 'hybrid', 'mock'].includes(String(value.runtime)) &&
    isTransportStatusSnapshot(value.transport) &&
    typeof value.whatsAppSessionId === 'string' &&
    typeof value.botProfileId === 'string' &&
    typeof value.runtimeBindingId === 'string' &&
    typeof value.whatsappEnabled === 'boolean' &&
    typeof value.whatsappReady === 'boolean' &&
    ['starting', 'ready', 'disconnected', 'failed', 'mock'].includes(String(value.state)) &&
    (value.qrCode === undefined || isRuntimeQrCodeStatus(value.qrCode));
}

function isTransportStatusSnapshot(value: unknown): boolean {
  return isRecord(value) &&
    ['mock', 'whatsmeow', 'hybrid'].includes(String(value.mode)) &&
    (value.activeProviderId === undefined || isRuntimeProviderId(value.activeProviderId)) &&
    typeof value.fallbackActive === 'boolean' &&
    (value.fallbackReason === undefined || typeof value.fallbackReason === 'string') &&
    Array.isArray(value.components) &&
    value.components.length > 0 &&
    value.components.every(isTransportProviderStatus);
}

function isTransportProviderStatus(value: unknown): boolean {
  return isRecord(value) &&
    isRuntimeProviderId(value.providerId) &&
    ['primary', 'fallback', 'feature', 'mock'].includes(String(value.role)) &&
    typeof value.ready === 'boolean' &&
    typeof value.connected === 'boolean' &&
    ['ready', 'starting', 'idle', 'unavailable', 'disconnected', 'mock'].includes(String(value.state)) &&
    (value.userWid === undefined || typeof value.userWid === 'string') &&
    (value.message === undefined || typeof value.message === 'string');
}

function isRuntimeQrCodeStatus(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.value === 'string' &&
    typeof value.receivedAt === 'string' &&
    Array.isArray(value.matrix) &&
    value.matrix.every((row) => typeof row === 'string' && /^[01]+$/.test(row));
}

export function botHealthProbeTargets(metadata: BotProfileMetadata): HealthProbeTarget[] {
  const targets: HealthProbeTarget[] = [];
  const addTarget = (target: HealthProbeTarget): void => {
    if (!target.host || !target.port) {
      return;
    }
    if (targets.some((existing) => existing.host === target.host && existing.port === target.port)) {
      return;
    }
    targets.push(target);
  };

  try {
    const appBaseUrl = new URL(metadata.appBaseUrl);
    addTarget({
      host: normalizeHealthHost(appBaseUrl.hostname),
      port: Number(appBaseUrl.port || (appBaseUrl.protocol === 'https:' ? 443 : 80)),
      label: metadata.appBaseUrl
    });
  } catch {
    // Ignore invalid APP_BASE_URL here; config validation owns operator-facing errors.
  }

  addTarget({
    host: 'bot',
    port: metadata.appPort,
    label: `http://bot:${metadata.appPort}`
  });
  addTarget({
    host: '127.0.0.1',
    port: metadata.appPort,
    label: `http://127.0.0.1:${metadata.appPort}`
  });

  return targets;
}

function normalizeHealthHost(host: string): string {
  return host === 'localhost' ? '127.0.0.1' : host;
}

function runtimePortProbeHosts(): string[] {
  return ['host.docker.internal', '127.0.0.1', 'localhost'];
}

function readEnvSecretFile(filePath?: string | undefined): string {
  const trimmedPath = filePath?.trim();
  if (!trimmedPath) {
    return '';
  }
  try {
    return readFileSync(trimmedPath, 'utf8').trim();
  } catch {
    return '';
  }
}

function sharedRuntimeValue(
  configuredValue: string | undefined,
  liveValue: string | undefined,
  placeholderValue: string | readonly string[]
): string {
  const configured = configuredValue?.trim() ?? '';
  const live = liveValue?.trim() ?? '';
  const placeholders = Array.isArray(placeholderValue) ? placeholderValue : [placeholderValue];
  if (live && (!configured || placeholders.includes(configured))) {
    return live;
  }
  return configured || live;
}

function sharedRuntimePlaceholderValue(key: typeof SHARED_RUNTIME_DEPLOYMENT_KEYS[number]): string {
  switch (key) {
    case 'PIWIGO_WABP_CONFIG_DIR':
      return '/absolute/path/to/piwigo/local/config';
    default:
      return '';
  }
}
