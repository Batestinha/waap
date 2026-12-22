import { createHash } from 'node:crypto';
import {
  PluginRuntimeActivationState,
  PluginRuntimeConsumerKind,
  PluginInstallationStatus,
  Prisma,
  type PluginInstallation,
  type PluginRuntimeActivation,
  type PluginRuntimeRevision,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../db/prisma';

export const GLOBAL_PLUGIN_RUNTIME_REVISION_ID = 'global';

const PLUGIN_RUNTIME_REVISION_LOCK_NAMESPACE = 6_114_027;

export interface PluginRuntimeInventoryIdentity {
  pluginId: string;
  version: string;
  /**
   * Immutable package identity, such as an installation id or a bundled
   * plugin build identity. A mutable filesystem path must not be used here.
   */
  sourceIdentity: string;
  checksumSha256?: string | undefined;
  sourceKind: string;
  trustLevel: string;
  /** Global installation eligibility, not a consumer-specific trust policy decision. */
  loadable: boolean;
}

export type InstalledPluginRuntimeInventoryRow = Pick<
  PluginInstallation,
  'id' | 'pluginId' | 'version' | 'status' | 'checksumSha256' | 'sourceKind' | 'trustLevel'
>;

export interface EnsurePluginRuntimeRevisionInput {
  desiredFingerprint: string;
  reason: string;
  changeMetadata?: Prisma.InputJsonObject | undefined;
  requestedBy?: string | undefined;
  activateAfter?: Date | undefined;
}

export interface RequestPluginRuntimeChangeInput extends EnsurePluginRuntimeRevisionInput {
  /** Force a new process generation even when executable inventory is unchanged. */
  force?: boolean | undefined;
}

export interface PluginRuntimeRevisionChange {
  desired: PluginRuntimeRevision;
  revisionChanged: boolean;
  scheduleChanged: boolean;
  coalesced: boolean;
}

export interface PluginRuntimeTargetRevision {
  revision: number;
  desiredFingerprint: string;
}

export interface MarkPluginRuntimeLoadingInput {
  consumerKey: string;
  consumerKind: PluginRuntimeConsumerKind;
  processInstanceId: string;
  runtimeBindingId?: string | undefined;
  whatsAppAccountId?: string | undefined;
  target?: PluginRuntimeTargetRevision | undefined;
}

export const workerInventoryKey = (consumerKey: string) => 'plugin.worker.inventory.' + consumerKey;

export interface MarkPluginRuntimeActiveInput {
  versions?: Record<string, string>;
  consumerKey: string;
  processInstanceId: string;
  loadedRevision: number;
  loadedFingerprint: string;
  /** Fingerprint of the policy-filtered plugins actually active in this process. */
  effectiveFingerprint?: string | undefined;
}

async function saveWorkerInventory(tx: Prisma.TransactionClient, input: MarkPluginRuntimeActiveInput) {
  if (!input.versions) return;
  const key = workerInventoryKey(input.consumerKey);
  const valueJson = { generation: input.processInstanceId, versions: input.versions };
  await tx.botSetting.upsert({ where: { key }, create: { key, valueJson }, update: { valueJson } });
}

export interface MarkPluginRuntimeFailedInput {
  consumerKey: string;
  processInstanceId: string;
  error: string;
}

export interface MarkPluginRuntimeDrainingInput {
  consumerKey: string;
  consumerKind: PluginRuntimeConsumerKind;
  processInstanceId: string;
  runtimeBindingId?: string | undefined;
  whatsAppAccountId?: string | undefined;
}

export interface MarkPluginRuntimeRecycleRequestedInput {
  consumerKey: string;
  processInstanceId: string;
  fromRevision: number;
  toRevision: number;
}

export interface PluginRuntimeActivationFilter {
  consumerKind?: PluginRuntimeConsumerKind | undefined;
  runtimeBindingId?: string | undefined;
  whatsAppAccountId?: string | undefined;
}

export interface ListLaggingPluginRuntimeActivationsInput extends PluginRuntimeActivationFilter {
  at?: Date | undefined;
  includeBeforeActivateAfter?: boolean | undefined;
}

export class PluginRuntimeActivationOwnershipError extends Error {
  constructor(consumerKey: string, processInstanceId: string) {
    super(`Plugin runtime activation ${consumerKey} is not owned by process ${processInstanceId}.`);
    this.name = 'PluginRuntimeActivationOwnershipError';
  }
}

/**
 * Durable desired-vs-loaded coordination for plugin executable inventory.
 *
 * The singleton revision is global because PluginInstallation is global. An
 * activation is current process state for one account runtime or standalone
 * worker. Revision is authoritative; fingerprints prevent accidental
 * coalescing across different immutable package inventories.
 */
export class PluginRuntimeRevisionService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly now: () => Date = () => new Date()
  ) {}

  current(): Promise<PluginRuntimeRevision | null> {
    return this.db.pluginRuntimeRevision.findUnique({
      where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID }
    });
  }

  async ensure(input: EnsurePluginRuntimeRevisionInput): Promise<PluginRuntimeRevisionChange> {
    const normalized = normalizeRevisionInput(input, this.now());
    return this.withRevisionLock(async (tx) => {
      const existing = await tx.pluginRuntimeRevision.findUnique({
        where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID }
      });
      if (existing) {
        if (existing.desiredFingerprint !== normalized.desiredFingerprint) {
          const activateAfter = laterDate(existing.activateAfter, normalized.activateAfter);
          const desired = await tx.pluginRuntimeRevision.update({
            where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID },
            data: {
              revision: { increment: 1 },
              desiredFingerprint: normalized.desiredFingerprint,
              reason: normalized.reason,
              changeMetadataJson: normalized.changeMetadata,
              requestedBy: normalized.requestedBy,
              requestedAt: normalized.requestedAt,
              activateAfter
            }
          });
          return {
            desired,
            revisionChanged: true,
            scheduleChanged: activateAfter.getTime() !== existing.activateAfter.getTime(),
            coalesced: false
          };
        }
        return {
          desired: existing,
          revisionChanged: false,
          scheduleChanged: false,
          coalesced: true
        };
      }
      const desired = await tx.pluginRuntimeRevision.create({
        data: revisionCreateData(normalized)
      });
      return {
        desired,
        revisionChanged: true,
        scheduleChanged: true,
        coalesced: false
      };
    });
  }

  async requestChange(input: RequestPluginRuntimeChangeInput): Promise<PluginRuntimeRevisionChange> {
    const requestedAt = this.now();
    const normalized = normalizeRevisionInput(input, requestedAt);
    return this.withRevisionLock(async (tx) => {
      const current = await tx.pluginRuntimeRevision.findUnique({
        where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID }
      });
      if (!current) {
        const desired = await tx.pluginRuntimeRevision.create({
          data: revisionCreateData(normalized)
        });
        return {
          desired,
          revisionChanged: true,
          scheduleChanged: true,
          coalesced: false
        };
      }

      const activateAfter = laterDate(current.activateAfter, normalized.activateAfter);
      const sameInventory = current.desiredFingerprint === normalized.desiredFingerprint;
      if (sameInventory && input.force !== true) {
        const scheduleChanged = activateAfter.getTime() !== current.activateAfter.getTime();
        if (!scheduleChanged) {
          return {
            desired: current,
            revisionChanged: false,
            scheduleChanged: false,
            coalesced: true
          };
        }
        const desired = await tx.pluginRuntimeRevision.update({
          where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID },
          data: {
            activateAfter,
            requestedAt,
            reason: normalized.reason,
            changeMetadataJson: normalized.changeMetadata,
            requestedBy: normalized.requestedBy
          }
        });
        return {
          desired,
          revisionChanged: false,
          scheduleChanged: true,
          coalesced: true
        };
      }

      const desired = await tx.pluginRuntimeRevision.update({
        where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID },
        data: {
          revision: { increment: 1 },
          desiredFingerprint: normalized.desiredFingerprint,
          reason: normalized.reason,
          changeMetadataJson: normalized.changeMetadata,
          requestedBy: normalized.requestedBy,
          requestedAt,
          activateAfter
        }
      });
      return {
        desired,
        revisionChanged: true,
        scheduleChanged: activateAfter.getTime() !== current.activateAfter.getTime(),
        coalesced: false
      };
    });
  }

  async markLoading(input: MarkPluginRuntimeLoadingInput): Promise<PluginRuntimeActivation> {
    const consumerKey = requiredText(input.consumerKey, 'consumerKey');
    const processInstanceId = requiredText(input.processInstanceId, 'processInstanceId');
    const target = input.target ?? await this.requiredCurrentTarget();
    assertRevision(target.revision);
    const targetFingerprint = requiredText(target.desiredFingerprint, 'target desiredFingerprint');
    const now = this.now();
    return this.db.$transaction(async (tx) => {
      const activation = await tx.pluginRuntimeActivation.upsert({
        where: { consumerKey },
        create: {
          consumerKey,
          consumerKind: input.consumerKind,
          runtimeBindingId: optionalText(input.runtimeBindingId),
          whatsAppAccountId: optionalText(input.whatsAppAccountId),
          processInstanceId,
          targetRevision: target.revision,
          targetFingerprint,
          loadedRevision: null,
          loadedFingerprint: null,
          effectiveFingerprint: null,
          state: PluginRuntimeActivationState.LOADING,
          startedAt: now,
          heartbeatAt: now,
          activatedAt: null,
          failedAt: null,
          stoppedAt: null,
          lastError: null
        },
        update: {
          consumerKind: input.consumerKind,
          runtimeBindingId: optionalText(input.runtimeBindingId),
          whatsAppAccountId: optionalText(input.whatsAppAccountId),
          processInstanceId,
          targetRevision: target.revision,
          targetFingerprint,
          loadedRevision: null,
          loadedFingerprint: null,
          effectiveFingerprint: null,
          state: PluginRuntimeActivationState.LOADING,
          startedAt: now,
          heartbeatAt: now,
          activatedAt: null,
          failedAt: null,
          stoppedAt: null,
          lastError: null
        }
      });
      await tx.pluginRuntimeDrainAck.upsert({
        where: { consumerKey_processInstanceId: { consumerKey, processInstanceId } },
        create: {
          consumerKey,
          consumerKind: input.consumerKind,
          runtimeBindingId: optionalText(input.runtimeBindingId),
          whatsAppAccountId: optionalText(input.whatsAppAccountId),
          processInstanceId,
          startedAt: now,
          heartbeatAt: now,
          drainingAt: null,
          stoppedAt: null
        },
        update: {
          consumerKind: input.consumerKind,
          runtimeBindingId: optionalText(input.runtimeBindingId),
          whatsAppAccountId: optionalText(input.whatsAppAccountId),
          heartbeatAt: now
        }
      });
      return activation;
    });
  }

  /** Include a staged reader in concurrent removal snapshots before it opens any plugin files. */
  async registerCandidate(consumerKey: string, previous: string, processInstanceId: string): Promise<void> {
    const owner = await this.db.pluginRuntimeActivation.findUniqueOrThrow({ where: { consumerKey } });
    if (owner.processInstanceId !== previous || owner.state !== PluginRuntimeActivationState.ACTIVE)
      throw new PluginRuntimeActivationOwnershipError(consumerKey, previous);
    const now = this.now();
    await this.db.pluginRuntimeDrainAck.create({ data: {
      consumerKey, consumerKind: owner.consumerKind, processInstanceId,
      runtimeBindingId: owner.runtimeBindingId, whatsAppAccountId: owner.whatsAppAccountId, startedAt: now, heartbeatAt: now
    } });
  }

  /** Publish the new owner and its effective inventory atomically. */
  async promoteWorker(previous: string, input: MarkPluginRuntimeActiveInput, budgetMs: number): Promise<void> {
    await this.withRevisionLock(async tx => {
      const current = await tx.pluginRuntimeRevision.findUniqueOrThrow({ where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID } });
      if (current.revision !== input.loadedRevision || current.desiredFingerprint !== input.loadedFingerprint ||
        current.activateAfter > this.now()) throw new Error('Plugin activation was superseded');
      const inventory = await tx.pluginInstallation.findMany({
        where: { status: PluginInstallationStatus.INSTALLED },
        select: { id: true, pluginId: true, version: true, checksumSha256: true, sourceKind: true, trustLevel: true, status: true }
      });
      if (fingerprintInstalledPluginRuntimeInventory(inventory) !== input.loadedFingerprint)
        throw new Error('Plugin inventory changed during activation');
      const now = this.now();
      const worker = await this.updateOwnedActivation(input.consumerKey, previous, { state: PluginRuntimeActivationState.ACTIVE }, {
        processInstanceId: input.processInstanceId, targetRevision: input.loadedRevision,
        targetFingerprint: input.loadedFingerprint, loadedRevision: input.loadedRevision,
        loadedFingerprint: input.loadedFingerprint, effectiveFingerprint: input.effectiveFingerprint ?? null,
        state: PluginRuntimeActivationState.ACTIVE, startedAt: now, heartbeatAt: now,
        activatedAt: now, failedAt: null, stoppedAt: null, lastError: null
      }, tx);
      await saveWorkerInventory(tx, input);
      await tx.pluginRuntimeDrainAck.update({
        where: { consumerKey_processInstanceId: { consumerKey: worker.consumerKey, processInstanceId: worker.processInstanceId } },
        data: { heartbeatAt: now }
      });
    }, { maxWait: Math.floor(budgetMs / 4), timeout: Math.floor(budgetMs * 0.7) });
  }

  async workerFailure(consumerKey: string, processInstanceId: string, error: string): Promise<void> {
    await this.db.pluginRuntimeActivation.updateMany({ where: { consumerKey, processInstanceId },
      data: { lastError: error.slice(0, 500), failedAt: this.now() } });
  }

  async markActive(input: MarkPluginRuntimeActiveInput): Promise<PluginRuntimeActivation> {
    assertRevision(input.loadedRevision);
    const loadedFingerprint = requiredText(input.loadedFingerprint, 'loadedFingerprint');
    const now = this.now();
    return this.db.$transaction(async (tx) => {
      const activation = await this.updateOwnedActivation(
        input.consumerKey,
        input.processInstanceId,
        {
          targetRevision: input.loadedRevision,
          targetFingerprint: loadedFingerprint
        },
        {
          loadedRevision: input.loadedRevision,
          loadedFingerprint,
          effectiveFingerprint: optionalText(input.effectiveFingerprint),
          state: PluginRuntimeActivationState.ACTIVE,
          heartbeatAt: now,
          activatedAt: now,
          failedAt: null,
          stoppedAt: null,
          lastError: null
        },
        tx
      );
      await saveWorkerInventory(tx, input);
      await tx.pluginRuntimeDrainAck.update({
        where: {
          consumerKey_processInstanceId: {
            consumerKey: input.consumerKey,
            processInstanceId: input.processInstanceId
          }
        },
        data: { heartbeatAt: now }
      });
      return activation;
    });
  }

  async markFailed(input: MarkPluginRuntimeFailedInput): Promise<PluginRuntimeActivation> {
    const now = this.now();
    return this.updateOwnedActivation(input.consumerKey, input.processInstanceId, {}, {
      state: PluginRuntimeActivationState.FAILED,
      heartbeatAt: now,
      failedAt: now,
      stoppedAt: null,
      lastError: requiredText(input.error, 'error')
    });
  }

  async markDraining(input: MarkPluginRuntimeDrainingInput): Promise<void> {
    const consumerKey = requiredText(input.consumerKey, 'consumerKey');
    const processInstanceId = requiredText(input.processInstanceId, 'processInstanceId');
    const now = this.now();
    await this.db.$transaction(async (tx) => {
      await tx.pluginRuntimeDrainAck.update({
        where: {
          consumerKey_processInstanceId: {
            consumerKey,
            processInstanceId
          }
        },
        data: { heartbeatAt: now, drainingAt: now }
      });
      await tx.pluginRuntimeActivation.updateMany({
        where: { consumerKey, processInstanceId },
        data: {
          state: PluginRuntimeActivationState.DRAINING,
          heartbeatAt: now,
          stoppedAt: null
        }
      });
    });
  }

  /**
   * Records, on this process's own acknowledgement, that it is about to exit for a
   * newer revision. It only labels the exit for the lifecycle broker; restarts and
   * drains behave the same whether or not it was written.
   */
  async markRecycleRequested(input: MarkPluginRuntimeRecycleRequestedInput): Promise<void> {
    assertRevision(input.fromRevision);
    assertRevision(input.toRevision);
    if (input.toRevision <= input.fromRevision) throw new Error('A planned recycle must move to a newer revision.');
    await this.db.pluginRuntimeDrainAck.updateMany({
      where: {
        consumerKey: requiredText(input.consumerKey, 'consumerKey'),
        processInstanceId: requiredText(input.processInstanceId, 'processInstanceId')
      },
      data: { recycleFromRevision: input.fromRevision, recycleRevision: input.toRevision, recycleRequestedAt: this.now() }
    });
  }

  async markStopped(consumerKey: string, processInstanceId: string): Promise<void> {
    const now = this.now();
    await this.db.$transaction(async (tx) => {
      // The process-keyed acknowledgement is authoritative. A replacement may
      // already own the mutable consumer activation by the time the old process
      // finishes draining, so acknowledging the old PID must not depend on that
      // activation row still being owned by it.
      await tx.pluginRuntimeDrainAck.update({
        where: {
          consumerKey_processInstanceId: { consumerKey, processInstanceId }
        },
        data: { heartbeatAt: now, stoppedAt: now }
      });
      await tx.pluginRuntimeActivation.updateMany({
        where: { consumerKey, processInstanceId },
        data: {
          state: PluginRuntimeActivationState.STOPPED,
          heartbeatAt: now,
          stoppedAt: now
        }
      });
    });
  }

  async heartbeat(consumerKey: string, processInstanceId: string): Promise<PluginRuntimeActivation> {
    const now = this.now();
    return this.db.$transaction(async (tx) => {
      const activation = await this.updateOwnedActivation(consumerKey, processInstanceId, {}, {
        heartbeatAt: now
      }, tx);
      await tx.pluginRuntimeDrainAck.update({
        where: { consumerKey_processInstanceId: { consumerKey, processInstanceId } },
        data: { heartbeatAt: now }
      });
      return activation;
    });
  }

  listActivations(filter: PluginRuntimeActivationFilter = {}): Promise<PluginRuntimeActivation[]> {
    return this.db.pluginRuntimeActivation.findMany({
      where: activationFilterWhere(filter),
      orderBy: [{ consumerKind: 'asc' }, { consumerKey: 'asc' }]
    });
  }

  async listLagging(
    input: ListLaggingPluginRuntimeActivationsInput = {}
  ): Promise<PluginRuntimeActivation[]> {
    const desired = await this.current();
    if (!desired) {
      return [];
    }
    const at = input.at ?? this.now();
    if (input.includeBeforeActivateAfter !== true && at.getTime() < desired.activateAfter.getTime()) {
      return [];
    }
    return this.db.pluginRuntimeActivation.findMany({
      where: {
        ...activationFilterWhere(input),
        OR: [
          { state: { not: PluginRuntimeActivationState.ACTIVE } },
          { loadedRevision: null },
          { loadedRevision: { not: desired.revision } },
          { loadedFingerprint: null },
          { loadedFingerprint: { not: desired.desiredFingerprint } }
        ]
      },
      orderBy: [{ consumerKind: 'asc' }, { consumerKey: 'asc' }]
    });
  }

  private async requiredCurrentTarget(): Promise<PluginRuntimeTargetRevision> {
    const desired = await this.current();
    if (!desired) {
      throw new Error('Plugin runtime desired revision has not been initialized.');
    }
    return {
      revision: desired.revision,
      desiredFingerprint: desired.desiredFingerprint
    };
  }

  private async updateOwnedActivation(
    rawConsumerKey: string,
    rawProcessInstanceId: string,
    additionalWhere: Prisma.PluginRuntimeActivationWhereInput,
    data: Prisma.PluginRuntimeActivationUpdateManyMutationInput,
    client: Pick<PrismaClient, 'pluginRuntimeActivation'> | Prisma.TransactionClient = this.db
  ): Promise<PluginRuntimeActivation> {
    const consumerKey = requiredText(rawConsumerKey, 'consumerKey');
    const processInstanceId = requiredText(rawProcessInstanceId, 'processInstanceId');
    const result = await client.pluginRuntimeActivation.updateMany({
      where: {
        consumerKey,
        processInstanceId,
        ...additionalWhere
      },
      data
    });
    if (result.count !== 1) {
      throw new PluginRuntimeActivationOwnershipError(consumerKey, processInstanceId);
    }
    const activation = await client.pluginRuntimeActivation.findUnique({ where: { consumerKey } });
    if (!activation || activation.processInstanceId !== (typeof data.processInstanceId === 'string' ? data.processInstanceId : processInstanceId)) {
      throw new PluginRuntimeActivationOwnershipError(consumerKey, processInstanceId);
    }
    return activation;
  }

  private async withRevisionLock<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>,
    limits = { maxWait: 10_000, timeout: 30_000 }): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${GLOBAL_PLUGIN_RUNTIME_REVISION_ID}, ${PLUGIN_RUNTIME_REVISION_LOCK_NAMESPACE}::bigint))`
      );
      return operation(tx);
    }, limits);
  }
}

export function accountRuntimePluginConsumerKey(runtimeBindingId: string): string {
  return `account-runtime:${requiredText(runtimeBindingId, 'runtimeBindingId')}`;
}

export function standaloneWorkerPluginConsumerKey(runtimeBindingId: string): string {
  return `standalone-worker:${requiredText(runtimeBindingId, 'runtimeBindingId')}`;
}

export function fingerprintPluginRuntimeInventory(
  inventory: readonly PluginRuntimeInventoryIdentity[]
): string {
  const normalized = inventory.map((entry) => ({
    pluginId: requiredText(entry.pluginId, 'pluginId'),
    version: requiredText(entry.version, 'version'),
    sourceIdentity: requiredText(entry.sourceIdentity, 'sourceIdentity'),
    checksumSha256: optionalText(entry.checksumSha256)?.toLowerCase() ?? null,
    sourceKind: requiredText(entry.sourceKind, 'sourceKind'),
    trustLevel: requiredText(entry.trustLevel, 'trustLevel'),
    loadable: entry.loadable
  })).sort((left, right) => inventoryIdentityKey(left).localeCompare(inventoryIdentityKey(right)));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Fingerprints global installed-package identity without applying an account
 * runtime's policy. Trust remains part of the identity so a trust change
 * advances the desired revision, while each consumer can report a distinct
 * effectiveFingerprint after applying its own load policy.
 */
export function fingerprintInstalledPluginRuntimeInventory(
  installations: readonly InstalledPluginRuntimeInventoryRow[]
): string {
  return fingerprintPluginRuntimeInventory(
    installations
      .filter((installation) => installation.status === PluginInstallationStatus.INSTALLED)
      .map((installation) => ({
        pluginId: installation.pluginId,
        version: installation.version,
        sourceIdentity: installation.id,
        ...(installation.checksumSha256 ? { checksumSha256: installation.checksumSha256 } : {}),
        sourceKind: installation.sourceKind,
        trustLevel: installation.trustLevel,
        loadable: true
      }))
  );
}

function inventoryIdentityKey(entry: {
  pluginId: string;
  version: string;
  sourceIdentity: string;
}): string {
  return `${entry.pluginId}\u0000${entry.version}\u0000${entry.sourceIdentity}`;
}

function revisionCreateData(input: NormalizedRevisionInput): Prisma.PluginRuntimeRevisionCreateInput {
  return {
    id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID,
    revision: 1,
    desiredFingerprint: input.desiredFingerprint,
    reason: input.reason,
    changeMetadataJson: input.changeMetadata,
    requestedBy: input.requestedBy,
    requestedAt: input.requestedAt,
    activateAfter: input.activateAfter
  };
}

interface NormalizedRevisionInput {
  desiredFingerprint: string;
  reason: string;
  changeMetadata: Prisma.InputJsonObject;
  requestedBy: string | null;
  requestedAt: Date;
  activateAfter: Date;
}

function normalizeRevisionInput(
  input: EnsurePluginRuntimeRevisionInput,
  requestedAt: Date
): NormalizedRevisionInput {
  assertValidDate(requestedAt, 'requestedAt');
  const activateAfter = input.activateAfter ?? requestedAt;
  assertValidDate(activateAfter, 'activateAfter');
  return {
    desiredFingerprint: requiredText(input.desiredFingerprint, 'desiredFingerprint'),
    reason: requiredText(input.reason, 'reason'),
    changeMetadata: input.changeMetadata ?? {},
    requestedBy: optionalText(input.requestedBy),
    requestedAt,
    activateAfter: laterDate(requestedAt, activateAfter)
  };
}

function activationFilterWhere(filter: PluginRuntimeActivationFilter): Prisma.PluginRuntimeActivationWhereInput {
  return {
    ...(filter.consumerKind ? { consumerKind: filter.consumerKind } : {}),
    ...(filter.runtimeBindingId ? { runtimeBindingId: requiredText(filter.runtimeBindingId, 'runtimeBindingId') } : {}),
    ...(filter.whatsAppAccountId ? { whatsAppAccountId: requiredText(filter.whatsAppAccountId, 'whatsAppAccountId') } : {})
  };
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }
  return normalized;
}

function optionalText(value: string | undefined): string | null {
  const normalized = value?.trim();
  return normalized || null;
}

function assertRevision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('Plugin runtime revision must be a positive safe integer.');
  }
}

function assertValidDate(value: Date, label: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(`${label} must be a valid Date.`);
  }
}

function laterDate(left: Date, right: Date): Date {
  return left.getTime() >= right.getTime() ? left : right;
}
