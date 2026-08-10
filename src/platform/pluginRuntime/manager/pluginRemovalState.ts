import {
  PluginInstallationStatus,
  PluginRuntimeActivationState,
  type PluginRuntimeActivation,
  type PrismaClient
} from '@prisma/client';
import { z } from 'zod';

export const PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS = 45_000;

export const pluginRemovalConsumerSnapshotSchema = z.object({
  consumerKey: z.string().trim().min(1),
  consumerKind: z.enum(['ACCOUNT_RUNTIME', 'STANDALONE_WORKER']),
  processInstanceId: z.string().trim().min(1),
  runtimeBindingId: z.string().trim().min(1).nullable(),
  whatsAppAccountId: z.string().trim().min(1).nullable()
}).strict();

export const pluginRemovalStateSchema = z.object({
  schemaVersion: z.literal(1),
  generation: z.string().trim().min(1),
  requestedAt: z.string().datetime(),
  purgeData: z.boolean(),
  requiresOwnedDataAcks: z.boolean(),
  force: z.boolean(),
  disabledPlugins: z.array(z.string().trim().min(1)),
  accountIds: z.array(z.string().trim().min(1)),
  consumers: z.array(pluginRemovalConsumerSnapshotSchema),
  cleanup: z.discriminatedUnion('state', [
    z.object({ state: z.literal('pending') }).strict(),
    z.object({
      state: z.literal('completed'),
      completedAt: z.string().datetime(),
      purgedDatabaseFiles: z.number().int().nonnegative(),
      purgedDatabaseBytes: z.number().int().nonnegative()
    }).strict()
  ]),
  abandonedConsumers: z.array(z.object({
    consumerKey: z.string().trim().min(1),
    processInstanceId: z.string().trim().min(1),
    abandonedAt: z.string().datetime(),
    actorIdentityId: z.string().trim().min(1)
  }).strict()),
  target: z.object({
    revision: z.number().int().positive(),
    fingerprint: z.string().trim().min(1)
  }).strict().optional()
}).strict();

export type PluginRemovalState = z.infer<typeof pluginRemovalStateSchema>;

export interface PluginRemovalPendingConsumer {
  consumerKey: string;
  expectedProcessInstanceId: string;
  observedProcessInstanceId?: string | undefined;
  observedState?: string | undefined;
  detail: string;
}

export interface PluginRemovalPendingAccount {
  whatsAppAccountId: string;
  detail: string;
}

export type PluginRemovalQuiescenceResult =
  | { kind: 'ready' }
  | {
      kind: 'pending';
      consumers: PluginRemovalPendingConsumer[];
      accounts: PluginRemovalPendingAccount[];
    };

export interface PluginRemovalQuiescenceInput {
  pluginInstallationId: string;
  state: PluginRemovalState;
}

export type PluginRemovalCoordinator = (
  input: PluginRemovalQuiescenceInput
) => Promise<PluginRemovalQuiescenceResult>;

export function createDurablePluginRemovalCoordinator(
  db: PrismaClient,
  options: { now?: (() => Date) | undefined; freshnessMs?: number | undefined } = {}
): PluginRemovalCoordinator {
  const now = options.now ?? (() => new Date());
  const freshnessMs = options.freshnessMs ?? PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS;
  return async ({ pluginInstallationId, state }) => {
    const installation = await db.pluginInstallation.findUnique({
      where: { id: pluginInstallationId },
      select: { status: true }
    });
    if (installation?.status !== PluginInstallationStatus.REMOVING) {
      throw new Error(`Plugin installation ${pluginInstallationId} is not in REMOVING state.`);
    }
    if (!state.target) {
      return {
        kind: 'pending',
        consumers: state.consumers.map((consumer) => ({
          consumerKey: consumer.consumerKey,
          expectedProcessInstanceId: consumer.processInstanceId,
          detail: 'The removal runtime revision has not been persisted.'
        })),
        accounts: []
      };
    }
    const [activations, drainAcks, accountAcks] = await Promise.all([
      db.pluginRuntimeActivation.findMany({
        where: { consumerKey: { in: state.consumers.map((consumer) => consumer.consumerKey) } }
      }),
      db.pluginRuntimeDrainAck.findMany({
        where: {
          consumerKey: { in: state.consumers.map((consumer) => consumer.consumerKey) },
          stoppedAt: { not: null }
        }
      }),
      state.requiresOwnedDataAcks && state.accountIds.length > 0
        ? db.pluginRemovalAccountAck.findMany({
            where: {
              pluginInstallationId,
              whatsAppAccountId: { in: state.accountIds }
            }
          })
        : Promise.resolve([])
    ]);
    const byConsumerKey = new Map(activations.map((activation) => [activation.consumerKey, activation]));
    const stoppedProcessKeys = new Set(
      drainAcks.map((ack) => drainAckKey(ack.consumerKey, ack.processInstanceId))
    );
    const abandonedProcessKeys = new Set(
      state.abandonedConsumers.map((consumer) => drainAckKey(consumer.consumerKey, consumer.processInstanceId))
    );
    const freshnessCutoff = now().getTime() - freshnessMs;
    const pendingConsumers = state.consumers.flatMap((expected): PluginRemovalPendingConsumer[] => {
      const observed = byConsumerKey.get(expected.consumerKey);
      const stoppedAck = stoppedProcessKeys.has(drainAckKey(expected.consumerKey, expected.processInstanceId));
      if (abandonedProcessKeys.has(drainAckKey(expected.consumerKey, expected.processInstanceId))) {
        return [];
      }
      if (isConsumerDrainAcknowledged(expected.processInstanceId, state, observed, freshnessCutoff, stoppedAck)) {
        return [];
      }
      return [{
        consumerKey: expected.consumerKey,
        expectedProcessInstanceId: expected.processInstanceId,
        ...(observed ? {
          observedProcessInstanceId: observed.processInstanceId,
          observedState: observed.state
        } : {}),
        detail: removalConsumerPendingDetail(expected.processInstanceId, state, observed, freshnessCutoff, stoppedAck)
      }];
    });
    const acknowledgedAccounts = new Set(
      accountAcks
        .filter((ack) => ack.removalGeneration === state.generation)
        .map((ack) => ack.whatsAppAccountId)
    );
    const pendingAccounts = state.requiresOwnedDataAcks
      ? state.accountIds
          .filter((accountId) => !acknowledgedAccounts.has(accountId))
          .map((whatsAppAccountId) => ({
            whatsAppAccountId,
            detail: 'Awaiting account-local plugin-owned data cleanup acknowledgement.'
          }))
      : [];
    return pendingConsumers.length === 0 && pendingAccounts.length === 0
      ? { kind: 'ready' }
      : { kind: 'pending', consumers: pendingConsumers, accounts: pendingAccounts };
  };
}

function isConsumerDrainAcknowledged(
  expectedProcessInstanceId: string,
  state: PluginRemovalState,
  observed: PluginRuntimeActivation | undefined,
  freshnessCutoff: number,
  stoppedAck: boolean
): boolean {
  if (!observed || !stoppedAck) {
    return false;
  }
  if (
    observed.processInstanceId === expectedProcessInstanceId
    && observed.state === PluginRuntimeActivationState.STOPPED
  ) {
    return true;
  }
  if (observed.state === PluginRuntimeActivationState.STOPPED) {
    return true;
  }
  if (
    observed.processInstanceId === expectedProcessInstanceId
    || observed.state !== PluginRuntimeActivationState.ACTIVE
    || observed.heartbeatAt.getTime() < freshnessCutoff
    || observed.loadedRevision === null
    || observed.loadedRevision < state.target!.revision
  ) {
    return false;
  }
  return observed.loadedRevision > state.target!.revision
    || observed.loadedFingerprint === state.target!.fingerprint;
}

function removalConsumerPendingDetail(
  expectedProcessInstanceId: string,
  state: PluginRemovalState,
  observed: PluginRuntimeActivation | undefined,
  freshnessCutoff: number,
  stoppedAck: boolean
): string {
  if (!stoppedAck) {
    return 'The exact snapshotted process has not recorded a durable STOPPED acknowledgement.';
  }
  if (!observed) {
    return 'The snapshotted runtime consumer acknowledgement is missing.';
  }
  if (observed.processInstanceId === expectedProcessInstanceId) {
    return observed.state === PluginRuntimeActivationState.DRAINING
      ? 'The snapshotted runtime consumer is still draining.'
      : `The snapshotted runtime consumer has not acknowledged STOPPED (state ${observed.state}).`;
  }
  if (observed.state !== PluginRuntimeActivationState.ACTIVE) {
    return `The replacement runtime consumer is not ACTIVE (state ${observed.state}).`;
  }
  if (observed.heartbeatAt.getTime() < freshnessCutoff) {
    return 'The replacement runtime consumer heartbeat is stale.';
  }
  if (observed.loadedRevision === null || observed.loadedRevision < state.target!.revision) {
    return `The replacement runtime consumer has not loaded removal revision ${state.target!.revision}.`;
  }
  return observed.loadedRevision === state.target!.revision
    ? 'The replacement runtime consumer fingerprint does not match the removal target.'
    : 'The replacement runtime consumer has not acknowledged the removal target.';
}

function drainAckKey(consumerKey: string, processInstanceId: string): string {
  return `${consumerKey}\0${processInstanceId}`;
}
