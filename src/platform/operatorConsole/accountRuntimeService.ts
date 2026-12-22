import { assertDisposable } from './deletionGuard';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { whatsAppSessionLoggedOutReason } from './whatsappLoggedOut';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { recordTemporaryStart, TEMPORARY_RUNTIME_KEY, temporaryRuntimeSchema, type TemporaryRuntime } from '../webCompatibility/runtime';
import {
  ConfigRestartRequirement,
  PluginInstallationStatus,
  Prisma,
  WhatsAppSessionState,
  type PrismaClient
} from '@prisma/client';
import type {
  AccountRuntimeMetadata,
  AccountRuntimeSettings,
  AccountRuntimeState,
  WhatsAppAccountSummary,
  WhatsAppSessionSummary,
  BotRuntimeState,
  BotRecoveryState,
  BotContainerStatus,
  BotLifecycleAction,
  BotLifecycleOperationState,
  BotRuntimeConnectionStatus,
  ContainerRuntimeState,
  AccountRuntimeNamesInput,
  OperatorConsoleConfig,
  CreateAccountRuntimeInput,
  ExternalBotState,
  LauncherState,
  ManagedExitState,
  RuntimeBridgeStatus,
  RuntimeContextBot,
  RuntimeContextState,
  WhatsappConnectionState,
  WhatsappSessionState
} from './types';
import { crewRoleOf, readCrews, type CrewDocument } from '../governance/crews/crewRegistry';
import {
  accountRuntimeNetworkAlias,
  whatsappSessionLocalAuthPath,
  DEFAULT_BOT_ENV_FILE,
  EDITABLE_ENV_KEYS,
  listBotEnvFiles,
  loadAccountRuntimeSettings,
  normalizeCreateAccountRuntimeInput,
  optionalDisplayName,
  normalizeSettings,
  readEnvMap,
  readEnvText,
  resolveAccountRuntimeMetadata,
  safeFileComponent,
  selectedBotEnvFile,
  SHARED_RUNTIME_DEPLOYMENT_KEYS,
  TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS,
  settingsToEnvUpdates,
  writeEnvFile
} from './envFile';
import { prisma } from '../db/prisma';
import {
  composeProjectName,
  composeEnvFileArgs,
  dockerComposeCommand,
  isAppHealthResponding,
  type CommandSpec
} from './processUtils';
import { ensureLocalAuthPathWritable } from './localAuthPermissions';
import {
  ensureWhatsAppAccountForPhone,
  formattedPhoneNumber,
  normalizePhoneNumber
} from '../whatsapp/accountService';
import { isWhatsAppConnectionProvider, WHATSAPP_CONNECTION_LABEL } from './whatsappConnection';
import {
  fetchRuntimeBridgeStatus,
  RuntimeBridgeClientError
} from './runtimeBridgeClient';
import { pluginRemovalStateSchema } from '../pluginRuntime/manager/pluginRemovalState';
import { bindingConfigDrift, bindingConfigDriftMessage, bindingConfigDriftSettingKey } from '../config/bindingConfigDrift';
import type { BindingConfigDriftFlag } from '../config/bindingConfigDriftRecord';
import {
  UnixLifecycleBrokerClient,
  type LifecycleBroker
} from './lifecycleBrokerClient';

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
const MANAGED_RUNTIME_LAUNCH_MODE_ENV = 'WABP_MANAGED_RUNTIME_LAUNCH_MODE';
const MANAGED_RUNTIME_HOST_ENV_PREFIX = 'WABP_RUNTIME_';
const RELEASE_MODE_ENV = 'WABP_RELEASE_MODE';
const RELEASE_SOURCE_COMMIT_ENV = 'WABP_RELEASE_SOURCE_COMMIT';
const RELEASE_MANIFEST_SHA256_ENV = 'WABP_RELEASE_IMAGE_MANIFEST_SHA256';
const COORDINATED_RELEASE_DIGEST_ENV = 'WABP_COORDINATED_RELEASE_DIGEST';
const APPLICATION_IMAGE_ENV = 'WABP_APPLICATION_IMAGE';
const OPERATOR_CONSOLE_IMAGE_ENV = 'WABP_OPERATOR_CONSOLE_IMAGE';
const RELEASE_ATTESTATION_ENV_KEYS = [
  MANAGED_RUNTIME_LAUNCH_MODE_ENV,
  RELEASE_MODE_ENV,
  RELEASE_SOURCE_COMMIT_ENV,
  RELEASE_MANIFEST_SHA256_ENV,
  COORDINATED_RELEASE_DIGEST_ENV
] as const;
const RELEASE_MANAGED_RUNTIME_ENV_KEYS = [
  ...RELEASE_ATTESTATION_ENV_KEYS,
  APPLICATION_IMAGE_ENV,
  OPERATOR_CONSOLE_IMAGE_ENV
] as const;
const DENIED_RELEASE_OVERRIDE_ENV_KEYS = [
  'COMPOSE_ENV_FILES',
  'COMPOSE_FILE',
  'COMPOSE_PATH_SEPARATOR',
  'COMPOSE_PROFILES',
  'DOCKER_CONTEXT',
  'DOCKER_DEFAULT_PLATFORM',
  'DOCKER_HOST'
] as const;
const RELEASE_CONTAINER_DEPENDENCY_ENV_KEYS = [
  'APP_BASE_URL',
  'DATABASE_URL',
  'REDIS_URL',
  'TOPOMARE_OPERATOR_CONSOLE_SESSION_URL'
] as const;
const FORBIDDEN_RELEASE_DEPENDENCY_HOSTS = new Set([
  'gateway.docker.internal',
  'host.containers.internal',
  'host.docker.internal',
  'host-gateway',
  'localhost'
]);
const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const REGISTRY_DIGEST_PATTERN = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/u;
const SOURCE_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
export const MANAGED_ACCOUNT_RUNTIME_PORT_START = 3220;

interface ManagedRuntime {
  process: ChildProcess | null;
  label: string | null;
  startedAt: string | null;
  exit: ManagedExitState | null;
  lifecycleAction: BotLifecycleAction | null;
  lifecycleFinalTask: string | null;
  lifecycleRequestedAt: string | null;
  generation: number;
  logs: string[];
}

export interface BotRuntimeRecycleOptions {
  /** Wait for the restarted process to answer its lightweight /health probe. */
  waitForHealth?: boolean | undefined;
  healthTimeoutMs?: number | undefined;
  healthPollIntervalMs?: number | undefined;
  composeStopTimeoutSeconds?: number | undefined;
}

interface OperatorConsoleAccountRuntimeServiceDeps {
  db?: PrismaClient | undefined;
  healthResponding?: typeof isAppHealthResponding | undefined;
  spawnProcess?: typeof spawn | undefined;
  lifecycleBroker?: LifecycleBroker | null | undefined;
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
  whatsAppAccountId: string;
  appBaseUrl: string;
  token: string;
}

interface RuntimeBridgeProbe {
  bridge: RuntimeBridgeStatus;
  runtimeStatus: BotRuntimeConnectionStatus | null;
  runtimeStatusError: WhatsappConnectionState['runtimeStatusError'];
}

interface ManagedRuntimeLaunchPlan {
  mode: 'development' | 'release';
  childEnv: NodeJS.ProcessEnv;
  infrastructureUpArgs: string[];
  migrationArgs: string[];
  botUpArgs: string[];
  recycleArgs: string[];
}

export class OperatorConsoleAccountRuntimeService {
  private readonly managed = new Map<string, ManagedRuntime>();
  private readonly launcherLogs: string[] = [];
  private readonly infrastructureServices = ['postgres', 'redis'];
  private readonly db: PrismaClient;
  private readonly healthResponding: typeof isAppHealthResponding;
  private readonly spawnProcess: typeof spawn;
  private readonly lifecycleBroker: LifecycleBroker | null;
  private sessionLinkActive: (whatsAppSessionId: string) => boolean = () => false;

  constructor(private readonly config: OperatorConsoleConfig, deps: OperatorConsoleAccountRuntimeServiceDeps = {}) {
    this.db = deps.db ?? prisma;
    this.healthResponding = deps.healthResponding ?? isAppHealthResponding;
    this.spawnProcess = deps.spawnProcess ?? spawn;
    this.lifecycleBroker = deps.lifecycleBroker === undefined
      ? UnixLifecycleBrokerClient.fromEnvironment(process.env)
      : deps.lifecycleBroker;
  }

  setSessionLinkActiveChecker(checker: (whatsAppSessionId: string) => boolean): void {
    this.sessionLinkActive = checker;
  }

  async launcherState(): Promise<LauncherState> {
    const runtimes = await Promise.all(this.listEnvFiles().map((envFile) => this.runtimeState(envFile)));
    const sessions = await this.sessionSummaries(runtimes);
    const accounts = await this.accountSummaries(runtimes);
    const selected = selectedBotEnvFile(process.env);
    const selectedRuntime = runtimes.find((instance) => instance.envFile === selected) ?? runtimes[0];
    return {
      selectedEnvFile: selectedRuntime?.envFile ?? DEFAULT_BOT_ENV_FILE,
      ...(selectedRuntime ? { selectedRuntime } : {}),
      accounts,
      runtimes,
      sessions,
      launcher: {
        host: this.config.host,
        port: this.config.port,
        publicOrigin: this.config.publicOrigin,
        remoteEnabled: this.config.remoteEnabled,
        requireAuth: this.config.requireAuth,
        lifecycleActionsAvailable: true,
        logs: this.launcherLogs.join('')
      }
    };
  }

  async createWhatsAppAccount(rawInput: unknown): Promise<LauncherState> {
    const body = isRecord(rawInput) ? rawInput : {};
    const phoneNumber = normalizePhoneNumber(body.phoneNumber);
    if (!phoneNumber) {
      throw new Error('The WhatsApp number is required.');
    }
    const displayName = optionalDisplayName(body.displayName);
    const account = await ensureWhatsAppAccountForPhone(
      this.db,
      phoneNumber,
      displayName
    );
    await this.ensureDefaultSessionForAccount(account.id, phoneNumber, displayName ?? formattedPhoneNumber(phoneNumber) ?? phoneNumber);
    this.appendLauncherLog(`[operator-console] Saved WhatsApp account ${formattedPhoneNumber(phoneNumber) ?? phoneNumber}.`);
    return this.launcherState();
  }

  async deleteWhatsAppAccount(whatsAppAccountId: string, rawInput: unknown): Promise<{ whatsAppAccountId: string; deleted: true; deletedEnvFiles: string[]; deletedSessionIds: string[] }> {
    const input = isRecord(rawInput) ? rawInput : {};
    if (input.confirm !== true) {
      throw new Error('Confirm is required to delete a WhatsApp account.');
    }
    const result = await this.db.$transaction(async (tx) => {
      const accountLifecycleLockKey = `account-plugin-lifecycle:${whatsAppAccountId}`;
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${accountLifecycleLockKey}, 8357291::bigint))`
      );
      const account = await tx.whatsAppAccount.findUnique({
        where: { id: whatsAppAccountId },
        include: {
          runtimeBinding: true,
          sessions: { select: { id: true } }
        }
      });
      if (!account) {
        throw Object.assign(new Error(`Unknown WhatsApp account ${whatsAppAccountId}.`), { statusCode: 404 });
      }
      if (account.retiredAt || await tx.bot?.findUnique({ where: { whatsAppAccountId }, select: { id: true } }))
        throw new Error('Assigned or retired accounts must be preserved. Replace the sender from Bots.');
      // Holding the parent prevents a new FK-backed profile or unit from appearing between the guard and the cascade.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "WhatsAppAccount" WHERE id = ${whatsAppAccountId} FOR UPDATE`);
      await this.assertWhatsAppAccountDeletionAllowed(tx, whatsAppAccountId);
      const sessionIdsForDeletion = uniqueStrings([
        ...stringArrayInput(input.whatsAppSessionIds),
        ...account.sessions.map((session) => session.id)
      ]);
      const deletedEnvFiles = new Set<string>();
      if (account.runtimeBinding?.envFile) {
        const state = await this.runtimeState(account.runtimeBinding.envFile);
        if (state.bot.running || this.managed.get(state.envFile)?.process) {
          if (input.stopRunningRuntime !== true) {
            throw new Error('Stop the bot before deleting this WhatsApp account.');
          }
          await this.stopBot(state.envFile);
          await this.waitForRuntimeStopped(state.envFile, state.runtimeBindingId);
        }
        if (state.envFile !== DEFAULT_BOT_ENV_FILE) {
          await this.deleteRuntime(state.envFile);
          deletedEnvFiles.add(state.envFile);
        } else {
          await this.detachDefaultRuntimeFromSession(state);
        }
      }
      for (const sessionId of sessionIdsForDeletion) {
        const cleanup = await this.deleteSessionBindings(sessionId);
        for (const envFile of cleanup.deletedEnvFiles) {
          deletedEnvFiles.add(envFile);
        }
      }
      if (sessionIdsForDeletion.length) {
        await tx.whatsAppSession.deleteMany({
          where: { id: { in: sessionIdsForDeletion } }
        });
      }
      await tx.whatsAppAccount.delete({ where: { id: whatsAppAccountId } });
      return {
        whatsAppAccountId,
        deleted: true as const,
        deletedEnvFiles: [...deletedEnvFiles],
        deletedSessionIds: sessionIdsForDeletion,
        label: account.displayName ?? account.phoneNumber ?? account.wid ?? whatsAppAccountId
      };
    }, { maxWait: 10_000, timeout: 180_000 });
    this.appendLauncherLog(`[operator-console] Deleted WhatsApp account ${result.label}.`);
    const { label: _label, ...response } = result;
    return response;
  }

  async checkAccountDeletion(whatsAppAccountId: string): Promise<void> {
    await this.assertWhatsAppAccountDeletionAllowed(this.db, whatsAppAccountId);
  }

  private async assertWhatsAppAccountDeletionAllowed(
    db: PrismaClient | Prisma.TransactionClient,
    whatsAppAccountId: string
  ): Promise<void> {
    await assertDisposable(db, { accountId: whatsAppAccountId });
    const [profile, unit] = await Promise.all([
      db.botProfile.findFirst({ where: { whatsAppAccountId, kind: { not: 'GLOBAL' } }, select: { name: true }, orderBy: { id: 'asc' } }),
      db.unit.findFirst({ where: { whatsAppAccountId, kind: { not: 'ACCOUNT' } }, select: { name: true }, orderBy: { id: 'asc' } })
    ]);
    if (profile || unit) {
      const owners = [profile && `Bot Profile “${profile.name}”`, unit && `group or community “${unit.name}”`].filter(Boolean).join(' and ');
      throw Object.assign(new Error(`This account still owns shared records, including ${owners}. Deleting it would also delete those records.`), { statusCode: 409 });
    }
    const [mfaReceipt, mfaRateWindow] = await Promise.all([
      db.topomareMfaWhatsappReceipt.findFirst({
        where: { whatsAppAccountId },
        select: { id: true }
      }),
      db.topomareMfaWhatsappRateWindow.findFirst({
        where: { whatsAppAccountId },
        select: { id: true }
      })
    ]);
    if (mfaReceipt || mfaRateWindow) {
      throw new Error(
        `WhatsApp account ${whatsAppAccountId} cannot be deleted because durable Topomare MFA delivery evidence must be retained.`
      );
    }
    const removals = await db.pluginInstallation.findMany({
      where: { status: PluginInstallationStatus.REMOVING },
      select: { pluginId: true, removalStateJson: true }
    });
    const blockingPluginIds = removals
      .filter((installation) =>
        pluginRemovalStateSchema.parse(installation.removalStateJson).accountIds.includes(whatsAppAccountId)
      )
      .map((installation) => installation.pluginId)
      .sort();
    if (blockingPluginIds.length > 0) {
      throw new Error(
        `WhatsApp account ${whatsAppAccountId} cannot be deleted while plugin removal is pending: ${blockingPluginIds.join(', ')}.`
      );
    }
  }

  async runtimeContext(): Promise<RuntimeContextState> {
    const runtimes = await Promise.all(this.listEnvFiles().map((envFile) => this.runtimeState(envFile)));
    const bots: RuntimeContextBot[] = runtimes.map((runtime) => ({
      runtimeBindingId: runtime.runtimeBindingId,
      label: runtimeContextLabel(runtime),
      envFile: runtime.envFile,
      whatsAppSessionId: runtime.whatsAppSessionId,
      whatsAppSessionDisplayName: runtime.whatsAppSessionDisplayName,
      whatsAppSessionState: runtime.whatsAppSessionState,
      whatsAppAccountId: runtime.whatsAppAccountId,
      whatsAppAccountDisplayName: runtime.whatsAppAccountDisplayName,
      appPort: runtime.appPort,
      appBaseUrl: runtime.appBaseUrl,
      running: runtime.bot.running,
      managed: runtime.bot.managed,
      task: runtime.bot.task
    }));
    // The account rail nests workers under their employer; a crew read that fails only drops the nesting.
    const crews: CrewDocument = await readCrews(this.db).catch((): CrewDocument => ({ version: 1, crews: [] }));
    for (const bot of bots) {
      const membership = crewRoleOf(crews, bot.runtimeBindingId);
      if (membership) bot.crew = { role: membership.role, crewId: membership.crew.id, employerBindingId: membership.crew.employerBindingId,
        ...(membership.crew.name ? { name: membership.crew.name } : {}) };
    }
    return {
      bots,
      counts: {
        total: bots.length,
        running: bots.filter((bot) => bot.running).length
      }
    };
  }

  async runtimeStateForRuntimeBinding(runtimeBindingId: string): Promise<AccountRuntimeState> {
    const runtimes = await Promise.all(this.listEnvFiles().map((envFile) => this.runtimeState(envFile)));
    const runtime = runtimes.find((candidate) => candidate.runtimeBindingId === runtimeBindingId);
    if (!runtime) {
      throw Object.assign(new Error(`Unknown bot runtime binding ${runtimeBindingId}.`), { statusCode: 404 });
    }
    return runtime;
  }

  async runtimeStatesForRuntimeBindings(runtimeBindingIds: string[]): Promise<AccountRuntimeState[]> {
    const requested = uniqueStrings(runtimeBindingIds);
    const runtimes = await Promise.all(this.listEnvFiles().map((envFile) => this.runtimeState(envFile)));
    const byRuntimeBindingId = new Map(runtimes.map((runtime) => [runtime.runtimeBindingId, runtime]));
    return requested.map((runtimeBindingId) => {
      const runtime = byRuntimeBindingId.get(runtimeBindingId);
      if (!runtime) {
        throw Object.assign(new Error(`Unknown bot runtime binding ${runtimeBindingId}.`), { statusCode: 404 });
      }
      return runtime;
    });
  }

  async containerRuntimeState(): Promise<ContainerRuntimeState> {
    const state = await this.launcherState();
    const accountById = new Map(state.accounts.map((account) => [account.whatsAppAccountId, account]));
    const accounts = state.runtimes.map((runtime) => {
      const account = accountById.get(runtime.whatsAppAccountId);
      const label = account ? accountDisplayLabel(account) : runtimeContextLabel(runtime);
      return {
        whatsAppAccountId: runtime.whatsAppAccountId,
        label,
        displayName: account?.displayName ?? runtime.whatsAppAccountDisplayName,
        phoneNumber: account?.phoneNumber ?? runtime.whatsAppAccountPhoneNumber,
        formattedPhoneNumber: account?.formattedPhoneNumber ?? runtime.whatsAppAccountFormattedPhoneNumber,
        wid: account?.wid ?? runtime.whatsAppAccountWid ?? runtime.whatsAppSessionWid,
        lastReadyAt: account?.lastReadyAt ?? runtime.whatsAppSessionLastReadyAt,
        sessionIds: account?.sessionIds.length ? account.sessionIds : [runtime.whatsAppSessionId],
        runtime: {
          runtimeBindingId: runtime.runtimeBindingId,
          runtimeBindingDisplayName: runtime.runtimeBindingDisplayName,
          envFile: runtime.envFile,
          appPort: runtime.appPort,
          appBaseUrl: runtime.appBaseUrl,
          composeInfraMode: runtime.composeInfraMode,
          status: botContainerStatus(runtime.bot),
          autoRecoverEnabled: runtime.autoRecoverEnabled,
          desiredRunning: runtime.desiredRunning,
          recovery: runtime.recovery,
          settings: runtime.settings,
          bot: runtime.bot
        }
      };
    });
    return {
      runtime: 'docker-compose',
      lifecycleActionsAvailable: state.launcher.lifecycleActionsAvailable,
      accounts,
      counts: {
        total: accounts.length,
        configured: accounts.length,
        running: accounts.filter((account) => account.runtime?.bot.running === true).length
      }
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
    return (await this.probeRuntimeBridge(target)).bridge;
  }

  private noBotRuntimeBridgeStatus(message: string): RuntimeBridgeStatus {
    return {
      envFile: '',
      whatsAppSessionId: '',
      runtimeBindingId: '',
      whatsAppAccountId: '',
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
    const [instance, probe] = await Promise.all([
      this.runtimeState(target.envFile),
      this.probeRuntimeBridge(target)
    ]);
    return {
      envFile: target.envFile,
      whatsAppSessionId: target.whatsAppSessionId,
      runtimeBindingId: target.runtimeBindingId,
      whatsAppAccountId: target.whatsAppAccountId,
      appBaseUrl: target.appBaseUrl,
      whatsappSession: instance.whatsappSession,
      settings: instance.settings,
      bot: instance.bot,
      bridge: probe.bridge,
      runtimeStatus: probe.runtimeStatus,
      runtimeStatusError: probe.runtimeStatusError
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
      whatsAppAccountId: metadata.whatsAppAccountId,
      appBaseUrl: metadata.appBaseUrl,
      token: runtimeBridgeToken(envMap)
    };
  }

  private async probeRuntimeBridge(target: RuntimeBridgeTarget): Promise<RuntimeBridgeProbe> {
    const tokenConfigured = Boolean(target.token.trim());
    const url = new URL(target.appBaseUrl);
    const healthReachable = await this.healthResponding({
      host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname,
      port: Number(url.port || 80)
    });
    const base = {
      envFile: target.envFile,
      whatsAppSessionId: target.whatsAppSessionId,
      runtimeBindingId: target.runtimeBindingId,
      whatsAppAccountId: target.whatsAppAccountId,
      appBaseUrl: target.appBaseUrl,
      healthReachable,
      internalAdminToken: tokenConfigured ? 'configured' as const : 'missing' as const
    };
    if (!healthReachable) {
      const error = {
        kind: 'runtime_bridge_unavailable',
        message: `Bot /health is not reachable at ${target.appBaseUrl}. Live WhatsApp actions require the running bot service.`
      };
      return {
        bridge: {
          ...base,
          bridgeActionAvailability: 'unavailable',
          lastBridgeError: error,
          liveWhatsappActionsAvailable: false
        },
        runtimeStatus: null,
        runtimeStatusError: error
      };
    }

    try {
      const runtimeStatus = await fetchRuntimeBridgeStatus(target);
      return {
        bridge: {
          ...base,
          bridgeActionAvailability: 'available',
          lastBridgeError: null,
          liveWhatsappActionsAvailable: true
        },
        runtimeStatus,
        runtimeStatusError: null
      };
    } catch (error) {
      const normalized = error instanceof RuntimeBridgeClientError
        ? { kind: error.kind, message: error.message }
        : { kind: 'runtime_status_unavailable', message: error instanceof Error ? error.message : String(error) };
      return {
        bridge: {
          ...base,
          bridgeActionAvailability: 'unavailable',
          lastBridgeError: normalized,
          liveWhatsappActionsAvailable: false
        },
        runtimeStatus: null,
        runtimeStatusError: normalized
      };
    }
  }

  listEnvFiles(): string[] {
    return listBotEnvFiles(this.config.runtimeRoot ?? this.config.repoRoot);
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

  async runtimeState(envFile: string): Promise<AccountRuntimeState> {
    this.assertKnownEnvFile(envFile);
    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    const [dbConfig, names, recovery] = await Promise.all([
      this.runtimeBindingConfig(metadata.runtimeBindingId),
      this.accountRuntimeNames(metadata.whatsAppSessionId, metadata.runtimeBindingId, metadata.whatsAppAccountId),
      this.recoveryStatus(metadata.runtimeBindingId)
    ]);
    const runtime = this.managed.get(envFile);
    const external = runtime?.process ? null : await this.findExternalBot(metadata, false, envFile);
    return {
      ...metadata,
      ...names,
      recovery,
      whatsappSession: this.whatsappSessionState(metadata, envMap, dbConfig),
      settings: this.runtimeSettings(envMap, metadata.envPath, dbConfig),
      bot: {
        running: Boolean(runtime?.process) || Boolean(external),
        managed: Boolean(runtime?.process),
        external,
        pid: runtime?.process?.pid ?? external?.pid ?? null,
        task: runtime?.label ?? external?.source ?? null,
        startedAt: runtime?.startedAt ?? null,
        exit: runtime?.exit ?? null,
        lifecycle: managedLifecycleState(runtime)
      },
      logs: this.runtimeLogs(envFile)
    };
  }

  async createRuntime(rawInput: unknown): Promise<void> {
    const input = normalizeCreateAccountRuntimeInput(rawInput);
    await this.createNormalizedRuntime(input);
  }

  async createBotForLinkedSession(whatsAppSessionId: string): Promise<AccountRuntimeState> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: {
        id: true,
        displayName: true,
        wid: true,
        account: { select: { id: true, identityId: true, displayName: true, wid: true, phoneNumber: true } }
      }
    });
    if (!session) {
      throw new Error(`Unknown WhatsApp session ${whatsAppSessionId}.`);
    }
    if (!session.wid) {
      throw new Error(`WhatsApp session ${whatsAppSessionId} is not linked yet.`);
    }

    const account = session.account;
    if (!account?.identityId) {
      throw new Error(
        `WhatsApp session ${whatsAppSessionId} is not attached to a provider-verified WhatsApp account. Relink the session before creating a runtime.`
      );
    }

    const existing = await this.db.runtimeBinding.findUnique({ where: { whatsAppAccountId: account.id } });
    if (existing?.envFile) {
      if (!this.listEnvFiles().includes(existing.envFile)) {
        await this.restoreMissingRuntimeBindingEnvFiles();
      }
      return this.runtimeState(existing.envFile);
    }

    const displayNamePlaceholders = [
      formattedPhoneNumber(account.phoneNumber),
      account.phoneNumber,
      account.wid,
      session.wid,
      session.id
    ];
    const accountDisplayName = readableDisplayName(account.displayName, displayNamePlaceholders);
    const sessionDisplayName = readableDisplayName(session.displayName, displayNamePlaceholders);
    const botName = botRuntimeDisplayName({
      accountDisplayName: account.displayName,
      accountPhoneNumber: account.phoneNumber,
      accountWid: account.wid,
      sessionDisplayName: session.displayName,
      sessionWid: session.wid,
      sessionId: session.id
    });
    const safeSessionId = safeFileComponent(session.id).toLowerCase();
    const runtimeBindingId = await this.uniqueRuntimeBindingId(`bot-${safeSessionId}`);
    const envFile = `.env.${safeFileComponent(runtimeBindingId)}`;
    const appPort = await this.nextAvailablePort();
    const settings = defaultRuntimeSettings();

    if (!accountDisplayName && sessionDisplayName) {
      await this.db.whatsAppAccount.update({
        where: { id: account.id },
        data: { displayName: sessionDisplayName }
      });
    }
    const normalizedAccountDisplayName = accountDisplayName ?? sessionDisplayName ?? undefined;
    await this.createNormalizedRuntime({
      whatsAppSessionId: session.id,
      runtimeBindingId,
      runtimeBindingDisplayName: botName,
      whatsAppAccountId: account.id,
      ...(normalizedAccountDisplayName ? { whatsAppAccountDisplayName: normalizedAccountDisplayName } : {}),
      envFile,
      appPort,
      waLocalAuthPath: whatsappSessionLocalAuthPath(session.id),
      settings
    });
    this.appendRuntimeLog(envFile, `Created bot runtime ${runtimeBindingId} for WhatsApp session ${session.id}.`);
    return this.runtimeState(envFile);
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

  private async ensureDefaultSessionForAccount(whatsAppAccountId: string, phoneNumber: string, displayName: string): Promise<string> {
    const existing = await this.db.whatsAppSession.findFirst({
      where: { whatsAppAccountId },
      select: { id: true },
      orderBy: { createdAt: 'asc' }
    });
    if (existing) {
      return existing.id;
    }
    const baseId = `wa-${safeFileComponent(phoneNumber || whatsAppAccountId).toLowerCase()}`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const id = attempt === 0 ? baseId : `${baseId}-${attempt + 1}`;
      const collision = await this.db.whatsAppSession.findUnique({ where: { id }, select: { id: true } });
      if (collision) {
        continue;
      }
      await this.db.whatsAppSession.create({
        data: {
          id,
          whatsAppAccountId,
          displayName,
          localAuthPath: whatsappSessionLocalAuthPath(id),
          state: WhatsAppSessionState.UNLINKED
        }
      });
      return id;
    }
    throw new Error(`Unable to allocate a WhatsApp session for account ${whatsAppAccountId}.`);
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
      const dbConfig = await this.runtimeBindingConfig(binding.id);
      const fallbackSettings = defaultRuntimeSettings();
      const appPort = binding.appPort ?? positiveIntegerValue(dbConfig?.APP_PORT, 3000);
      const networkAlias = stringValue(dbConfig?.WABP_BOT_NETWORK_ALIAS, accountRuntimeNetworkAlias(binding.id));
      const appBaseUrl = binding.appBaseUrl ?? stringValue(dbConfig?.APP_BASE_URL, `http://${networkAlias}:${appPort}`);
      const settings = {
        enableWhatsappRuntime: true,
        startOnOperatorConsoleBoot: parseDbBoolean(dbConfig?.[START_ON_OPERATOR_CONSOLE_BOOT_KEY], fallbackSettings.startOnOperatorConsoleBoot),
        waLinkMethod: dbConfig?.WA_LINK_METHOD === 'pairing_code' ? 'pairing_code' as const : 'qr' as const,
        waPairingPhoneNumber: stringValue(dbConfig?.WA_PAIRING_PHONE_NUMBER, fallbackSettings.waPairingPhoneNumber),
        waPairingCodeShowNotification: parseDbBoolean(dbConfig?.WA_PAIRING_CODE_SHOW_NOTIFICATION, fallbackSettings.waPairingCodeShowNotification),
        waPairingCodeIntervalMs: positiveIntegerValue(dbConfig?.WA_PAIRING_CODE_INTERVAL_MS, fallbackSettings.waPairingCodeIntervalMs)
      };
      const topomareMfaDeployment = topomareMfaRuntimeDeploymentEnv(dbConfig);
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
          WHATSAPP_ACCOUNT_ID: binding.whatsAppAccountId,
          APP_PORT: String(appPort),
          ACCOUNT_RUNTIME_HOST_PORT: String(positiveIntegerValue(dbConfig?.ACCOUNT_RUNTIME_HOST_PORT, appPort)),
          WABP_BOT_NETWORK_ALIAS: networkAlias,
          APP_BASE_URL: appBaseUrl,
          WA_AUTH_STRATEGY: stringValue(dbConfig?.WA_AUTH_STRATEGY, binding.whatsAppSession.authStrategy || 'local'),
          WA_LOCAL_AUTH_PATH: stringValue(dbConfig?.WA_LOCAL_AUTH_PATH, binding.whatsAppSession.localAuthPath || whatsappSessionLocalAuthPath(binding.whatsAppSessionId)),
          ...topomareMfaDeployment,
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

  async reconcileSharedRuntimeDeploymentEnvFiles(): Promise<number> {
    const updates: Record<string, string> = {};
    for (const key of SHARED_RUNTIME_DEPLOYMENT_KEYS) {
      if (process.env[key] !== undefined) {
        updates[key] = process.env[key] ?? '';
      }
    }
    if (updates.PIWIGO_WABP_CONFIG_GID) {
      updates.PIWIGO_WABP_CONFIG_GID = normalizeSupplementalGroupId(updates.PIWIGO_WABP_CONFIG_GID);
    }

    let reconciled = 0;
    for (const envFile of this.listEnvFiles()) {
      if (envFile === DEFAULT_BOT_ENV_FILE) {
        continue;
      }
      const current = this.readEnvMap(envFile);
      const changed = Object.entries(updates).some(([key, value]) => current[key] !== value);
      if (!changed) {
        continue;
      }
      writeEnvFile(
        this.envPathForFile(envFile),
        this.readEnvText(envFile),
        updates,
        EDITABLE_ENV_KEYS
      );
      reconciled += 1;
      this.appendLauncherLog(`[operator-console] Reconciled shared deployment settings in ${envFile}.`);
    }
    return reconciled;
  }

  async startConfiguredRuntimesOnBoot(): Promise<void> {
    for (const envFile of this.listEnvFiles()) {
      try {
        const env = this.envForFile(envFile);
        const envMap = this.readEnvMap(envFile);
        const metadata = this.metadataFor(envFile, env, envMap);
        const dbConfig = await this.runtimeBindingConfig(metadata.runtimeBindingId);
        const settings = this.runtimeSettings(envMap, metadata.envPath, dbConfig);
        if (!settings.startOnOperatorConsoleBoot) {
          this.appendRuntimeLog(envFile, 'Skipped operator-console boot start by instance policy.');
          continue;
        }
        await this.startBot(envFile);
      } catch (error) {
        this.appendRuntimeLog(envFile, `Operator-console boot start failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async saveSettings(envFile: string, rawSettings: unknown): Promise<void> {
    this.assertKnownEnvFile(envFile);
    const settings = normalizeSettings(rawSettings);
    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    await this.upsertRuntimeBindingConfig(metadata.whatsAppAccountId, metadata.whatsAppSessionId, metadata.runtimeBindingId, {
      ...settingsToEnvUpdates(settings),
      [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: settings.startOnOperatorConsoleBoot
    });
    // The boot flag goes to the env file too: a row-only write is drift, and the console then
    // refuses every start and restart of this bot (assertNoBindingConfigDrift).
    writeEnvFile(
      this.envPathForFile(envFile),
      this.readEnvText(envFile),
      {
        ...settingsToEnvUpdates(settings),
        [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: String(settings.startOnOperatorConsoleBoot)
      },
      [...EDITABLE_ENV_KEYS, START_ON_OPERATOR_CONSOLE_BOOT_KEY]
    );
    this.appendRuntimeLog(envFile, 'Saved WhatsApp runtime settings.');
  }

  async saveRuntimeNames(envFile: string, rawInput: AccountRuntimeNamesInput): Promise<AccountRuntimeState> {
    this.assertKnownEnvFile(envFile);
    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    const hasSessionName = Object.hasOwn(rawInput, 'whatsAppSessionDisplayName');
    const hasRuntimeBindingName = Object.hasOwn(rawInput, 'runtimeBindingDisplayName');
    const hasAccountName = Object.hasOwn(rawInput, 'whatsAppAccountDisplayName');
    const whatsAppSessionDisplayName = optionalDisplayName(rawInput.whatsAppSessionDisplayName);
    const runtimeBindingDisplayName = optionalDisplayName(rawInput.runtimeBindingDisplayName);
    const whatsAppAccountDisplayName = optionalDisplayName(rawInput.whatsAppAccountDisplayName);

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
          whatsAppAccountId: metadata.whatsAppAccountId,
          displayName: runtimeBindingDisplayName ?? null,
          envFile: metadata.envFile,
          appPort: metadata.appPort,
          appBaseUrl: metadata.appBaseUrl
        },
        update: { displayName: runtimeBindingDisplayName ?? null }
      });
    }
    if (hasAccountName) {
      await this.db.whatsAppAccount.upsert({
        where: { id: metadata.whatsAppAccountId },
        create: { id: metadata.whatsAppAccountId, displayName: whatsAppAccountDisplayName ?? null },
        update: { displayName: whatsAppAccountDisplayName ?? null }
      });
    }
    this.appendRuntimeLog(envFile, 'Saved WhatsApp session and account names.');
    return this.runtimeState(envFile);
  }

  /** Only the lifecycle transitions hold this lock. Operators can take over during the checks. */
  private withLifecycleLock<T>(envFile: string, action: () => Promise<T>): Promise<T> {
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wabp-runtime-lifecycle:' + envFile}, 0))`;
      return action();
    }, { timeout: 25 * 60_000 });
  }

  private async temporaryRuntime(): Promise<TemporaryRuntime | null> {
    const row = await this.db.botSetting.findUnique({ where: { key: TEMPORARY_RUNTIME_KEY } });
    return row ? temporaryRuntimeSchema.parse(row.valueJson) : null;
  }

  private async forgetTemporaryRuntime(runtime: TemporaryRuntime): Promise<void> {
    await this.db.botSetting.deleteMany({ where: { key: TEMPORARY_RUNTIME_KEY, valueJson: { equals: runtime } } });
  }

  async prepareCompatibilityRuntime(sessionId: string, owner: string, signal: AbortSignal): Promise<void> {
    const files = this.envFilesForWhatsAppSession(sessionId);
    if (files.length !== 1) throw new Error('The designated test session requires one runtime binding.');
    const envFile = files[0]!;
    const target = this.runtimeBridgeTarget(envFile);
    const started = await this.withLifecycleLock(envFile, async () => {
      signal.throwIfAborted();
      const binding = await this.db.runtimeBinding.findUnique({ where: { id: target.runtimeBindingId } });
      if (!binding || binding.whatsAppSessionId !== sessionId || binding.envFile !== envFile) {
        throw new Error('The designated test runtime binding changed.');
      }
      const managed = this.managed.get(envFile);
      if (binding.desiredRunning || managed?.process || managed?.label) return false;
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), this.readEnvMap(envFile));
      if (await this.findRespondingHealthTarget(metadata)) return false;
      return this.startBotLocked(envFile, undefined, { owner, sessionId, envFile, bindingId: binding.id });
    });
    if (!started) return;

    const ready = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    for (;;) {
      ready.throwIfAborted();
      try {
        const status = await fetchRuntimeBridgeStatus(target);
        if (status.whatsappReady && status.state === 'ready') return;
      } catch (error) {
        if (!(error instanceof RuntimeBridgeClientError) ||
          !['runtime_bridge_unreachable', 'runtime_bridge_timeout', 'runtime_status_http_error'].includes(error.kind)) throw error;
      }
      await pause(2000, undefined, { signal: ready });
    }
  }

  async restoreCompatibilityRuntime(sessionId: string, owner: string): Promise<void> {
    const claim = await this.temporaryRuntime();
    if (!claim || claim.sessionId !== sessionId || claim.owner !== owner) return;
    await this.withLifecycleLock(claim.envFile, async () => {
      const current = await this.temporaryRuntime();
      if (current?.owner !== owner || current.sessionId !== sessionId || current.bindingId !== claim.bindingId) return;
      const binding = await this.db.runtimeBinding.findUnique({ where: { id: claim.bindingId } });
      if (binding?.envFile === claim.envFile && binding.whatsAppSessionId === sessionId && !binding.desiredRunning) {
        const target = this.runtimeBridgeTarget(claim.envFile);
        if (target.runtimeBindingId !== binding.id || target.whatsAppSessionId !== sessionId) throw new Error('The temporary runtime descriptor changed.');
        await this.stopBotLocked(claim.envFile, true);
        if (!this.lifecycleBroker) await this.waitForRuntimeStopped(claim.envFile, claim.bindingId);
        this.appendRuntimeLog(claim.envFile, 'Restored the stopped runtime after the WhatsApp Web compatibility check.');
      }
      await this.forgetTemporaryRuntime(claim);
    });
  }

  async startBot(envFile: string, rawSettings?: unknown): Promise<void> {
    await this.withLifecycleLock(envFile, () => this.startBotLocked(envFile, rawSettings));
  }

  private async startBotLocked(envFile: string, rawSettings?: unknown, temporary?: TemporaryRuntime): Promise<boolean> {
    this.assertKnownEnvFile(envFile);
    await this.assertActiveSender(envFile);
    if (rawSettings !== undefined) {
      await this.saveSettings(envFile, rawSettings);
    }
    const runtime = this.ensureRuntime(envFile);
    if (runtime.process || runtime.label) {
      throw lifecycleConflict(`Bot lifecycle operation ${runtime.label ?? 'unknown'} is already running.`);
    }
    beginLifecycle(runtime, 'start');

    try {
      const env = this.envForFile(envFile);
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, env, envMap);
      this.prepareLocalAuthPermissions(envFile, metadata, envMap);
      if (this.sessionLinkActive(metadata.whatsAppSessionId)) {
        const message = `WhatsApp session ${metadata.whatsAppSessionId} is currently being linked. Stop the WhatsApp linker before starting a bot runtime for this session.`;
        blockLifecycle(runtime, 'session-link-check', message);
        this.appendRuntimeLog(envFile, message);
        throw lifecycleConflict(message);
      }
      const sessionDuplicate = await this.findRunningBotForSession(metadata, envFile);
      if (sessionDuplicate) {
        blockLifecycle(runtime, 'session-runtime-check', sessionDuplicate.message);
        this.appendRuntimeLog(envFile, sessionDuplicate.message);
        throw lifecycleConflict(sessionDuplicate.message);
      }
      const duplicate = await this.findExternalBot(metadata, true, envFile);
      if (duplicate) {
        if (temporary) return false;
        const claim = await this.temporaryRuntime();
        if (claim?.bindingId === metadata.runtimeBindingId && claim.sessionId === metadata.whatsAppSessionId) {
          await this.setDesiredRunning(metadata.runtimeBindingId, true);
          await this.forgetTemporaryRuntime(claim);
          runtime.exit = { task: lifecycleFinalTask('start'), code: 0, signal: null, exitedAt: new Date().toISOString() };
          this.appendRuntimeLog(envFile, 'Operator took over the running compatibility test bot.');
          return false;
        }
        blockLifecycle(runtime, 'duplicate-check', duplicate.message);
        this.appendRuntimeLog(envFile, duplicate.message);
        throw lifecycleConflict(duplicate.message);
      }

      if (this.lifecycleBroker) await this.assertNoBindingConfigDrift(envFile, metadata);
      if (temporary) {
        await recordTemporaryStart(this.db, temporary);
        this.appendRuntimeLog(envFile, 'Temporarily starting the designated bot for WhatsApp Web compatibility checks.');
      }
      if (this.lifecycleBroker) {
        if (temporary) {
          await this.runBrokerLifecycle(envFile, metadata, 'start');
        } else {
          await this.withDesiredRunning(metadata.runtimeBindingId, () => this.runBrokerLifecycle(envFile, metadata, 'start'));
        }
        return true;
      }
      this.assertUnbrokeredLifecycleAllowed();

      const launch = this.managedRuntimeLaunchPlan(envFile, metadata, envMap);
      const generation = runtime.generation + 1;
      runtime.generation = generation;
      runtime.exit = null;
      runtime.startedAt = new Date().toISOString();
      this.appendRuntimeLog(envFile, `Using ${metadata.composeInfraMode} Compose infrastructure mode.`);
      if (metadata.composeInfraMode === 'external') {
        this.appendRuntimeLog(envFile, 'Skipping local Docker infrastructure services; DATABASE_URL and REDIS_URL must point to reachable external services.');
        this.runMigrationThenBot(envFile, metadata, launch, generation);
        return true;
      }
      this.runInfrastructureThenMigration(envFile, metadata, launch, generation);
      return true;
    } catch (error) {
      if (!runtime.process && !runtime.exit) {
        failLifecycle(runtime, 'preflight', error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  async stopBot(envFile: string): Promise<void> {
    await this.withLifecycleLock(envFile, async () => {
      await this.stopBotLocked(envFile);
      const claim = await this.temporaryRuntime();
      if (claim?.envFile === envFile) await this.forgetTemporaryRuntime(claim);
    });
  }

  private async stopBotLocked(envFile: string, temporary = false): Promise<void> {
    this.assertKnownEnvFile(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), this.readEnvMap(envFile));
    if (this.lifecycleBroker && !temporary) await this.setDesiredRunning(metadata.runtimeBindingId, false);
    const runtime = this.ensureRuntime(envFile);
    beginLifecycle(runtime, 'stop');
    if (this.lifecycleBroker) {
      await this.runBrokerLifecycle(
        envFile,
        metadata,
        'stop'
      );
      return;
    }
    this.assertUnbrokeredLifecycleAllowed();
    if (runtime.process) {
      await this.interruptManagedProcess(envFile, runtime, 'bot stop');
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

  private async interruptManagedProcess(envFile: string, runtime: ManagedRuntime, reason: string): Promise<void> {
    const child = runtime.process;
    if (!child) {
      return;
    }
    const label = runtime.label ?? 'unknown';
    this.appendRuntimeLog(envFile, `Stopping active Docker lifecycle command ${label} before ${reason}.`);
    this.signalManagedProcess(child, 'SIGTERM');
    if (!(await this.waitForProcessExit(child, 5000))) {
      this.appendRuntimeLog(envFile, `Docker lifecycle command ${label} did not exit after SIGTERM; sending SIGKILL.`);
      this.signalManagedProcess(child, 'SIGKILL');
      if (!(await this.waitForProcessExit(child, 2000))) {
        throw new Error(`Timed out stopping Docker lifecycle command ${label}.`);
      }
    }
    if (runtime.process === child) {
      runtime.process = null;
      runtime.label = null;
    }
  }

  private signalManagedProcess(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid && process.platform !== 'win32') {
      try {
        process.kill(-pid, signal);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          throw error;
        }
      }
    }
    try {
      child.kill(signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error;
      }
    }
  }

  async restartBot(envFile: string): Promise<void> {
    await this.withLifecycleLock(envFile, async () => {
      await this.restartBotLocked(envFile);
      const claim = await this.temporaryRuntime();
      if (claim?.envFile === envFile) await this.forgetTemporaryRuntime(claim);
    });
  }

  private async assertActiveSender(envFile: string) {
    const binding = await this.db.runtimeBinding?.findUnique?.({ where: { envFile }, select: { account: { select: { retiredAt: true } } } });
    if (binding?.account?.retiredAt) throw new Error('Restore this retired WhatsApp account before starting it.');
  }

  private async restartBotLocked(envFile: string): Promise<void> {
    await this.assertActiveSender(envFile);
    this.assertKnownEnvFile(envFile);
    const runtime = this.ensureRuntime(envFile);
    if (runtime.process || runtime.label) {
      throw lifecycleConflict(`Docker lifecycle command ${runtime.label ?? 'unknown'} is already running.`);
    }
    beginLifecycle(runtime, 'restart');
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
    this.prepareLocalAuthPermissions(envFile, metadata, envMap);
    if (this.lifecycleBroker) {
      await this.assertNoBindingConfigDrift(envFile, metadata);
      await this.withDesiredRunning(metadata.runtimeBindingId, () => this.runBrokerLifecycle(envFile, metadata, 'restart'));
      return;
    }
    this.assertUnbrokeredLifecycleAllowed();
    const launch = this.managedRuntimeLaunchPlan(envFile, metadata, envMap);

    const generation = runtime.generation + 1;
    runtime.generation = generation;
    runtime.exit = null;
    runtime.startedAt = new Date().toISOString();
    this.runManagedProcess(
      envFile,
      'docker recreate bot',
      this.composeCommand(envFile, launch.botUpArgs),
      launch.childEnv,
      generation
    );
  }

  /**
   * Recycles runtime state that lives in shared volumes, such as installed
   * plugin packages. Development mode restarts the existing container. Release
   * mode recreates it from the attested image without building or pulling so a
   * stale pre-release container cannot cross the immutable launch boundary.
   */
  async recycleBotRuntime(envFile: string, options: BotRuntimeRecycleOptions = {}): Promise<void> {
    await this.withLifecycleLock(envFile, () => this.recycleBotRuntimeLocked(envFile, options));
  }

  private async recycleBotRuntimeLocked(envFile: string, options: BotRuntimeRecycleOptions): Promise<void> {
    this.assertKnownEnvFile(envFile);
    const runtime = this.ensureRuntime(envFile);
    if (runtime.process || runtime.label) {
      throw lifecycleConflict(`Docker lifecycle command ${runtime.label ?? 'unknown'} is already running.`);
    }

    const finalTask = 'docker recycle bot runtime';
    beginLifecycle(runtime, 'restart', finalTask);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
    this.prepareLocalAuthPermissions(envFile, metadata, envMap);
    if (this.lifecycleBroker) {
      const generation = await this.runBrokerLifecycle(envFile, metadata, 'restart', finalTask);
      if (options.waitForHealth === false) return;
      const current = this.ensureRuntime(envFile);
      current.label = 'plugin runtime health check';
      current.exit = null;
      try {
        const target = await this.waitForRuntimeHealth(metadata, generation, {
          timeoutMs: positiveIntegerValue(options.healthTimeoutMs, 30_000),
          pollIntervalMs: positiveIntegerValue(options.healthPollIntervalMs, 250)
        });
        current.label = null;
        current.exit = { task: finalTask, code: 0, signal: null, exitedAt: new Date().toISOString() };
        this.appendRuntimeLog(envFile, `Recycled plugin runtime is healthy at ${target.label}.`);
      } catch (error) {
        current.label = null;
        failLifecycle(current, 'plugin runtime health check', error instanceof Error ? error.message : String(error));
        throw error;
      }
      return;
    }
    this.assertUnbrokeredLifecycleAllowed();
    const launch = this.managedRuntimeLaunchPlan(envFile, metadata, envMap);

    const generation = runtime.generation + 1;
    runtime.generation = generation;
    runtime.exit = null;
    runtime.startedAt = new Date().toISOString();
    const stopTimeoutSeconds = positiveIntegerValue(options.composeStopTimeoutSeconds, 30);
    let child: ChildProcess;
    try {
      child = this.runManagedProcess(
        envFile,
        finalTask,
        this.composeCommand(
          envFile,
          launch.mode === 'release'
            ? launch.recycleArgs
            : ['restart', '--timeout', String(stopTimeoutSeconds), 'bot']
        ),
        launch.childEnv,
        generation
      );
    } catch (error) {
      failLifecycle(runtime, finalTask, error instanceof Error ? error.message : String(error));
      throw error;
    }

    const result = await waitForChildResult(child);
    if (result.code !== 0 || result.signal) {
      throw new Error(
        `Plugin runtime recycle failed (${result.signal ? `signal ${result.signal}` : `exit code ${result.code ?? 'unknown'}`}).`
      );
    }
    if (runtime.generation !== generation) {
      throw new Error(`Plugin runtime recycle for ${metadata.runtimeBindingId} was superseded by another lifecycle operation.`);
    }
    if (options.waitForHealth === false) {
      return;
    }

    runtime.label = 'plugin runtime health check';
    runtime.exit = null;
    try {
      const target = await this.waitForRuntimeHealth(metadata, generation, {
        timeoutMs: positiveIntegerValue(options.healthTimeoutMs, 30_000),
        pollIntervalMs: positiveIntegerValue(options.healthPollIntervalMs, 250)
      });
      if (runtime.generation !== generation) {
        throw new Error(`Plugin runtime recycle for ${metadata.runtimeBindingId} was superseded by another lifecycle operation.`);
      }
      runtime.label = null;
      runtime.exit = {
        task: finalTask,
        code: 0,
        signal: null,
        exitedAt: new Date().toISOString()
      };
      this.appendRuntimeLog(envFile, `Recycled plugin runtime is healthy at ${target.label}.`);
    } catch (error) {
      if (runtime.generation === generation) {
        runtime.label = null;
        failLifecycle(runtime, 'plugin runtime health check', error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  async runningRuntimeForSession(whatsAppSessionId: string): Promise<{ envFile: string; runtimeBindingId: string; whatsAppAccountId: string } | null> {
    return (await this.runningRuntimesForSession(whatsAppSessionId))[0] ?? null;
  }

  async runningRuntimesForSession(whatsAppSessionId: string): Promise<Array<{ envFile: string; runtimeBindingId: string; whatsAppAccountId: string }>> {
    const runtimes: Array<{ envFile: string; runtimeBindingId: string; whatsAppAccountId: string }> = [];
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      if (metadata.whatsAppSessionId !== whatsAppSessionId) {
        continue;
      }
      const runtime = this.managed.get(envFile);
      if (runtime?.process) {
        runtimes.push({ envFile, runtimeBindingId: metadata.runtimeBindingId, whatsAppAccountId: metadata.whatsAppAccountId });
        continue;
      }
      const target = await this.findRespondingHealthTarget(metadata);
      if (target) {
        runtimes.push({ envFile, runtimeBindingId: metadata.runtimeBindingId, whatsAppAccountId: metadata.whatsAppAccountId });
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
    await assertDisposable(this.db, { sessionId: whatsAppSessionId });
    const envFiles = this.envFilesForWhatsAppSession(whatsAppSessionId);
    const states = await Promise.all(envFiles.map((envFile) => this.runtimeState(envFile)));
    const running = states.find((state) => state.bot.running || this.managed.get(state.envFile)?.process);
    if (running) {
      throw new Error(`Stop runtime binding ${running.runtimeBindingId} before deleting WhatsApp session ${whatsAppSessionId}.`);
    }
    const deletedEnvFiles: string[] = [];
    for (const state of states) {
      if (state.envFile === DEFAULT_BOT_ENV_FILE) {
        await this.detachDefaultRuntimeFromSession(state);
        continue;
      }
      await this.deleteRuntime(state.envFile);
      deletedEnvFiles.push(state.envFile);
    }
    const removedBindings = await this.db.runtimeBinding.deleteMany({ where: { whatsAppSessionId } });
    return {
      whatsAppSessionId,
      deletedBindings: states.length + removedBindings.count,
      deletedEnvFiles
    };
  }

  private async detachDefaultRuntimeFromSession(state: AccountRuntimeState): Promise<void> {
    await assertDisposable(this.db, { bindingId: state.runtimeBindingId, accountId: state.whatsAppAccountId });
    const settings = {
      enableWhatsappRuntime: true,
      startOnOperatorConsoleBoot: false,
      waLinkMethod: state.settings.waLinkMethod,
      waPairingPhoneNumber: state.settings.waPairingPhoneNumber,
      waPairingCodeShowNotification: state.settings.waPairingCodeShowNotification,
      waPairingCodeIntervalMs: state.settings.waPairingCodeIntervalMs
    };
    const updates = {
      ...settingsToEnvUpdates(settings),
      [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: 'false'
    };
    await this.upsertRuntimeConfigForAccount(state.whatsAppAccountId, {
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
    this.appendRuntimeLog(DEFAULT_BOT_ENV_FILE, `Detached default runtime binding ${state.runtimeBindingId} from WhatsApp session ${state.whatsAppSessionId}.`);
  }

  async deleteRuntime(envFile: string, rawInput?: unknown): Promise<{ envFile: string; whatsAppAccountId: string; deleted: true }> {
    this.assertKnownEnvFile(envFile);
    if (envFile === DEFAULT_BOT_ENV_FILE) {
      throw new Error('The default .env account cannot be deleted. Delete a named account instead.');
    }
    const state = await this.runtimeState(envFile);
    await assertDisposable(this.db, { bindingId: state.runtimeBindingId, accountId: state.whatsAppAccountId });
    const runtime = this.ensureRuntime(envFile);
    if (state.bot.running || runtime.process) {
      const input = isRecord(rawInput) ? rawInput : {};
      if (input.stopRunningRuntime !== true) {
        throw new Error('Stop the account before deleting it.');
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
    return { envFile, whatsAppAccountId: state.whatsAppAccountId, deleted: true };
  }

  private async waitForRuntimeStopped(envFile: string, runtimeBindingId: string): Promise<void> {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const state = await this.runtimeState(envFile);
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
        this.appendRuntimeLog(envFile, `Waiting for ${runtime.label ?? 'Docker Compose'} command ${runtime.process.pid} before shutdown.`);
      }
    }
    await Promise.all(children.map((child) => this.waitForProcessExit(child, 5000)));
  }

  appendLauncherLog(message: string): void {
    this.pushBounded(this.launcherLogs, normalizeLogLine(message));
  }

  private async assertUniqueRuntimeConfig(input: CreateAccountRuntimeInput): Promise<void> {
    const requestedAuthPath = input.waLocalAuthPath ?? whatsappSessionLocalAuthPath(input.whatsAppSessionId);
    const requestedBindingId = input.runtimeBindingId ?? input.whatsAppAccountId;
    const requestedAppBaseUrl = input.appBaseUrl ?? `http://${accountRuntimeNetworkAlias(requestedBindingId)}:${input.appPort}`;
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
      if (positiveIntegerValue(envMap.ACCOUNT_RUNTIME_HOST_PORT, metadata.appPort) === input.appPort) {
        throw new Error(`ACCOUNT_RUNTIME_HOST_PORT ${input.appPort} is already used by ${metadata.runtimeBindingId} (${envFile}).`);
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

  private async nextAvailablePort(startPort = MANAGED_ACCOUNT_RUNTIME_PORT_START): Promise<number> {
    const used = new Set<number>();
    for (const envFile of this.listEnvFiles()) {
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
      used.add(metadata.appPort);
      used.add(positiveIntegerValue(envMap.ACCOUNT_RUNTIME_HOST_PORT, metadata.appPort));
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

  private async createNormalizedRuntime(input: CreateAccountRuntimeInput): Promise<void> {
    const runtimeBindingId = input.runtimeBindingId ?? input.whatsAppAccountId;
    const existingAccount = await this.db.whatsAppAccount.findUnique({
      where: { id: input.whatsAppAccountId },
      select: { id: true }
    });
    if (!existingAccount) {
      throw new Error(`WhatsApp account ${input.whatsAppAccountId} does not exist. Link the account before creating a runtime.`);
    }
    if (!input.envFile?.startsWith('.env.')) {
      throw new Error('New bot env files must use the .env.<name> format.');
    }
    if (this.listEnvFiles().includes(input.envFile)) {
      throw new Error(`${input.envFile} already exists.`);
    }
    await this.assertUniqueRuntimeConfig(input);
    const updates = {
      BOT_ENV_FILE: input.envFile,
      ...this.sharedRuntimeInfraEnv(this.readEnvMap(DEFAULT_BOT_ENV_FILE)),
      WABP_BOT_NETWORK_ALIAS: accountRuntimeNetworkAlias(runtimeBindingId),
      WHATSAPP_SESSION_ID: input.whatsAppSessionId,
      RUNTIME_BINDING_ID: runtimeBindingId,
      WHATSAPP_ACCOUNT_ID: input.whatsAppAccountId,
      APP_PORT: String(input.appPort),
      ACCOUNT_RUNTIME_HOST_PORT: String(input.appPort),
      APP_BASE_URL: input.appBaseUrl ?? `http://${accountRuntimeNetworkAlias(runtimeBindingId)}:${input.appPort}`,
      WA_AUTH_STRATEGY: 'local',
      WA_LOCAL_AUTH_PATH: input.waLocalAuthPath ?? whatsappSessionLocalAuthPath(input.whatsAppSessionId),
      ...topomareMfaRuntimeDeploymentEnv(),
      ...settingsToEnvUpdates(input.settings)
    };
    await this.upsertRuntimeBindingConfig(input.whatsAppAccountId, input.whatsAppSessionId, runtimeBindingId, {
      ...updates,
      [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: input.settings.startOnOperatorConsoleBoot
    });
    if (input.whatsAppSessionDisplayName !== undefined) {
      await this.db.whatsAppSession.update({
        where: { id: input.whatsAppSessionId },
        data: { displayName: input.whatsAppSessionDisplayName }
      });
    }
    if (input.whatsAppAccountDisplayName !== undefined) {
      await this.db.whatsAppAccount.update({
        where: { id: input.whatsAppAccountId },
        data: { displayName: input.whatsAppAccountDisplayName }
      });
    }
    if (input.runtimeBindingDisplayName !== undefined) {
      await this.db.runtimeBinding.update({
        where: { id: runtimeBindingId },
        data: { displayName: input.runtimeBindingDisplayName }
      });
    }
    writeEnvFile(
      this.envPathForFile(input.envFile),
      this.readEnvText(DEFAULT_BOT_ENV_FILE),
      { ...updates, [START_ON_OPERATOR_CONSOLE_BOOT_KEY]: String(input.settings.startOnOperatorConsoleBoot) },
      [...EDITABLE_ENV_KEYS, START_ON_OPERATOR_CONSOLE_BOOT_KEY]
    );
    this.appendRuntimeLog(input.envFile, `Created bot config ${input.envFile}.`);
  }

  private runInfrastructureThenMigration(
    envFile: string,
    metadata: AccountRuntimeMetadata,
    launch: ManagedRuntimeLaunchPlan,
    generation: number
  ): void {
    this.appendRuntimeLog(envFile, `Starting Docker infrastructure services: ${this.infrastructureServices.join(', ')}.`);
    this.runManagedProcess(
      envFile,
      'docker infrastructure',
      this.composeCommand(envFile, launch.infrastructureUpArgs),
      launch.childEnv,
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
        this.runMigrationThenBot(envFile, metadata, launch, generation);
      }
    );
  }

  private runMigrationThenBot(
    envFile: string,
    metadata: AccountRuntimeMetadata,
    launch: ManagedRuntimeLaunchPlan,
    generation: number
  ): void {
    this.appendRuntimeLog(envFile, 'Applying database migrations before starting the bot.');
    this.runManagedProcess(
      envFile,
      'migration',
      this.composeCommand(envFile, launch.migrationArgs),
      launch.childEnv,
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
        this.appendRuntimeLog(envFile, 'Database migrations applied.');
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
          this.appendRuntimeLog(envFile, duplicateAfterMigration.message);
          return;
        }
        this.runManagedProcess(
          envFile,
          'docker up bot',
          this.composeCommand(envFile, launch.botUpArgs),
          launch.childEnv,
          generation
        );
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
  ): ChildProcess {
    const runtime = this.ensureRuntime(envFile);
    const child = this.spawnProcess(commandSpec.command, commandSpec.args, {
      cwd: this.config.repoRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    });
    runtime.process = child;
    runtime.label = label;
    this.appendRuntimeLog(envFile, `Running ${label}: ${commandSpec.display} (pid ${child.pid}).`);

    child.stdout?.on('data', (chunk) => this.appendRuntimeLog(envFile, chunk.toString()));
    child.stderr?.on('data', (chunk) => this.appendRuntimeLog(envFile, chunk.toString()));
    child.on('error', (error) => {
      this.appendRuntimeLog(envFile, `${label} failed to start: ${error.message}`);
      runtime.exit = {
        task: label,
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: error.message
      };
      if (runtime.process === child) {
        runtime.process = null;
        runtime.label = null;
      }
    });
    child.on('exit', (code, signal) => {
      runtime.exit = { task: label, code, signal, exitedAt: new Date().toISOString() };
      this.appendRuntimeLog(envFile, `${label} exited with code=${code ?? 'null'} signal=${signal ?? 'null'}.`);
      if (runtime.process === child) {
        runtime.process = null;
        runtime.label = null;
      }
      const exitResult = onExit?.(code, signal, generation);
      if (exitResult && typeof exitResult.catch === 'function') {
        exitResult.catch((error: unknown) => this.appendRuntimeLog(envFile, error instanceof Error ? error.message : String(error)));
      }
    });
    return child;
  }

  /**
   * The launcher picks the role overlays from the env file, the runtime follows the row: refuse a
   * console-initiated launch while they disagree, so a role is never silently dropped. Checked before
   * any always-on intent changes, so a refused start leaves the binding as it was.
   */
  private async assertNoBindingConfigDrift(envFile: string, metadata: AccountRuntimeMetadata): Promise<void> {
    const row = await this.db.runtimeBindingConfig.findUnique({
      where: { runtimeBindingId: metadata.runtimeBindingId }, select: { configJson: true }
    });
    const drifted = bindingConfigDrift(this.readEnvMap(envFile), row?.configJson);
    if (!drifted.length) return;
    const message = bindingConfigDriftMessage(metadata.runtimeBindingId, drifted);
    this.appendRuntimeLog(envFile, message);
    throw lifecycleConflict(message);
  }

  private async runBrokerLifecycle(
    envFile: string,
    metadata: AccountRuntimeMetadata,
    action: BotLifecycleAction,
    task = lifecycleFinalTask(action)
  ): Promise<number> {
    if (!this.lifecycleBroker) {
      throw new Error('Lifecycle broker is unavailable.');
    }
    if (action === 'start' || action === 'restart') await this.assertNoBindingConfigDrift(envFile, metadata);
    const runtime = this.ensureRuntime(envFile);
    const generation = runtime.generation + 1;
    runtime.generation = generation;
    runtime.label = `broker ${action}`;
    runtime.exit = null;
    this.appendRuntimeLog(
      envFile,
      `Submitting ${action} for runtime binding ${metadata.runtimeBindingId} to the host lifecycle broker.`
    );
    try {
      const response = await this.lifecycleBroker.request(action, metadata.runtimeBindingId);
      if (generation !== runtime.generation) {
        throw new Error('Lifecycle broker response was superseded by another request.');
      }
      this.appendRuntimeLog(envFile, response.output || `Lifecycle broker ${response.status}.`);
      runtime.exit = {
        task,
        code: response.exitCode,
        signal: null,
        exitedAt: new Date().toISOString(),
        ...(response.status === 'failed'
          ? { reason: response.output || 'Lifecycle broker rejected the request.' }
          : {})
      };
      if (response.status === 'failed') {
        throw new Error(response.output || 'Lifecycle broker request failed.');
      }
      runtime.startedAt = action === 'stop' ? null : new Date().toISOString();
      return generation;
    } catch (error) {
      if (!runtime.exit) {
        failLifecycle(runtime, task, error instanceof Error ? error.message : String(error));
      }
      throw error;
    } finally {
      runtime.label = null;
    }
  }

  private assertUnbrokeredLifecycleAllowed(): void {
    if (
      process.env[MANAGED_RUNTIME_LAUNCH_MODE_ENV]?.trim() === 'release'
      && process.env[RELEASE_MODE_ENV]?.trim() === 'production'
    ) {
      throw new Error('Production account lifecycle requires the host lifecycle broker.');
    }
  }

  private async findExternalBot(
    metadata: AccountRuntimeMetadata,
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

  private async findRunningBotForSession(metadata: AccountRuntimeMetadata, envFile: string): Promise<ExternalBotState | null> {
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
          message: `WhatsApp session ${metadata.whatsAppSessionId} already has runtime ${candidate.runtimeBindingId} running lifecycle command ${runtime.label ?? 'unknown'}. Wait for it to finish before starting another runtime for the same WhatsApp session.`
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
        message: `WhatsApp session ${metadata.whatsAppSessionId} already has running runtime ${candidate.runtimeBindingId} at ${target.label}. Stop it before starting another runtime for the same WhatsApp session.`
      };
    }
    return null;
  }

  private async findRespondingHealthTarget(metadata: AccountRuntimeMetadata): Promise<HealthProbeTarget | null> {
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

  private async waitForRuntimeHealth(
    metadata: AccountRuntimeMetadata,
    generation: number,
    options: { timeoutMs: number; pollIntervalMs: number }
  ): Promise<HealthProbeTarget> {
    const deadline = Date.now() + options.timeoutMs;
    while (Date.now() <= deadline) {
      const runtime = this.ensureRuntime(metadata.envFile);
      if (runtime.generation !== generation) {
        throw new Error(`Plugin runtime recycle for ${metadata.runtimeBindingId} was superseded by another lifecycle operation.`);
      }
      const target = await this.findRespondingHealthTarget(metadata);
      if (target) {
        return target;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      await sleep(Math.min(options.pollIntervalMs, remainingMs));
    }
    throw new Error(
      `Timed out waiting ${options.timeoutMs}ms for recycled plugin runtime ${metadata.runtimeBindingId} to answer /health.`
    );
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
      runtime = {
        process: null,
        label: null,
        startedAt: null,
        exit: null,
        lifecycleAction: null,
        lifecycleFinalTask: null,
        lifecycleRequestedAt: null,
        generation: 0,
        logs: []
      };
      this.managed.set(envFile, runtime);
    }
    return runtime;
  }

  private runtimeLogs(envFile: string): string {
    return this.ensureRuntime(envFile).logs.join('');
  }

  private appendRuntimeLog(envFile: string, message: string): void {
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
    return path.resolve(this.config.runtimeRoot ?? this.config.repoRoot, envFile);
  }

  private composeCommand(envFile: string, args: string[]): CommandSpec {
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), envMap);
    const deploymentMode = process.env[MANAGED_RUNTIME_LAUNCH_MODE_ENV]?.trim() === 'release'
      ? 'release'
      : 'development';
    return dockerComposeCommand([
      ...composeEnvFileArgs(envFile, metadata.safeBindingId, metadata.composeInfraMode, deploymentMode),
      ...args
    ]);
  }

  private composeProcessEnv(
    envFile: string,
    metadata?: AccountRuntimeMetadata,
    suppliedEnvMap?: Record<string, string>
  ): NodeJS.ProcessEnv {
    const envPath = this.envPathForFile(envFile);
    const envMap = suppliedEnvMap ?? (existsSync(envPath) ? readEnvMap(envPath, this.config.exampleEnvPath) : {});
    const merged = {
      ...process.env,
      ...envMap,
      // Project disabled defaults too: process.env may describe a different
      // selected sender binding and is never an MFA credential inheritance path.
      ...topomareMfaRuntimeDeploymentEnv(envMap),
      BOT_ENV_FILE: envFile
    };
    const hostDeploymentEnv = this.managedRuntimeHostDeploymentEnv(envFile);
    if (envFile === DEFAULT_BOT_ENV_FILE) {
      return { ...merged, ...hostDeploymentEnv };
    }
    const resolvedMetadata = metadata ?? this.metadataFor(envFile, this.envForFile(envFile), envMap);
    return {
      ...merged,
      ...this.sharedRuntimeInfraEnv(merged),
      ...hostDeploymentEnv,
      BOT_ENV_FILE: envFile,
      COMPOSE_PROJECT_NAME: composeProjectName(resolvedMetadata.safeBindingId),
      WHATSAPP_SESSION_ID: resolvedMetadata.whatsAppSessionId,
      RUNTIME_BINDING_ID: resolvedMetadata.runtimeBindingId,
      WHATSAPP_ACCOUNT_ID: resolvedMetadata.whatsAppAccountId
    };
  }

  private managedRuntimeHostDeploymentEnv(envFile: string): Record<string, string> {
    if (envFile !== selectedBotEnvFile(process.env)) {
      return {};
    }
    const piwigoConfigDir = process.env[`${MANAGED_RUNTIME_HOST_ENV_PREFIX}PIWIGO_WABP_CONFIG_DIR`]?.trim();
    const topomareSource = Object.fromEntries(TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS.map((key) => [
      key,
      process.env[`${MANAGED_RUNTIME_HOST_ENV_PREFIX}${key}`]?.trim() ?? ''
    ]));
    const topomareConfigGid = topomareSource.TOPOMARE_MFA_WHATSAPP_CONFIG_GID;
    return {
      ...(piwigoConfigDir ? { PIWIGO_WABP_CONFIG_DIR: piwigoConfigDir } : {}),
      ...(topomareConfigGid
        ? topomareMfaRuntimeDeploymentEnv({
            ...topomareSource,
            PIWIGO_WABP_CONFIG_GID: process.env.PIWIGO_WABP_CONFIG_GID
          })
        : {})
    };
  }

  private managedRuntimeLaunchPlan(
    envFile: string,
    metadata: AccountRuntimeMetadata,
    envMap: Record<string, string>
  ): ManagedRuntimeLaunchPlan {
    for (const key of RELEASE_ATTESTATION_ENV_KEYS) {
      if (Object.hasOwn(envMap, key)) {
        throw new Error(`Managed runtime env file ${envFile} may not define release-owned ${key}.`);
      }
    }

    const launchMode = process.env[MANAGED_RUNTIME_LAUNCH_MODE_ENV]?.trim();
    const hasReleaseAttestation = [
      process.env[RELEASE_MODE_ENV],
      process.env[RELEASE_SOURCE_COMMIT_ENV],
      process.env[RELEASE_MANIFEST_SHA256_ENV]
    ].some((value) => Boolean(value?.trim()));
    const resolvedLaunchMode = launchMode || (process.env.NODE_ENV === 'production' ? '' : 'development');
    if (!resolvedLaunchMode) {
      throw new Error(`${MANAGED_RUNTIME_LAUNCH_MODE_ENV} must explicitly select development or release mode in production.`);
    }
    if (resolvedLaunchMode === 'development') {
      if (hasReleaseAttestation) {
        throw new Error('Development managed-runtime launch refuses partial release attestation variables.');
      }
      return {
        mode: 'development',
        childEnv: this.composeProcessEnv(envFile, metadata, envMap),
        infrastructureUpArgs: ['up', '-d', ...this.infrastructureServices],
        migrationArgs: ['--profile', 'tools', 'run', '--rm', 'migrate'],
        botUpArgs: ['up', '-d', '--build', '--force-recreate', 'bot'],
        recycleArgs: ['restart', 'bot']
      };
    }
    if (resolvedLaunchMode !== 'release') {
      throw new Error(`${MANAGED_RUNTIME_LAUNCH_MODE_ENV} must be exactly development or release.`);
    }

    assertNoReleaseOverrideChannels(process.env, envMap);

    if (envFile === DEFAULT_BOT_ENV_FILE) {
      throw new Error('Release-managed account runtimes require a named per-account env file.');
    }
    for (const key of RELEASE_MANAGED_RUNTIME_ENV_KEYS) {
      if (Object.hasOwn(envMap, key)) {
        throw new Error(`Release-managed runtime env file ${envFile} may not define release-owned ${key}.`);
      }
    }
    const requiredIdentity: Array<[string, string]> = [
      ['WHATSAPP_SESSION_ID', metadata.whatsAppSessionId],
      ['RUNTIME_BINDING_ID', metadata.runtimeBindingId],
      ['WHATSAPP_ACCOUNT_ID', metadata.whatsAppAccountId]
    ];
    for (const [key, value] of requiredIdentity) {
      if (!value || envMap[key]?.trim() !== value) {
        throw new Error(`Release-managed runtime ${envFile} requires an exact non-empty ${key} identity.`);
      }
    }
    if (metadata.envFile !== envFile || metadata.envPath !== this.envPathForFile(envFile)) {
      throw new Error(`Release-managed runtime identity does not match selected env file ${envFile}.`);
    }

    const releaseMode = process.env[RELEASE_MODE_ENV]?.trim();
    const sourceCommit = process.env[RELEASE_SOURCE_COMMIT_ENV]?.trim();
    const manifestSha256 = process.env[RELEASE_MANIFEST_SHA256_ENV]?.trim();
    const applicationImage = process.env[APPLICATION_IMAGE_ENV]?.trim();
    const operatorConsoleImage = process.env[OPERATOR_CONSOLE_IMAGE_ENV]?.trim();
    if (releaseMode !== 'production' && releaseMode !== 'local-rehearsal') {
      throw new Error(`${RELEASE_MODE_ENV} must be exactly production or local-rehearsal for release-managed runtimes.`);
    }
    if (!sourceCommit || !SOURCE_COMMIT_PATTERN.test(sourceCommit)) {
      throw new Error(`${RELEASE_SOURCE_COMMIT_ENV} must be an exact lowercase Git object ID.`);
    }
    if (!manifestSha256 || !IMAGE_ID_PATTERN.test(manifestSha256)) {
      throw new Error(`${RELEASE_MANIFEST_SHA256_ENV} must be an exact lowercase sha256 digest.`);
    }
    const validReleaseImage = (value: string | undefined): value is string => Boolean(
      value && (releaseMode === 'production'
        ? REGISTRY_DIGEST_PATTERN.test(value)
        : REGISTRY_DIGEST_PATTERN.test(value) || IMAGE_ID_PATTERN.test(value))
    );
    if (!validReleaseImage(applicationImage)) {
      throw new Error(`${APPLICATION_IMAGE_ENV} is not an immutable ${releaseMode} release reference.`);
    }
    if (!validReleaseImage(operatorConsoleImage)) {
      throw new Error(`${OPERATOR_CONSOLE_IMAGE_ENV} is not an immutable ${releaseMode} release reference.`);
    }

    const childEnv = this.composeProcessEnv(envFile, metadata, envMap);
    Object.assign(childEnv, {
      [MANAGED_RUNTIME_LAUNCH_MODE_ENV]: 'release',
      [RELEASE_MODE_ENV]: releaseMode,
      [RELEASE_SOURCE_COMMIT_ENV]: sourceCommit,
      [RELEASE_MANIFEST_SHA256_ENV]: manifestSha256,
      [APPLICATION_IMAGE_ENV]: applicationImage,
      [OPERATOR_CONSOLE_IMAGE_ENV]: operatorConsoleImage,
      BOT_ENV_FILE: envFile,
      COMPOSE_PROJECT_NAME: composeProjectName(metadata.safeBindingId),
      WHATSAPP_SESSION_ID: metadata.whatsAppSessionId,
      RUNTIME_BINDING_ID: metadata.runtimeBindingId,
      WHATSAPP_ACCOUNT_ID: metadata.whatsAppAccountId
    });
    assertContainerOnlyReleaseDependencies(childEnv);
    return {
      mode: 'release',
      childEnv,
      infrastructureUpArgs: ['up', '-d', '--no-build', '--pull', 'never', ...this.infrastructureServices],
      migrationArgs: [
        '--profile',
        'tools',
        'up',
        '--no-build',
        '--pull',
        'never',
        '--abort-on-container-exit',
        '--exit-code-from',
        'migrate',
        '--no-deps',
        '--force-recreate',
        'migrate'
      ],
      botUpArgs: ['up', '-d', '--no-build', '--pull', 'never', '--force-recreate', 'bot'],
      recycleArgs: ['up', '-d', '--no-build', '--pull', 'never', '--force-recreate', 'bot']
    };
  }

  private prepareLocalAuthPermissions(envFile: string, metadata: AccountRuntimeMetadata, envMap: Record<string, string>): void {
    const authStrategy = envMap.WA_AUTH_STRATEGY === 'remote' ? 'remote' : 'local';
    if (authStrategy !== 'local') {
      return;
    }
    const localAuthPath = envMap.WA_LOCAL_AUTH_PATH || whatsappSessionLocalAuthPath(metadata.whatsAppSessionId);
    try {
      ensureLocalAuthPathWritable(localAuthPath, metadata.whatsAppSessionId);
    } catch (error) {
      this.appendRuntimeLog(envFile, `Unable to prepare WhatsApp Web LocalAuth directory ${localAuthPath}; continuing with whatsmeow-owned runtime startup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private readEnvText(envFile: string): string {
    return readEnvText(this.envPathForFile(envFile), this.config.exampleEnvPath);
  }

  private readEnvMap(envFile: string): Record<string, string> {
    return readEnvMap(this.envPathForFile(envFile), this.config.exampleEnvPath);
  }

  private metadataFor(envFile: string, env: NodeJS.ProcessEnv, envMap: Record<string, string>): AccountRuntimeMetadata {
    return resolveAccountRuntimeMetadata({
      repoRoot: this.config.runtimeRoot ?? this.config.repoRoot,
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
      if (key === 'WABP_POSTGRES_NETWORK_ALIAS' || key === 'WABP_REDIS_NETWORK_ALIAS') {
        continue;
      }
      const value = sharedRuntimeValue(envMap[key], process.env[key], sharedRuntimePlaceholderValue(key));
      if (value) {
        sharedEnv[key] = key === 'PIWIGO_WABP_CONFIG_GID'
          ? normalizeSupplementalGroupId(value)
          : value;
      }
    }
    return sharedEnv;
  }

  private async accountSummaries(runtimes: AccountRuntimeState[]) {
    const runtimeByAccountId = new Map(runtimes.map((runtime) => [runtime.whatsAppAccountId, runtime]));
    const rows = await this.db.whatsAppAccount.findMany({
      where: { retiredAt: null },
      include: {
        sessions: {
          select: { id: true },
          orderBy: { id: 'asc' }
        },
        providerLinks: {
          orderBy: [{ status: 'asc' }, { providerId: 'asc' }]
        },
        runtimeBinding: {
          select: {
            id: true,
            envFile: true
          }
        }
      },
      orderBy: [
        { displayName: 'asc' },
        { phoneNumber: 'asc' },
        { wid: 'asc' },
        { id: 'asc' }
      ]
    });
    return rows.map((row) => {
      const runtime = runtimeByAccountId.get(row.id);
      const viewer = row.providerLinks.find(link => link.providerId === 'web' && link.role === 'operator-console-browser');
      return {
        whatsAppAccountId: row.id,
        profilePictureUrl: row.wid ? `/api/v1/whatsapp-accounts/${encodeURIComponent(row.id)}/profile-picture?v=${encodeURIComponent(row.updatedAt.toISOString())}` : null,
        displayName: row.displayName,
        phoneNumber: row.phoneNumber,
        formattedPhoneNumber: formattedPhoneNumber(row.phoneNumber),
        wid: row.wid,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        appType: row.verifiedAppPhone && row.verifiedAppPhone === (row.phoneNumber || row.wid?.split('@')[0] || '').replace(/\D/g,'') ? row.verifiedAppType ?? 'unknown' : 'unknown',
        phoneNumberVerifiedAt: dateString(row.phoneNumberVerifiedAt),
        lastReadyAt: dateString(row.lastReadyAt),
        // The viewer records its own identity checks. Only the bot link participates in runtime recovery.
        viewerLink: viewer ? { status: viewer.status, lastReadyAt: dateString(viewer.lastReadyAt) } : null,
        providerLinks: row.providerLinks.filter((link) => isWhatsAppConnectionProvider(link.providerId)).map((link) => ({
          providerId: link.providerId,
          providerLabel: WHATSAPP_CONNECTION_LABEL,
          status: link.status,
          role: link.role,
          linkedWid: link.linkedWid,
          authStateRef: link.authStateRef,
          lastReadyAt: dateString(link.lastReadyAt),
          lastError: link.lastError
        })),
        sessionIds: row.sessions.map((session) => session.id),
        runtimeBindingId: row.runtimeBinding?.id ?? null,
        envFile: row.runtimeBinding?.envFile ?? null,
        running: runtime?.bot.running === true
      };
    });
  }

  private async sessionSummaries(runtimes: AccountRuntimeState[]): Promise<WhatsAppSessionSummary[]> {
    const sessionMap = new Map<string, WhatsAppSessionSummary>();
    const rows = await this.db.whatsAppSession.findMany({
      select: {
        id: true,
        displayName: true,
        wid: true,
        role: true,
        state: true,
        readyAt: true,
        lastError: true,
        account: {
          select: {
            id: true,
            displayName: true,
            wid: true,
            phoneNumber: true
          }
        }
      },
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }]
    });
    for (const row of rows) {
      const runtime = runtimes.find((candidate) => candidate.whatsAppSessionId === row.id);
      sessionMap.set(row.id, {
        whatsAppSessionId: row.id,
        whatsAppAccountId: row.account?.id ?? runtime?.whatsAppAccountId ?? null,
        whatsAppAccountDisplayName: row.account?.displayName ?? runtime?.whatsAppAccountDisplayName ?? null,
        whatsAppAccountWid: row.account?.wid ?? runtime?.whatsAppAccountWid ?? null,
        whatsAppAccountPhoneNumber: row.account?.phoneNumber ?? runtime?.whatsAppAccountPhoneNumber ?? null,
        whatsAppAccountFormattedPhoneNumber: formattedPhoneNumber(row.account?.phoneNumber ?? runtime?.whatsAppAccountPhoneNumber ?? null),
        whatsAppSessionRole: row.role ?? runtime?.whatsAppSessionRole ?? null,
        whatsAppSessionDisplayName: row.displayName ?? runtime?.whatsAppSessionDisplayName ?? null,
        whatsAppSessionWid: row.wid ?? runtime?.whatsAppSessionWid ?? null,
        whatsAppSessionState: row.state ?? runtime?.whatsAppSessionState ?? null,
        whatsAppSessionLastReadyAt: latestTimestamp(dateString(row.readyAt), runtime?.whatsAppSessionLastReadyAt ?? null),
        whatsAppSessionLoggedOut: Boolean(whatsAppSessionLoggedOutReason(row))
      });
    }
    return [...sessionMap.values()].sort((left, right) =>
      (left.whatsAppSessionDisplayName ?? left.whatsAppSessionId).localeCompare(right.whatsAppSessionDisplayName ?? right.whatsAppSessionId)
    );
  }

  private async accountRuntimeNames(whatsAppSessionId: string, runtimeBindingId: string, whatsAppAccountId: string): Promise<{
    autoRecoverEnabled: boolean;
    desiredRunning: boolean;
    whatsAppAccountId: string;
    whatsAppAccountDisplayName: string | null;
    whatsAppAccountWid: string | null;
    whatsAppAccountPhoneNumber: string | null;
    whatsAppAccountFormattedPhoneNumber: string | null;
    whatsAppSessionRole: string | null;
    whatsAppSessionDisplayName: string | null;
    whatsAppSessionWid: string | null;
    whatsAppSessionState: string | null;
    whatsAppSessionLastReadyAt: string | null;
    whatsAppSessionLoggedOut: boolean;
    runtimeBindingDisplayName: string | null;
    bindingConfigDrift: BindingConfigDriftFlag | null;
  }> {
    const [session, runtimeBinding, drift] = await Promise.all([
      this.db.whatsAppSession.findUnique({
        where: { id: whatsAppSessionId },
        select: {
          displayName: true,
          wid: true,
          role: true,
          state: true,
          readyAt: true,
          lastError: true,
          account: {
            select: {
              id: true,
              displayName: true,
              wid: true,
              phoneNumber: true
            }
          }
        }
      }),
      this.db.runtimeBinding.findUnique({
        where: { id: runtimeBindingId },
        select: {
          displayName: true,
          autoRecoverEnabled: true,
          desiredRunning: true,
          account: { select: { displayName: true, wid: true, phoneNumber: true } }
        }
      }),
      // Written by the runtime itself at startup when its env and RuntimeBindingConfig row disagree.
      this.db.botSetting.findUnique({ where: { key: bindingConfigDriftSettingKey(runtimeBindingId) } }).catch(() => null)
    ]);
    const phoneNumber = session?.account?.phoneNumber ?? runtimeBinding?.account.phoneNumber ?? null;
    const driftValue = drift?.valueJson as Partial<BindingConfigDriftFlag> | null | undefined;
    return {
      autoRecoverEnabled: runtimeBinding?.autoRecoverEnabled ?? false,
      desiredRunning: runtimeBinding?.desiredRunning ?? false,
      whatsAppAccountId: session?.account?.id ?? whatsAppAccountId,
      whatsAppAccountDisplayName: session?.account?.displayName ?? runtimeBinding?.account.displayName ?? null,
      whatsAppAccountWid: session?.account?.wid ?? runtimeBinding?.account.wid ?? null,
      whatsAppAccountPhoneNumber: phoneNumber,
      whatsAppAccountFormattedPhoneNumber: formattedPhoneNumber(phoneNumber),
      whatsAppSessionRole: session?.role ?? null,
      whatsAppSessionDisplayName: session?.displayName ?? null,
      whatsAppSessionWid: session?.wid ?? null,
      whatsAppSessionState: session?.state ?? null,
      whatsAppSessionLastReadyAt: dateString(session?.readyAt),
      whatsAppSessionLoggedOut: Boolean(session && whatsAppSessionLoggedOutReason(session)),
      runtimeBindingDisplayName: runtimeBinding?.displayName ?? null,
      bindingConfigDrift: Array.isArray(driftValue?.keys) && driftValue.keys.length
        ? { keys: driftValue.keys.filter((key): key is string => typeof key === 'string'), detectedAt: String(driftValue.detectedAt ?? '') }
        : null
    };
  }

  async setAutoRecoverEnabled(envFile: string, enabled: boolean): Promise<AccountRuntimeState> {
    return this.withLifecycleLock(envFile, () => this.setAutoRecoverEnabledLocked(envFile, enabled));
  }

  private async setAutoRecoverEnabledLocked(envFile: string, enabled: boolean): Promise<AccountRuntimeState> {
    this.assertKnownEnvFile(envFile);
    const metadata = this.metadataFor(envFile, this.envForFile(envFile), this.readEnvMap(envFile));
    const observed = enabled ? await this.runtimeState(envFile) : null;
    await this.db.runtimeBinding.update({
      where: { id: metadata.runtimeBindingId },
      data: {
        autoRecoverEnabled: enabled,
        ...(observed?.bot.running ? { desiredRunning: true } : {})
      }
    });
    this.appendRuntimeLog(envFile, `Always on ${enabled ? 'enabled' : 'disabled'} by operator.`);
    return this.runtimeState(envFile);
  }

  private async recoveryStatus(runtimeBindingId: string): Promise<BotRecoveryState | null> {
    if (!this.lifecycleBroker) return null;
    try {
      const result = await this.lifecycleBroker.request('status', runtimeBindingId);
      if (result.status !== 'succeeded') return null;
      const value: unknown = JSON.parse(result.output);
      if (!isRecord(value) || value.runtimeBindingId !== runtimeBindingId || value.schemaVersion !== 1
        || typeof value.health !== 'boolean' || typeof value.ready !== 'boolean') return null;
      for (const key of ['lastObservedAt', 'lastReadyAt', 'failureSince', 'lastAttemptAt', 'incidentAt']) {
        if (typeof value[key] === 'string' && value[key].startsWith('0001-')) delete value[key];
      }
      return value as unknown as BotRecoveryState;
    } catch { return null; }
  }

  /**
   * Records the always-on intent before a broker start or restart (the broker's recovery reads it),
   * and puts the previous intent back when that lifecycle fails, so a failed start leaves nothing behind.
   */
  private async withDesiredRunning(runtimeBindingId: string, lifecycle: () => Promise<unknown>): Promise<void> {
    const previous = await this.db.runtimeBinding.findUnique({ where: { id: runtimeBindingId }, select: { desiredRunning: true } });
    await this.setDesiredRunning(runtimeBindingId, true);
    try {
      await lifecycle();
    } catch (error) {
      if (previous && !previous.desiredRunning) {
        await this.setDesiredRunning(runtimeBindingId, false).catch(() => undefined);
      }
      throw error;
    }
  }

  private async setDesiredRunning(runtimeBindingId: string, desiredRunning: boolean): Promise<void> {
    await this.db.runtimeBinding.update({
      where: { id: runtimeBindingId },
      data: { desiredRunning }
    });
  }

  private async runtimeBindingConfig(runtimeBindingId: string): Promise<Record<string, unknown> | undefined> {
    const row = await this.db.runtimeBindingConfig.findUnique({
      where: { runtimeBindingId },
      select: { configJson: true }
    });
    return isRecord(row?.configJson) ? row.configJson : undefined;
  }

  private runtimeSettingsFromConfig(dbConfig: Record<string, unknown> | undefined): Omit<AccountRuntimeSettings, 'envExists'> {
    const fallback = defaultRuntimeSettings();
    if (!dbConfig) {
      return fallback;
    }
    return {
      enableWhatsappRuntime: true,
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

  private runtimeSettings(
    envMap: Record<string, string>,
    envPath: string,
    dbConfig: Record<string, unknown> | undefined
  ): AccountRuntimeSettings {
    const fallback = loadAccountRuntimeSettings(envMap, envPath);
    if (!dbConfig) {
      return fallback;
    }
    return {
      enableWhatsappRuntime: true,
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
    metadata: AccountRuntimeMetadata,
    envMap: Record<string, string>,
    dbConfig: Record<string, unknown> | undefined
  ): WhatsappSessionState {
    const authStrategy = dbConfig?.WA_AUTH_STRATEGY === 'remote' || envMap.WA_AUTH_STRATEGY === 'remote' ? 'remote' : 'local';
    if (authStrategy === 'remote') {
      return {
        authStrategy,
        whatsAppSessionId: metadata.whatsAppSessionId,
        runtimeBindingId: metadata.runtimeBindingId,
        whatsAppAccountId: metadata.whatsAppAccountId,
        clientId: metadata.whatsAppSessionId,
        storageScope: 'remote',
        localAuthPath: null,
        recommendedLocalAuthPath: null,
        relinkRequired: false,
        message: 'whatsapp-web.js RemoteAuth is keyed by WhatsApp session id. Whatsmeow device state is stored separately in SQL.'
      };
    }

    const recommendedLocalAuthPath = whatsappSessionLocalAuthPath(metadata.whatsAppSessionId);
    const localAuthPath = stringValue(dbConfig?.WA_LOCAL_AUTH_PATH, envMap.WA_LOCAL_AUTH_PATH || recommendedLocalAuthPath);
    const storageScope = localAuthPath === recommendedLocalAuthPath ? 'session' : 'custom';

    return {
      authStrategy,
      whatsAppSessionId: metadata.whatsAppSessionId,
      runtimeBindingId: metadata.runtimeBindingId,
      whatsAppAccountId: metadata.whatsAppAccountId,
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

  private async upsertRuntimeBindingConfig(
    whatsAppAccountId: string,
    whatsAppSessionId: string,
    runtimeBindingId: string,
    updates: Record<string, unknown>
  ): Promise<void> {
    const localAuthPath = String(updates.WA_LOCAL_AUTH_PATH ?? whatsappSessionLocalAuthPath(whatsAppSessionId));
    await this.db.whatsAppSession.upsert({
      where: { id: whatsAppSessionId },
      create: {
        id: whatsAppSessionId,
        localAuthPath,
        whatsAppAccountId
      },
      update: {
        localAuthPath,
        whatsAppAccountId
      }
    });
    await this.db.whatsAppAccount.upsert({
      where: { id: whatsAppAccountId },
      create: { id: whatsAppAccountId },
      update: {}
    });
    await this.db.runtimeBinding.upsert({
      where: { id: runtimeBindingId },
      create: {
        id: runtimeBindingId,
        whatsAppSessionId,
        whatsAppAccountId,
        envFile: String(updates.BOT_ENV_FILE ?? `.env.${safeFileComponent(runtimeBindingId)}`),
        appPort: Number(updates.APP_PORT ?? 3000),
        appBaseUrl: String(updates.APP_BASE_URL ?? `http://host.docker.internal:${Number(updates.APP_PORT ?? 3000)}`)
      },
      update: {
        whatsAppSessionId,
        whatsAppAccountId,
        ...(updates.BOT_ENV_FILE !== undefined ? { envFile: String(updates.BOT_ENV_FILE) } : {}),
        ...(updates.APP_PORT !== undefined ? { appPort: Number(updates.APP_PORT) } : {}),
        ...(updates.APP_BASE_URL !== undefined ? { appBaseUrl: String(updates.APP_BASE_URL) } : {})
      }
    });
    const existing = await this.runtimeBindingConfig(runtimeBindingId);
    const configJson = {
      ...(existing ?? {}),
      ...updates
    } as Prisma.InputJsonObject;
    await this.db.runtimeBindingConfig.upsert({
      where: { runtimeBindingId },
      create: {
        runtimeBindingId,
        configJson,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      },
      update: {
        configJson,
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }
    });
  }

  private async upsertRuntimeConfigForAccount(whatsAppAccountId: string, updates: Record<string, unknown>): Promise<void> {
    await this.db.whatsAppAccount.upsert({
      where: { id: whatsAppAccountId },
      create: { id: whatsAppAccountId },
      update: {}
    });
    const binding = await this.db.runtimeBinding.findUnique({
      where: { whatsAppAccountId },
      select: { id: true }
    });
    if (!binding) {
      return;
    }
    const existing = await this.runtimeBindingConfig(binding.id);
    const configJson = {
      ...(existing ?? {}),
      ...updates
    } as Prisma.InputJsonObject;
    await this.db.runtimeBindingConfig.upsert({
      where: { runtimeBindingId: binding.id },
      create: {
        runtimeBindingId: binding.id,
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

function topomareMfaRuntimeDeploymentEnv(
  source: Record<string, unknown> | undefined = undefined
): Record<string, string> {
  const defaults: Record<(typeof TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS)[number], string> = {
    TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE: '',
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE: '',
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: '5',
    TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: '60',
    TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: '600',
    TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: '2500'
  };
  const normalized = Object.fromEntries(TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS.map((key) => {
    const value = source?.[key];
    const serialized = typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : defaults[key];
    return [key, key === 'TOPOMARE_MFA_WHATSAPP_CONFIG_GID' && serialized
      ? normalizeSupplementalGroupId(serialized, key)
      : serialized];
  }));
  if (
    normalized.TOPOMARE_MFA_WHATSAPP_CONFIG_GID
    && normalized.TOPOMARE_MFA_WHATSAPP_CONFIG_GID === String(source?.PIWIGO_WABP_CONFIG_GID ?? '')
  ) {
    throw new Error(
      'TOPOMARE_MFA_WHATSAPP_CONFIG_GID must not reuse PIWIGO_WABP_CONFIG_GID.'
    );
  }
  return normalized;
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

function accountDisplayLabel(account: WhatsAppAccountSummary): string {
  return readableDisplayName(account.displayName, [
    account.formattedPhoneNumber,
    account.phoneNumber,
    account.wid,
    account.whatsAppAccountId
  ])
    || account.formattedPhoneNumber?.trim()
    || account.phoneNumber?.trim()
    || account.wid?.trim()
    || account.whatsAppAccountId;
}

function runtimeContextLabel(runtime: AccountRuntimeState): string {
  const placeholders = [
    runtime.whatsAppAccountFormattedPhoneNumber,
    runtime.whatsAppAccountPhoneNumber,
    runtime.whatsAppAccountWid,
    runtime.whatsAppSessionWid,
    runtime.whatsAppSessionId,
    runtime.runtimeBindingId,
    runtime.whatsAppAccountId
  ];
  return readableDisplayName(runtime.whatsAppAccountDisplayName, placeholders)
    || runtime.whatsAppAccountFormattedPhoneNumber?.trim()
    || runtime.whatsAppAccountPhoneNumber?.trim()
    || runtime.whatsAppAccountWid?.trim()
    || readableDisplayName(runtime.whatsAppSessionDisplayName, [
      runtime.whatsAppAccountFormattedPhoneNumber,
      runtime.whatsAppAccountPhoneNumber,
      runtime.whatsAppAccountWid,
      runtime.whatsAppSessionWid,
      runtime.whatsAppSessionId,
      runtime.runtimeBindingId
    ])
    || readableDisplayName(runtime.runtimeBindingDisplayName, [
      runtime.whatsAppAccountFormattedPhoneNumber,
      runtime.whatsAppAccountPhoneNumber,
      runtime.whatsAppAccountWid,
      runtime.whatsAppSessionWid,
      runtime.whatsAppSessionId,
      runtime.runtimeBindingId
    ])
    || runtime.whatsAppAccountId
    || runtime.runtimeBindingId;
}

function botRuntimeDisplayName(input: {
  accountDisplayName: string | null | undefined;
  accountPhoneNumber: string | null | undefined;
  accountWid: string | null | undefined;
  sessionDisplayName: string | null | undefined;
  sessionWid: string | null | undefined;
  sessionId: string;
}): string {
  const formattedPhone = formattedPhoneNumber(input.accountPhoneNumber);
  const placeholders = [
    formattedPhone,
    input.accountPhoneNumber,
    input.accountWid,
    input.sessionWid,
    input.sessionId
  ];
  return readableDisplayName(input.accountDisplayName, placeholders)
    || readableDisplayName(input.sessionDisplayName, placeholders)
    || formattedPhone?.trim()
    || input.accountPhoneNumber?.trim()
    || input.accountWid?.trim()
    || input.sessionWid?.trim()
    || input.sessionId;
}

function readableDisplayName(value: string | null | undefined, placeholders: Array<string | null | undefined>): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  const normalizedValues = normalizeLabelPlaceholderCandidates(trimmed);
  if (/^wa-(?:link|session)-[a-z0-9-]+$/i.test(trimmed)) {
    return null;
  }
  for (const placeholder of placeholders) {
    const candidate = placeholder?.trim();
    if (!candidate) {
      continue;
    }
    if (normalizedValues.some((valueCandidate) => normalizeLabelPlaceholderCandidates(candidate).includes(valueCandidate))) {
      return null;
    }
  }
  return trimmed;
}

function normalizeLabelPlaceholderCandidates(value: string): string[] {
  const normalized = value.trim().toLowerCase().replace(/[^\da-z@.]/gi, '');
  const values = [normalized];
  const [localPart, server] = normalized.split('@', 2);
  if (server && localPart && /^\d{7,15}$/.test(localPart)) {
    values.push(localPart);
  }
  return [...new Set(values.filter(Boolean))];
}

function botContainerStatus(bot: BotRuntimeState): BotContainerStatus {
  if (!bot.running) {
    return 'stopped';
  }
  if (bot.managed && bot.task === 'docker stop bot') {
    return 'stopping';
  }
  return bot.managed && bot.task && bot.task !== 'docker up bot' ? 'starting' : 'running';
}

function beginLifecycle(runtime: ManagedRuntime, action: BotLifecycleAction, finalTask = lifecycleFinalTask(action)): void {
  runtime.lifecycleAction = action;
  runtime.lifecycleFinalTask = finalTask;
  runtime.lifecycleRequestedAt = new Date().toISOString();
  runtime.exit = null;
}

function blockLifecycle(runtime: ManagedRuntime, task: string, message: string): void {
  runtime.exit = {
    task,
    code: null,
    signal: null,
    exitedAt: new Date().toISOString(),
    reason: message
  };
}

function failLifecycle(runtime: ManagedRuntime, task: string, message: string): void {
  runtime.exit = {
    task,
    code: 1,
    signal: null,
    exitedAt: new Date().toISOString(),
    reason: message
  };
}

function managedLifecycleState(runtime: ManagedRuntime | undefined): BotLifecycleOperationState | null {
  const action = runtime?.lifecycleAction;
  const requestedAt = runtime?.lifecycleRequestedAt;
  if (!runtime || !action || !requestedAt) {
    return null;
  }
  const exit = runtime.exit;
  const task = runtime.label ?? exit?.task ?? 'preflight';
  const phase = lifecyclePhase(task);
  const blocked = Boolean(exit?.reason && BLOCKED_LIFECYCLE_TASKS.has(exit.task));
  const failed = Boolean(exit && !blocked && (exit.reason || exit.code !== 0 || exit.signal));
  const succeeded = Boolean(exit && !blocked && !failed && (runtime.lifecycleFinalTask ?? lifecycleFinalTask(action)) === exit.task);
  const status: BotLifecycleOperationState['status'] = runtime.process
    ? 'pending'
    : blocked
      ? 'blocked'
      : failed
        ? 'failed'
        : succeeded
          ? 'succeeded'
          : 'pending';
  const completedAt = status === 'pending' ? null : exit?.exitedAt ?? null;
  return {
    action,
    status,
    phase,
    requestedAt,
    completedAt,
    message: lifecycleMessage(action, status, phase, exit)
  };
}

const BLOCKED_LIFECYCLE_TASKS = new Set([
  'session-link-check',
  'session-runtime-check',
  'duplicate-check'
]);

function lifecycleFinalTask(action: BotLifecycleAction): string {
  if (action === 'start') return 'docker up bot';
  if (action === 'restart') return 'docker recreate bot';
  return 'docker stop bot';
}

function lifecyclePhase(task: string): string {
  if (task === 'docker infrastructure') return 'infrastructure';
  if (task === 'migration') return 'migration';
  if (task === 'plugin runtime health check') return 'readiness';
  if (task === 'docker up bot' || task === 'docker recreate bot' || task === 'docker recycle bot runtime' || task === 'docker stop bot') return 'container';
  return 'preflight';
}

function lifecycleMessage(
  action: BotLifecycleAction,
  status: BotLifecycleOperationState['status'],
  phase: string,
  exit: ManagedExitState | null
): string {
  const actionLabel = action === 'restart' ? 'Restart' : action === 'stop' ? 'Stop' : 'Start';
  if (status === 'blocked') {
    return exit?.reason ?? `${actionLabel} request was blocked.`;
  }
  if (status === 'failed') {
    if (exit?.reason) {
      return exit.reason;
    }
    const result = exit?.signal
      ? `signal ${exit.signal}`
      : `exit code ${exit?.code ?? 'unknown'}`;
    return `${actionLabel} failed during ${phase} (${result}).`;
  }
  if (status === 'succeeded') {
    return `${actionLabel} command completed.`;
  }
  const progress = phase === 'infrastructure'
    ? 'starting infrastructure services'
    : phase === 'migration'
      ? 'applying database migrations'
      : phase === 'readiness'
        ? 'waiting for the bot process health check'
        : phase === 'container'
          ? `${action === 'stop' ? 'stopping' : 'recreating and starting'} the bot container`
          : 'running preflight checks';
  return `${actionLabel} requested — ${progress}.`;
}

function lifecycleConflict(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 409 });
}

function positiveIntegerValue(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function assertNoReleaseOverrideChannels(
  processEnvironment: NodeJS.ProcessEnv,
  envMap: Record<string, string>
): void {
  for (const key of DENIED_RELEASE_OVERRIDE_ENV_KEYS) {
    if (Object.hasOwn(processEnvironment, key)) {
      throw new Error(`Release-managed runtimes may not inherit Docker/Compose routing variable ${key}.`);
    }
    if (Object.hasOwn(envMap, key)) {
      throw new Error(`Release-managed runtime env files may not define Docker/Compose routing variable ${key}.`);
    }
  }
}

function assertContainerOnlyReleaseDependencies(environment: NodeJS.ProcessEnv): void {
  for (const key of RELEASE_CONTAINER_DEPENDENCY_ENV_KEYS) {
    const configuredValue = environment[key]?.trim();
    if (!configuredValue) {
      continue;
    }
    let hostname: string;
    try {
      hostname = new URL(configuredValue).hostname.toLowerCase();
    } catch {
      throw new Error(`Release-managed runtime ${key} must be an absolute URL.`);
    }
    const normalized = hostname.replace(/^\[|\]$/gu, '');
    if (
      FORBIDDEN_RELEASE_DEPENDENCY_HOSTS.has(normalized)
      || normalized === '::1'
      || normalized.startsWith('127.')
    ) {
      throw new Error(
        `Release-managed runtime ${key} may not depend on host endpoint ${hostname}; use a container-network service name.`
      );
    }
  }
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

function defaultRuntimeSettings(): Omit<AccountRuntimeSettings, 'envExists'> {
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

function waitForChildResult(child: ChildProcess): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (result: { code: number | null; signal: NodeJS.Signals | null }): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };
    child.once('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    });
    child.once('exit', (code, signal) => settle({ code, signal }));
    if (child.exitCode !== null || child.signalCode !== null) {
      settle({ code: child.exitCode, signal: child.signalCode });
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function stringArrayInput(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function isHttpStatus(error: unknown, statusCode: number): boolean {
  return isRecord(error) && error.statusCode === statusCode;
}

export function botHealthProbeTargets(metadata: AccountRuntimeMetadata): HealthProbeTarget[] {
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

function runtimeBridgeToken(envMap: Record<string, string>): string {
  const directToken = envMap.BOT_INTERNAL_ADMIN_TOKEN?.trim() ?? '';
  if (directToken) {
    return directToken;
  }
  const filePath = envMap.BOT_INTERNAL_ADMIN_TOKEN_FILE?.trim() ?? '';
  if (!filePath) {
    return '';
  }
  return readConfiguredSecretFile(filePath, 'BOT_INTERNAL_ADMIN_TOKEN_FILE');
}

function readConfiguredSecretFile(filePath: string, settingName: string): string {
  let value: string;
  try {
    value = readFileSync(filePath, 'utf8').trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${settingName} points to an unreadable file at ${filePath}: ${detail}`);
  }
  if (!value) {
    throw new Error(`${settingName} points to an empty file at ${filePath}.`);
  }
  return value;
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

function normalizeSupplementalGroupId(
  value: string,
  variableName = 'PIWIGO_WABP_CONFIG_GID'
): string {
  const trimmed = value.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new Error(`${variableName} must be a positive numeric group ID.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed > 2_147_483_647) {
    throw new Error(`${variableName} must be at most 2147483647.`);
  }
  return String(parsed);
}
