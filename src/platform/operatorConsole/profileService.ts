import { appendFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { ConfigRestartRequirement, type Prisma, type PrismaClient } from '@prisma/client';
import type {
  BotProfileMetadata,
  BotProfileSettings,
  BotProfileState,
  BotProfileDetail,
  BotAccountSummary,
  BotProfileTemplateConfig,
  BotProfileTemplateSummary,
  BotRuntimeState,
  BotRuntimeConnectionStatus,
  BotProfileNamesInput,
  OperatorConsoleConfig,
  CreateBotProfileInput,
  CreateBotProfileTemplateInput,
  ExternalBotState,
  LauncherState,
  ManagedExitState,
  RemoteAccessSettingsState,
  RuntimeBridgeStatus,
  WhatsappConnectionState,
  WhatsappSessionState
} from './types';
import {
  accountLocalAuthPath,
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
import { setOperatorConsoleBootServiceEnabled } from './bootService';
import { BotSettingsService, OPERATOR_CONSOLE_START_ON_BOOT_SETTING_KEY } from '../settings';

const START_ON_OPERATOR_CONSOLE_BOOT_KEY = 'START_ON_OPERATOR_CONSOLE_BOOT';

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
}

interface HealthProbeTarget {
  host: string;
  port: number;
  label: string;
}

interface RuntimeBridgeTarget {
  envFile: string;
  botAccountId: string;
  botBindingId: string;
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
  private accountLinkActive: (botAccountId: string) => boolean = () => false;

  constructor(private readonly config: OperatorConsoleConfig, deps: OperatorConsoleProfileServiceDeps = {}) {
    this.setBootServiceEnabled = deps.setBootServiceEnabled ?? setOperatorConsoleBootServiceEnabled;
    this.db = deps.db ?? prisma;
    this.settings = new BotSettingsService(this.db);
    this.healthResponding = deps.healthResponding ?? isAppHealthResponding;
  }

  setAccountLinkActiveChecker(checker: (botAccountId: string) => boolean): void {
    this.accountLinkActive = checker;
  }

  async launcherState(): Promise<LauncherState> {
    const profiles = await Promise.all(this.listEnvFiles().map((envFile) => this.profileState(envFile)));
    const [accounts, profileTemplates] = await Promise.all([
      this.accountSummaries(profiles),
      this.profileTemplateSummaries()
    ]);
    const selected = selectedBotEnvFile(process.env);
    const selectedProfile = profiles.find((instance) => instance.envFile === selected) ?? profiles[0];
    return {
      selectedEnvFile: selectedProfile?.envFile ?? DEFAULT_BOT_ENV_FILE,
      ...(selectedProfile ? { selectedProfile } : {}),
      profiles,
      accounts,
      profileTemplates,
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

  async runtimeBridgeStatus(envFile = selectedBotEnvFile(process.env)): Promise<RuntimeBridgeStatus> {
    const target = this.runtimeBridgeTarget(envFile);
    const tokenConfigured = Boolean(target.token);
    const url = new URL(target.appBaseUrl);
    const healthReachable = await this.healthResponding({
      host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname,
      port: Number(url.port || 80)
    });
    return {
      envFile: target.envFile,
      botAccountId: target.botAccountId,
      botBindingId: target.botBindingId,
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

  async whatsappConnectionStatus(envFile = selectedBotEnvFile(process.env)): Promise<WhatsappConnectionState> {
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
      botAccountId: target.botAccountId,
      botBindingId: target.botBindingId,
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

  runtimeBridgeTarget(envFile = selectedBotEnvFile(process.env)): RuntimeBridgeTarget {
    this.assertKnownEnvFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
    return {
      envFile,
      botAccountId: metadata.botAccountId,
      botBindingId: metadata.botBindingId,
      botProfileId: metadata.botProfileId,
      appBaseUrl: metadata.appBaseUrl,
      token: envMap.BOT_INTERNAL_ADMIN_TOKEN || process.env.BOT_INTERNAL_ADMIN_TOKEN || ''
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
    if (payload.botAccountId !== target.botAccountId) {
      throw new Error(`Bot runtime account mismatch: expected ${target.botAccountId}, got ${payload.botAccountId}.`);
    }
    if (payload.botBindingId !== target.botBindingId) {
      throw new Error(`Bot runtime binding mismatch: expected ${target.botBindingId}, got ${payload.botBindingId}.`);
    }
    if (payload.botProfileId !== target.botProfileId) {
      throw new Error(`Bot runtime status mismatch: expected ${target.botProfileId}, got ${payload.botProfileId}.`);
    }
    return payload;
  }

  listEnvFiles(): string[] {
    return listBotEnvFiles(this.config.repoRoot);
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
      this.profileNames(metadata.botAccountId, metadata.botBindingId, metadata.botProfileId)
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
        (left.botAccountDisplayName ?? left.botAccountId).localeCompare(right.botAccountDisplayName ?? right.botAccountId) ||
        left.botBindingId.localeCompare(right.botBindingId)
      );
    const attachedAccountIds = new Set(attachedProfiles.map((state) => state.botAccountId));
    const availableAccounts = (await this.accountSummaries(allProfiles))
      .filter((account) => !attachedAccountIds.has(account.botAccountId));
    return {
      profile,
      config: await this.profileTemplateConfig(id, profile.botProfileDisplayName),
      attachedProfiles,
      availableAccounts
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
      throw new Error(`Stop account/profile binding ${running.botBindingId} before deleting reusable bot profile ${id}.`);
    }
    for (const state of states) {
      await this.deleteProfile(state.envFile);
    }
    const removedBindings = await this.db.botAccountProfileBinding.deleteMany({ where: { botProfileId: id } });
    await this.db.botProfile.delete({ where: { id } });
    const deletedBindings = states.length + removedBindings.count;
    this.appendLauncherLog(`[operator-console] Deleted reusable bot profile ${id} and ${deletedBindings} account/profile binding${deletedBindings === 1 ? '' : 's'}.`);
    return { botProfileId: id, deletedBindings, deleted: true };
  }

  async createAccount(rawInput: unknown): Promise<void> {
    const body = isRecord(rawInput) ? rawInput : {};
    const botAccountId = String(body.botAccountId || '').trim();
    if (!botAccountId) {
      throw new Error('Bot account ID is required.');
    }
    const botAccountDisplayName = optionalDisplayName(body.botAccountDisplayName);
    await this.db.botAccount.upsert({
      where: { id: botAccountId },
      create: { id: botAccountId, displayName: botAccountDisplayName ?? null },
      update: botAccountDisplayName !== undefined ? { displayName: botAccountDisplayName ?? null } : {}
    });
    this.appendLauncherLog(`[operator-console] Created bot account ${botAccountId}.`);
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
    this.assertKnownEnvFile(envFile);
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
    this.assertKnownEnvFile(envFile);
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
    await this.upsertBotProfileConfig(metadata.botProfileId, metadata.botAccountId, metadata.botBindingId, {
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
    const hasAccountName = Object.hasOwn(rawInput, 'botAccountDisplayName');
    const hasBindingName = Object.hasOwn(rawInput, 'botBindingDisplayName');
    const hasProfileName = Object.hasOwn(rawInput, 'botProfileDisplayName');
    const botAccountDisplayName = optionalDisplayName(rawInput.botAccountDisplayName);
    const botBindingDisplayName = optionalDisplayName(rawInput.botBindingDisplayName);
    const botProfileDisplayName = optionalDisplayName(rawInput.botProfileDisplayName);

    if (hasAccountName) {
      await this.db.botAccount.upsert({
        where: { id: metadata.botAccountId },
        create: { id: metadata.botAccountId, displayName: botAccountDisplayName ?? null },
        update: { displayName: botAccountDisplayName ?? null }
      });
    }
    if (hasBindingName) {
      await this.db.botAccountProfileBinding.upsert({
        where: { id: metadata.botBindingId },
        create: {
          id: metadata.botBindingId,
          botAccountId: metadata.botAccountId,
          botProfileId: metadata.botProfileId,
          displayName: botBindingDisplayName ?? null,
          envFile: metadata.envFile,
          appPort: metadata.appPort,
          appBaseUrl: metadata.appBaseUrl,
          localAuthPath: envMap.WA_LOCAL_AUTH_PATH || accountLocalAuthPath(metadata.botAccountId)
        },
        update: { displayName: botBindingDisplayName ?? null }
      });
    }
    if (hasProfileName) {
      await this.db.botProfile.upsert({
        where: { id: metadata.botProfileId },
        create: { id: metadata.botProfileId, displayName: botProfileDisplayName ?? null },
        update: { displayName: botProfileDisplayName ?? null }
      });
    }
    this.appendProfileLog(envFile, 'Saved bot account/profile names.');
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
    if (this.accountLinkActive(metadata.botAccountId)) {
      const message = `Bot account ${metadata.botAccountId} is currently being linked. Stop the WhatsApp linker before starting a bot runtime for this account.`;
      runtime.exit = {
        task: 'account-link-check',
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: message
      };
      this.appendProfileLog(envFile, message);
      return;
    }
    const accountDuplicate = await this.findRunningBotForAccount(metadata, envFile);
    if (accountDuplicate) {
      runtime.exit = {
        task: 'account-session-check',
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: accountDuplicate.message
      };
      this.appendProfileLog(envFile, accountDuplicate.message);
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

    const generation = runtime.generation + 1;
    runtime.generation = generation;
    runtime.exit = null;
    runtime.startedAt = new Date().toISOString();
    this.runManagedProcess(
      envFile,
      'docker restart bot',
      this.composeCommand(envFile, ['restart', 'bot']),
      this.composeProcessEnv(envFile),
      generation
    );
  }

  async runningRuntimeForAccount(botAccountId: string): Promise<{ envFile: string; botBindingId: string; botProfileId: string } | null> {
    return (await this.runningRuntimesForAccount(botAccountId))[0] ?? null;
  }

  async runningRuntimesForAccount(botAccountId: string): Promise<Array<{ envFile: string; botBindingId: string; botProfileId: string }>> {
    const runtimes: Array<{ envFile: string; botBindingId: string; botProfileId: string }> = [];
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      if (metadata.botAccountId !== botAccountId) {
        continue;
      }
      const runtime = this.managed.get(envFile);
      if (runtime?.process) {
        runtimes.push({ envFile, botBindingId: metadata.botBindingId, botProfileId: metadata.botProfileId });
        continue;
      }
      const target = await this.findRespondingHealthTarget(metadata);
      if (target) {
        runtimes.push({ envFile, botBindingId: metadata.botBindingId, botProfileId: metadata.botProfileId });
      }
    }
    return runtimes;
  }

  envFilesForBotAccount(botAccountId: string): string[] {
    const envFiles: string[] = [];
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      if (metadata.botAccountId === botAccountId) {
        envFiles.push(envFile);
      }
    }
    return envFiles;
  }

  async deleteAccountBindings(botAccountId: string): Promise<{ botAccountId: string; deletedBindings: number; deletedEnvFiles: string[] }> {
    const envFiles = this.envFilesForBotAccount(botAccountId);
    if (envFiles.includes(DEFAULT_BOT_ENV_FILE)) {
      throw new Error(`Bot account ${botAccountId} is attached to the default .env binding, which cannot be deleted.`);
    }
    const states = await Promise.all(envFiles.map((envFile) => this.profileState(envFile)));
    const running = states.find((state) => state.bot.running || this.managed.get(state.envFile)?.process);
    if (running) {
      throw new Error(`Stop account/profile binding ${running.botBindingId} before deleting bot account ${botAccountId}.`);
    }
    for (const state of states) {
      await this.deleteProfile(state.envFile);
    }
    const removedBindings = await this.db.botAccountProfileBinding.deleteMany({ where: { botAccountId } });
    return {
      botAccountId,
      deletedBindings: states.length + removedBindings.count,
      deletedEnvFiles: states.map((state) => state.envFile)
    };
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
      await this.waitForRuntimeStopped(envFile, state.botBindingId);
    }
    await this.db.botAccountProfileBinding.deleteMany({
      where: { id: state.botBindingId }
    });
    const envPath = this.envPathForFile(envFile);
    if (existsSync(envPath)) {
      unlinkSync(envPath);
    }
    this.managed.delete(envFile);
    this.appendLauncherLog(`[operator-console] Deleted account/profile binding ${state.botBindingId} (${envFile}).`);
    return { envFile, botProfileId: state.botProfileId, deleted: true };
  }

  private async waitForRuntimeStopped(envFile: string, botBindingId: string): Promise<void> {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const state = await this.profileState(envFile);
      const runtime = this.managed.get(envFile);
      if (!state.bot.running && !runtime?.process) {
        return;
      }
      await sleep(500);
    }
    throw new Error(`Timed out stopping bot runtime ${botBindingId}.`);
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

  private assertUniqueProfileConfig(input: CreateBotProfileInput): void {
    const requestedAuthPath = input.waLocalAuthPath ?? accountLocalAuthPath(input.botAccountId);
    const requestedAppBaseUrl = input.appBaseUrl ?? `http://host.docker.internal:${input.appPort}`;
    const requestedBindingId = input.botBindingId ?? input.botProfileId;
    const requestedProjectName = composeProjectName(safeFileComponent(requestedBindingId));
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      if (metadata.botBindingId === requestedBindingId) {
        throw new Error(`Bot binding ID ${requestedBindingId} already exists in ${envFile}.`);
      }
      if (metadata.appPort === input.appPort) {
        throw new Error(`APP_PORT ${input.appPort} is already used by ${metadata.botBindingId} (${envFile}).`);
      }
      if (metadata.appBaseUrl === requestedAppBaseUrl) {
        throw new Error(`APP_BASE_URL ${requestedAppBaseUrl} is already used by ${metadata.botBindingId} (${envFile}).`);
      }
      const authPath = envMap.WA_LOCAL_AUTH_PATH || accountLocalAuthPath(metadata.botAccountId);
      if (authPath === requestedAuthPath && metadata.botAccountId !== input.botAccountId) {
        throw new Error(`WA_LOCAL_AUTH_PATH ${requestedAuthPath} is already used by bot account ${metadata.botAccountId} (${envFile}).`);
      }
      if (composeProjectName(metadata.safeBindingId) === requestedProjectName) {
        throw new Error(`Compose project ${requestedProjectName} is already used by ${metadata.botBindingId} (${envFile}).`);
      }
    }
  }

  private async createNormalizedProfile(input: CreateBotProfileInput): Promise<void> {
    const botBindingId = input.botBindingId ?? input.botProfileId;
    const existingProfile = await this.db.botProfile.findUnique({
      where: { id: input.botProfileId },
      select: { id: true }
    });
    if (!existingProfile) {
      throw new Error(`Reusable bot profile ${input.botProfileId} does not exist. Create it before attaching it to an account.`);
    }
    if (!input.envFile?.startsWith('.env.')) {
      throw new Error('New bot env files must use the .env.<name> format.');
    }
    if (this.listEnvFiles().includes(input.envFile)) {
      throw new Error(`${input.envFile} already exists.`);
    }
    this.assertUniqueProfileConfig(input);
    const updates = {
      BOT_ENV_FILE: input.envFile,
      BOT_ACCOUNT_ID: input.botAccountId,
      BOT_BINDING_ID: botBindingId,
      BOT_PROFILE_ID: input.botProfileId,
      APP_PORT: String(input.appPort),
      APP_BASE_URL: input.appBaseUrl ?? `http://host.docker.internal:${input.appPort}`,
      WA_AUTH_STRATEGY: 'local',
      WA_LOCAL_AUTH_PATH: input.waLocalAuthPath ?? accountLocalAuthPath(input.botAccountId),
      ...settingsToEnvUpdates(input.settings)
    };
    await this.upsertBotProfileConfig(input.botProfileId, input.botAccountId, botBindingId, {
      BOT_ENV_FILE: input.envFile,
      BOT_ACCOUNT_ID: input.botAccountId,
      BOT_BINDING_ID: botBindingId,
      BOT_PROFILE_ID: input.botProfileId,
      APP_PORT: String(input.appPort),
      APP_BASE_URL: input.appBaseUrl ?? `http://host.docker.internal:${input.appPort}`,
      WA_AUTH_STRATEGY: 'local',
      WA_LOCAL_AUTH_PATH: input.waLocalAuthPath ?? accountLocalAuthPath(input.botAccountId),
      ...settingsToEnvUpdates(input.settings),
      [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: input.settings.startOnOperatorConsoleBoot
    });
    if (input.botAccountDisplayName !== undefined) {
      await this.db.botAccount.update({
        where: { id: input.botAccountId },
        data: { displayName: input.botAccountDisplayName }
      });
    }
    if (input.botProfileDisplayName !== undefined) {
      await this.db.botProfile.update({
        where: { id: input.botProfileId },
        data: { displayName: input.botProfileDisplayName }
      });
    }
    if (input.botBindingDisplayName !== undefined) {
      await this.db.botAccountProfileBinding.update({
        where: { id: botBindingId },
        data: { displayName: input.botBindingDisplayName }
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
    const child = spawn(commandSpec.command, commandSpec.args, {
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

  private async findRunningBotForAccount(metadata: BotProfileMetadata, envFile: string): Promise<ExternalBotState | null> {
    for (const candidateEnvFile of this.listEnvFiles()) {
      if (candidateEnvFile === envFile) {
        continue;
      }
      const candidateEnv = this.envForFile(candidateEnvFile);
      const candidateEnvMap = this.readEnvMap(candidateEnvFile);
      const candidate = this.metadataFor(candidateEnvFile, candidateEnv, candidateEnvMap);
      if (candidate.botAccountId !== metadata.botAccountId) {
        continue;
      }
      const runtime = this.managed.get(candidateEnvFile);
      if (runtime?.process) {
        return {
          source: 'health',
          pid: runtime.process.pid ?? null,
          port: candidate.appPort,
          message: `Bot account ${metadata.botAccountId} already has profile ${candidate.botProfileId} running lifecycle command ${runtime.label ?? 'unknown'}. Wait for it to finish before starting another profile for the same WhatsApp account.`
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
        message: `Bot account ${metadata.botAccountId} already has running profile ${candidate.botProfileId} at ${target.label}. Stop it before starting another profile for the same WhatsApp account.`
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
    return dockerComposeCommand([...composeEnvFileArgs(envFile, metadata.safeBindingId), ...args]);
  }

  private composeProcessEnv(envFile: string): NodeJS.ProcessEnv {
    return { ...process.env, BOT_ENV_FILE: envFile };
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
      envMap
    });
  }

  private async accountSummaries(profiles: BotProfileState[]): Promise<BotAccountSummary[]> {
    const accountMap = new Map<string, BotAccountSummary>();
    for (const profile of profiles) {
      accountMap.set(profile.botAccountId, {
        botAccountId: profile.botAccountId,
        botAccountDisplayName: profile.botAccountDisplayName,
        botAccountBoundWid: profile.botAccountBoundWid,
        botAccountFirstSeenAt: profile.botAccountFirstSeenAt,
        botAccountLastReadyAt: profile.botAccountLastReadyAt
      });
    }
    const botAccount = this.db.botAccount as unknown as {
      findMany?: (args: {
        select: { id: true; displayName: true; boundWid: true; firstSeenAt: true; lastReadyAt: true };
        orderBy: Array<{ displayName: 'asc' } | { id: 'asc' }>;
      }) => Promise<Array<{
        id: string;
        displayName: string | null;
        boundWid: string | null;
        firstSeenAt: Date | string | null;
        lastReadyAt: Date | string | null;
      }>>;
    };
    const rows = await (botAccount.findMany?.({
      select: { id: true, displayName: true, boundWid: true, firstSeenAt: true, lastReadyAt: true },
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }]
    }) ?? Promise.resolve([]));
    for (const row of rows) {
      const existing = accountMap.get(row.id);
      accountMap.set(row.id, {
        botAccountId: row.id,
        botAccountDisplayName: row.displayName ?? existing?.botAccountDisplayName ?? null,
        botAccountBoundWid: row.boundWid ?? existing?.botAccountBoundWid ?? null,
        botAccountFirstSeenAt: dateString(row.firstSeenAt) ?? existing?.botAccountFirstSeenAt ?? null,
        botAccountLastReadyAt: latestTimestamp(dateString(row.lastReadyAt), existing?.botAccountLastReadyAt ?? null)
      });
    }
    return [...accountMap.values()].sort((left, right) =>
      (left.botAccountDisplayName ?? left.botAccountId).localeCompare(right.botAccountDisplayName ?? right.botAccountId)
    );
  }

  private async profileTemplateSummaries(): Promise<BotProfileTemplateSummary[]> {
    const botProfile = this.db.botProfile as unknown as {
      findMany?: (args: {
        select: { id: true; displayName: true; _count: { select: { bindings: true } } };
        orderBy: Array<{ displayName: 'asc' } | { id: 'asc' }>;
      }) => Promise<Array<{ id: string; displayName: string | null; _count: { bindings: number } }>>;
    };
    const rows = await (botProfile.findMany?.({
      select: { id: true, displayName: true, _count: { select: { bindings: true } } },
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }]
    }) ?? Promise.resolve([]));
    return rows.map((row) => ({
      botProfileId: row.id,
      botProfileDisplayName: row.displayName,
      bindingCount: row._count.bindings
    }));
  }

  private async profileNames(botAccountId: string, botBindingId: string, botProfileId: string): Promise<{
    botAccountDisplayName: string | null;
    botAccountBoundWid: string | null;
    botAccountFirstSeenAt: string | null;
    botAccountLastReadyAt: string | null;
    botBindingDisplayName: string | null;
    botProfileDisplayName: string | null;
  }> {
    const botAccount = this.db.botAccount as unknown as {
      findUnique?: (args: { where: { id: string }; select: { displayName: true; boundWid: true; firstSeenAt: true; lastReadyAt: true } }) => Promise<{
        displayName: string | null;
        boundWid: string | null;
        firstSeenAt: Date | string | null;
        lastReadyAt: Date | string | null;
      } | null>;
    };
    const botProfile = this.db.botProfile as unknown as {
      findUnique?: (args: { where: { id: string }; select: { displayName: true } }) => Promise<{ displayName: string | null } | null>;
    };
    const binding = this.db.botAccountProfileBinding as unknown as {
      findUnique?: (args: { where: { id: string }; select: { displayName: true } }) => Promise<{ displayName: string | null } | null>;
    };
    const [account, profile, accountProfileBinding] = await Promise.all([
      botAccount.findUnique?.({ where: { id: botAccountId }, select: { displayName: true, boundWid: true, firstSeenAt: true, lastReadyAt: true } }) ?? null,
      botProfile.findUnique?.({ where: { id: botProfileId }, select: { displayName: true } }) ?? null,
      binding.findUnique?.({ where: { id: botBindingId }, select: { displayName: true } }) ?? null
    ]);
    return {
      botAccountDisplayName: account?.displayName ?? null,
      botAccountBoundWid: account?.boundWid ?? null,
      botAccountFirstSeenAt: dateString(account?.firstSeenAt),
      botAccountLastReadyAt: dateString(account?.lastReadyAt),
      botBindingDisplayName: accountProfileBinding?.displayName ?? null,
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
        owner: 'account',
        botAccountId: metadata.botAccountId,
        botBindingId: metadata.botBindingId,
        botProfileId: metadata.botProfileId,
        clientId: metadata.botAccountId,
        legacyProfileClientId: metadata.botProfileId,
        storageScope: 'remote',
        localAuthPath: null,
        recommendedLocalAuthPath: null,
        migrationRequired: false,
        relinkRequired: false,
        message: 'RemoteAuth sessions are keyed by bot account id.'
      };
    }

    const localAuthPath = stringValue(dbConfig?.WA_LOCAL_AUTH_PATH, envMap.WA_LOCAL_AUTH_PATH || '/app/data/wwebjs_auth');
    const recommendedLocalAuthPath = accountLocalAuthPath(metadata.botAccountId);
    const legacyProfilePath = `/app/data/wwebjs_auth/${metadata.safeProfileId}`;
    const sameAccountAndProfile = metadata.botAccountId === metadata.botProfileId;
    const storageScope = localAuthPath === recommendedLocalAuthPath ||
      (sameAccountAndProfile && (localAuthPath === '/app/data/wwebjs_auth' || localAuthPath === legacyProfilePath))
      ? 'account'
      : localAuthPath === legacyProfilePath ? 'profile' : 'custom';
    const migrationRequired = storageScope === 'profile';

    return {
      authStrategy,
      owner: 'account',
      botAccountId: metadata.botAccountId,
      botBindingId: metadata.botBindingId,
      botProfileId: metadata.botProfileId,
      clientId: metadata.botAccountId,
      legacyProfileClientId: metadata.botProfileId,
      storageScope,
      localAuthPath,
      recommendedLocalAuthPath,
      migrationRequired,
      relinkRequired: migrationRequired,
      message: migrationRequired
        ? 'This profile still points at a profile-scoped LocalAuth path. Move it to the account session path and relink intentionally.'
        : storageScope === 'custom'
          ? 'This profile uses a custom LocalAuth path. The WhatsApp session is still keyed by bot account id.'
          : 'WhatsApp session ownership is account-scoped.'
    };
  }

  private async upsertBotProfileConfig(
    botProfileId: string,
    botAccountId: string,
    botBindingId: string,
    updates: Record<string, unknown>
  ): Promise<void> {
    await this.db.botAccount.upsert({
      where: { id: botAccountId },
      create: { id: botAccountId },
      update: {}
    });
    await this.db.botProfile.upsert({
      where: { id: botProfileId },
      create: { id: botProfileId },
      update: {}
    });
    await this.db.botAccountProfileBinding.upsert({
      where: { id: botBindingId },
      create: {
        id: botBindingId,
        botAccountId,
        botProfileId,
        envFile: String(updates.BOT_ENV_FILE ?? `.env.${safeFileComponent(botBindingId)}`),
        appPort: Number(updates.APP_PORT ?? 3000),
        appBaseUrl: String(updates.APP_BASE_URL ?? `http://host.docker.internal:${Number(updates.APP_PORT ?? 3000)}`),
        localAuthPath: String(updates.WA_LOCAL_AUTH_PATH ?? accountLocalAuthPath(botAccountId))
      },
      update: {
        botAccountId,
        botProfileId,
        ...(updates.BOT_ENV_FILE !== undefined ? { envFile: String(updates.BOT_ENV_FILE) } : {}),
        ...(updates.APP_PORT !== undefined ? { appPort: Number(updates.APP_PORT) } : {}),
        ...(updates.APP_BASE_URL !== undefined ? { appBaseUrl: String(updates.APP_BASE_URL) } : {}),
        ...(updates.WA_LOCAL_AUTH_PATH !== undefined ? { localAuthPath: String(updates.WA_LOCAL_AUTH_PATH) } : {})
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
        restartRequirement: ConfigRestartRequirement.BOT_PROFILE_RESTART
      },
      update: {
        configJson,
        restartRequirement: ConfigRestartRequirement.BOT_PROFILE_RESTART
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
        restartRequirement: ConfigRestartRequirement.BOT_PROFILE_RESTART
      },
      update: {
        configJson,
        restartRequirement: ConfigRestartRequirement.BOT_PROFILE_RESTART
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

function isBotRuntimeConnectionStatus(value: unknown): value is BotRuntimeConnectionStatus {
  if (!isRecord(value)) {
    return false;
  }
  return value.ok === true &&
    (value.runtime === 'whatsapp-web.js' || value.runtime === 'mock') &&
    typeof value.botProfileId === 'string' &&
    typeof value.botBindingId === 'string' &&
    typeof value.whatsappEnabled === 'boolean' &&
    typeof value.whatsappReady === 'boolean' &&
    ['starting', 'ready', 'disconnected', 'failed', 'mock'].includes(String(value.state)) &&
    (value.qrCode === undefined || isRuntimeQrCodeStatus(value.qrCode));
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
