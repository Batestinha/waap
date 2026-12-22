import { workerChannel } from '../worker/channel';
import { registeredQueues } from '../../jobs/durableQueue';
import { registeredFunctions } from '../../jobs/pluginRuns';
import { randomUUID } from 'node:crypto';
import {
  PluginInstallationStatus,
  PluginRuntimeActivationState,
  type PluginRuntimeConsumerKind,
  type PluginRuntimeRevision,
  type PrismaClient
} from '@prisma/client';
import type { PluginManifest } from '../manifest';
import type { PluginRuntimeActivationRequester } from '../manager/pluginManager';
import {
  PluginRuntimeRevisionService,
  fingerprintInstalledPluginRuntimeInventory,
  fingerprintPluginRuntimeInventory,
  type PluginRuntimeTargetRevision
} from './pluginRuntimeRevisionService';

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_ACTIVATION_GRACE_MS = 5_000;

export interface PluginRuntimeActivationLogger {
  info(bindings: Record<string, unknown>, message: string): void;
  warn(bindings: Record<string, unknown>, message: string): void;
}

export interface PluginRuntimeActivationSnapshot {
  consumerKey: string;
  processInstanceId: string;
  state: PluginRuntimeActivationState;
  targetRevision: number;
  loadedRevision: number | null;
  desiredRevision: number;
  activationPending: boolean;
  requestedAt: string;
  activateAfter: string;
  reason: string;
  effectiveFingerprint: string | null;
  loadedPlugins: Array<{ pluginId: string; version: string }>;
  skippedPlugins: Array<{ pluginId: string; reason: string }>;
  lastError: string | null;
}

export interface BeginPluginRuntimeActivationInput {
  db: PrismaClient;
  consumerKey: string;
  consumerKind: PluginRuntimeConsumerKind;
  runtimeBindingId?: string | undefined;
  whatsAppAccountId?: string | undefined;
  logger: PluginRuntimeActivationLogger;
  processInstanceId?: string | undefined;
  service?: PluginRuntimeRevisionService | undefined;
}

export interface PluginRuntimeActivationMonitorOptions {
  pollIntervalMs?: number | undefined;
  heartbeatIntervalMs?: number | undefined;
  /**
   * Asked once the grace period of a newer revision has passed: whether this process may recycle now. A bot that
   * serves a crew role waits for its crew turn (crewRecycleTurn.ts). A failing check recycles at once.
   */
  mayRecycle?: ((desired: PluginRuntimeRevision) => Promise<{ go: boolean; reason: string }>) | undefined;
}

export function createPluginRuntimeActivationRequester(input: {
  db: PrismaClient;
  service?: PluginRuntimeRevisionService | undefined;
  graceMs?: number | undefined;
  now?: (() => Date) | undefined;
}): PluginRuntimeActivationRequester {
  const service = input.service ?? new PluginRuntimeRevisionService(input.db);
  const graceMs = positiveInteger(input.graceMs, DEFAULT_ACTIVATION_GRACE_MS);
  const now = input.now ?? (() => new Date());
  return async (request) => {
    const requestedAt = now();
    const desiredFingerprint = await loadInstalledPluginRuntimeFingerprint(input.db);
    const change = await service.requestChange({
      desiredFingerprint,
      reason: request.reason,
      changeMetadata: {
        pluginIds: request.pluginIds,
        force: request.force ?? false
      },
      ...(request.requestedBy ? { requestedBy: request.requestedBy } : {}),
      activateAfter: new Date(requestedAt.getTime() + graceMs),
      ...(request.force === undefined ? {} : { force: request.force })
    });
    return {
      desiredRevision: change.desired.revision,
      activateAfter: change.desired.activateAfter,
      revisionChanged: change.revisionChanged,
      coalesced: change.coalesced
    };
  };
}

/** One immutable graph per plugin worker. Its process instance id is the generation id,
 * independent of the persistent account supervisor. Staged workers do not take ownership. */
export class PluginRuntimeActivationSession {
  private timer: ReturnType<typeof setInterval> | undefined;
  private pollInFlight = false;
  private recycleRequested = false;
  private recycleWaitReason: string | undefined;
  private lastHeartbeatAt = 0;
  private retryAfter = 0;
  private failedRevision = 0;
  private failures = 0;
  private snapshotValue: PluginRuntimeActivationSnapshot;

  private constructor(
    private readonly service: PluginRuntimeRevisionService,
    private readonly logger: PluginRuntimeActivationLogger,
    private readonly consumerKind: PluginRuntimeConsumerKind,
    private readonly runtimeBindingId: string | undefined,
    private readonly whatsAppAccountId: string | undefined,
    private readonly target: PluginRuntimeTargetRevision,
    private readonly consumerKey: string,
    private readonly processInstanceId: string,
    desired: PluginRuntimeRevision
  ) {
    this.snapshotValue = snapshotFor({
      consumerKey,
      processInstanceId,
      state: PluginRuntimeActivationState.LOADING,
      target,
      desired,
      effectiveFingerprint: null,
      lastError: null
    });
  }

  static async begin(input: BeginPluginRuntimeActivationInput): Promise<PluginRuntimeActivationSession> {
    const service = input.service ?? new PluginRuntimeRevisionService(input.db);
    const desiredFingerprint = await loadInstalledPluginRuntimeFingerprint(input.db);
    const staged = workerChannel && process.env.WAAP_PLUGIN_STAGE;
    const change = staged ? { desired: await service.current() } : await service.ensure({
      desiredFingerprint,
      reason: `${consumerKindLabel(input.consumerKind)} startup inventory reconciliation`,
      changeMetadata: {
        consumerKey: input.consumerKey,
        ...(input.runtimeBindingId ? { runtimeBindingId: input.runtimeBindingId } : {})
      },
      requestedBy: input.consumerKey
    });
    if (!change.desired || (staged && change.desired.desiredFingerprint !== desiredFingerprint) ||
      (staged && change.desired.revision !== Number(staged))) throw new Error('Stale plugin inventory at startup');
    const target = {
      revision: change.desired.revision,
      desiredFingerprint: change.desired.desiredFingerprint
    };
    const processInstanceId = input.processInstanceId ?? (workerChannel ? 'worker-' + randomUUID() : randomUUID());
    if (workerChannel) await workerChannel.call('register', input.consumerKey, processInstanceId);
    if (!staged) await service.markLoading({
      consumerKey: input.consumerKey,
      consumerKind: input.consumerKind,
      processInstanceId,
      ...(input.runtimeBindingId ? { runtimeBindingId: input.runtimeBindingId } : {}),
      ...(input.whatsAppAccountId ? { whatsAppAccountId: input.whatsAppAccountId } : {}),
      target
    });
    return new PluginRuntimeActivationSession(
      service,
      input.logger,
      input.consumerKind,
      input.runtimeBindingId,
      input.whatsAppAccountId,
      target,
      input.consumerKey,
      processInstanceId,
      change.desired
    );
  }

  snapshot(): PluginRuntimeActivationSnapshot {
    return { ...this.snapshotValue };
  }

  async markActive(
    manifests: readonly PluginManifest[],
    skippedPlugins: ReadonlyArray<{ pluginId: string; reason: string }> = []
  ): Promise<void> {
    const effectiveFingerprint = fingerprintEffectivePluginRuntime(manifests);
    const activation = {
      consumerKey: this.consumerKey,
      processInstanceId: this.processInstanceId,
      loadedRevision: this.target.revision,
      loadedFingerprint: this.target.desiredFingerprint,
      effectiveFingerprint
    };
    if (workerChannel) {
      await workerChannel.call('ready', {
        ...activation, versions: Object.fromEntries(manifests.map(m => [m.pluginId, m.version]))
      }, {
        queues: registeredQueues(), functions: registeredFunctions(),
        priority: manifests.filter(m => m.queuePriority).map(m => m.pluginId)
      });
    } else await this.service.markActive(activation);
    this.snapshotValue = {
      ...this.snapshotValue,
      state: PluginRuntimeActivationState.ACTIVE,
      loadedRevision: this.target.revision,
      effectiveFingerprint,
      loadedPlugins: manifests.map((manifest) => ({
        pluginId: manifest.pluginId,
        version: manifest.version
      })),
      skippedPlugins: skippedPlugins.map((plugin) => ({ ...plugin })),
      lastError: null
    };
  }

  async markFailed(error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    this.stopMonitor();
    if (workerChannel && process.env.WAAP_PLUGIN_STAGE) {
      await workerChannel.call('stageFailed', message.slice(0, 500));
      return;
    }
    await this.service.markFailed({
      consumerKey: this.consumerKey,
      processInstanceId: this.processInstanceId,
      error: message
    });
    this.snapshotValue = {
      ...this.snapshotValue,
      state: PluginRuntimeActivationState.FAILED,
      lastError: message
    };
  }

  startMonitor(
    onActivationRequired: (desired: PluginRuntimeRevision) => void | Promise<void>,
    options: PluginRuntimeActivationMonitorOptions = {}
  ): void {
    if (this.timer) {
      return;
    }
    const pollIntervalMs = positiveInteger(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
    const heartbeatIntervalMs = positiveInteger(options.heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
    const poll = () => {
      if (this.pollInFlight || this.recycleRequested) {
        return;
      }
      this.pollInFlight = true;
      void this.poll(onActivationRequired, heartbeatIntervalMs, options.mayRecycle).finally(() => {
        this.pollInFlight = false;
      });
    };
    this.timer = setInterval(poll, pollIntervalMs);
    this.timer.unref?.();
    poll();
  }

  async markStopped(): Promise<void> {
    this.stopMonitor();
    if (!workerChannel) await this.service.markStopped(this.consumerKey, this.processInstanceId);
    this.snapshotValue = {
      ...this.snapshotValue,
      state: PluginRuntimeActivationState.STOPPED
    };
  }

  async markDraining(): Promise<void> {
    this.stopMonitor();
    await this.service.markDraining({
      consumerKey: this.consumerKey,
      consumerKind: this.consumerKind,
      processInstanceId: this.processInstanceId,
      ...(this.runtimeBindingId ? { runtimeBindingId: this.runtimeBindingId } : {}),
      ...(this.whatsAppAccountId ? { whatsAppAccountId: this.whatsAppAccountId } : {})
    });
    this.snapshotValue = {
      ...this.snapshotValue,
      state: PluginRuntimeActivationState.DRAINING
    };
  }

  stopMonitor(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Lets the lifecycle broker label the coming exit as planned. Never blocks the recycle. */
  private async announceRecycle(desired: PluginRuntimeRevision): Promise<void> {
    if (desired.revision <= this.target.revision) return;
    try {
      await this.service.markRecycleRequested({
        consumerKey: this.consumerKey,
        processInstanceId: this.processInstanceId,
        fromRevision: this.target.revision,
        toRevision: desired.revision
      });
    } catch (error) {
      this.logger.warn({
        error,
        consumerKey: this.consumerKey
      }, 'Could not record the planned plugin runtime recycle; the lifecycle broker will report the exit as unexpected');
    }
  }

  /** Whether the recycle may start now; a wait keeps the heartbeat going and is logged once per reason. */
  private async mayRecycleNow(
    desired: PluginRuntimeRevision,
    mayRecycle: PluginRuntimeActivationMonitorOptions['mayRecycle']
  ): Promise<boolean> {
    if (!mayRecycle) return true;
    let turn: { go: boolean; reason: string };
    try {
      turn = await mayRecycle(desired);
    } catch (error) {
      this.logger.warn({ error, consumerKey: this.consumerKey },
        'Could not check whether this runtime may recycle now; recycling without waiting');
      return true;
    }
    if (!turn.go && turn.reason !== this.recycleWaitReason) {
      this.logger.info({ consumerKey: this.consumerKey, desiredRevision: desired.revision, reason: turn.reason },
        'Plugin runtime recycle waits for its turn');
    } else if (turn.go && this.recycleWaitReason !== undefined) {
      this.logger.info({ consumerKey: this.consumerKey, desiredRevision: desired.revision, reason: turn.reason },
        'Plugin runtime recycle may go');
    }
    this.recycleWaitReason = turn.go ? undefined : turn.reason;
    return turn.go;
  }

  private async poll(
    onActivationRequired: (desired: PluginRuntimeRevision) => void | Promise<void>,
    heartbeatIntervalMs: number,
    mayRecycle?: PluginRuntimeActivationMonitorOptions['mayRecycle']
  ): Promise<void> {
    try {
      const desired = await this.service.current();
      if (!desired) {
        return;
      }
      const activationPending = revisionRequiresRecycle(this.target, desired);
      this.snapshotValue = {
        ...this.snapshotValue,
        desiredRevision: desired.revision,
        activationPending,
        requestedAt: desired.requestedAt.toISOString(),
        activateAfter: desired.activateAfter.toISOString(),
        reason: desired.reason
      };
      if (workerChannel && Date.now() - this.lastHeartbeatAt >= heartbeatIntervalMs) {
        await this.service.heartbeat(this.consumerKey, this.processInstanceId);
        this.lastHeartbeatAt = Date.now();
      }
      if (workerChannel && (this.snapshotValue.state !== PluginRuntimeActivationState.ACTIVE ||
        (desired.revision === this.failedRevision && Date.now() < this.retryAfter))) return;
      if (activationPending && desired.activateAfter.getTime() <= Date.now() && await this.mayRecycleNow(desired, mayRecycle)) {
        this.recycleRequested = true;
        this.logger.info({
          consumerKey: this.consumerKey,
          consumerKind: this.consumerKind,
          runtimeBindingId: this.runtimeBindingId,
          whatsAppAccountId: this.whatsAppAccountId,
          loadedRevision: this.target.revision,
          desiredRevision: desired.revision,
          reason: desired.reason
        }, workerChannel ? 'Preparing replacement plugin worker' : 'Plugin runtime revision changed; requesting graceful process recycle');
        if (!workerChannel) await this.announceRecycle(desired);
        try {
          if (workerChannel) {
            // The candidate can spend longer than a heartbeat verifying immutable archives.
            const heartbeat = setInterval(() => { void this.service.heartbeat(this.consumerKey, this.processInstanceId)
              .catch(() => undefined); }, heartbeatIntervalMs);
            try { await workerChannel.call('replace', desired); } finally { clearInterval(heartbeat); }
          } else await onActivationRequired(desired);
        } catch (error) {
          this.recycleRequested = false;
          if (workerChannel) {
            const message = error instanceof Error ? error.message : String(error);
            this.failures = this.failedRevision === desired.revision ? this.failures + 1 : 1;
            this.failedRevision = desired.revision;
            this.retryAfter = Date.now() + Math.min(300_000, 10_000 * 2 ** (this.failures - 1));
            this.snapshotValue.lastError = message;
            await this.service.workerFailure(this.consumerKey, this.processInstanceId, message);
          }
          throw error;
        }
        return;
      }
      const now = Date.now();
      if (now - this.lastHeartbeatAt >= heartbeatIntervalMs) {
        await this.service.heartbeat(this.consumerKey, this.processInstanceId);
        this.lastHeartbeatAt = now;
      }
    } catch (error) {
      this.logger.warn({
        error,
        consumerKey: this.consumerKey
      }, 'Plugin runtime revision reconciliation failed');
    }
  }
}

/**
 * Fingerprints the complete durable installed-package inventory.
 * Policy is intentionally excluded: trust/checksum/source changes still bump
 * the global revision, while each consumer records its policy-filtered graph
 * separately as effectiveFingerprint.
 */
export async function loadInstalledPluginRuntimeFingerprint(db: PrismaClient): Promise<string> {
  const installations = await db.pluginInstallation.findMany({
    where: { status: PluginInstallationStatus.INSTALLED },
    orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }],
    select: {
      id: true,
      pluginId: true,
      version: true,
      status: true,
      checksumSha256: true,
      sourceKind: true,
      trustLevel: true
    }
  });
  return fingerprintInstalledPluginRuntimeInventory(installations);
}

export function fingerprintEffectivePluginRuntime(manifests: readonly PluginManifest[]): string {
  return fingerprintPluginRuntimeInventory(manifests.map((manifest) => ({
    pluginId: manifest.pluginId,
    version: manifest.version,
    sourceIdentity: `${manifest.pluginId}@${manifest.version}`,
    sourceKind: 'ACTIVE',
    trustLevel: 'ACTIVE',
    loadable: true
  })));
}

export function revisionRequiresRecycle(
  loaded: PluginRuntimeTargetRevision,
  desired: Pick<PluginRuntimeRevision, 'revision' | 'desiredFingerprint'>
): boolean {
  return loaded.revision !== desired.revision || loaded.desiredFingerprint !== desired.desiredFingerprint;
}

function snapshotFor(input: {
  consumerKey: string;
  processInstanceId: string;
  state: PluginRuntimeActivationState;
  target: PluginRuntimeTargetRevision;
  desired: PluginRuntimeRevision;
  effectiveFingerprint: string | null;
  lastError: string | null;
}): PluginRuntimeActivationSnapshot {
  return {
    consumerKey: input.consumerKey,
    processInstanceId: input.processInstanceId,
    state: input.state,
    targetRevision: input.target.revision,
    loadedRevision: null,
    desiredRevision: input.desired.revision,
    activationPending: revisionRequiresRecycle(input.target, input.desired),
    requestedAt: input.desired.requestedAt.toISOString(),
    activateAfter: input.desired.activateAfter.toISOString(),
    reason: input.desired.reason,
    effectiveFingerprint: input.effectiveFingerprint,
    loadedPlugins: [],
    skippedPlugins: [],
    lastError: input.lastError
  };
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fallback;
}

function consumerKindLabel(kind: PluginRuntimeConsumerKind): string {
  return kind === 'ACCOUNT_RUNTIME' ? 'account runtime' : 'standalone worker';
}
