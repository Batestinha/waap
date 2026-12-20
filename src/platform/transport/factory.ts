import type { ChatStateObserver } from './chatStateEvents';
import type { PrismaClient } from '@prisma/client';
import { automationHold, observeRestriction, type RestrictionNotice } from './accountRestrictions';
import type { CompanionBinding } from '../whatsapp/companion';
import type { AppConfig } from '../config/runtimeConfig';
import {
  WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES,
  transportCapabilitySet
} from './capabilities';
import { createTransportRouter, type TransportProviderBinding } from './router';
import type { TransportAdapter } from './transportTypes';
import { WhatsmeowRpcAdapter } from './whatsmeowRpcAdapter';
import type { IdentityAddressService } from '../identity/identityAddressService';
import {
  createGroupControlGovernorRuntime,
  GroupControlGovernor,
  type GroupControlGovernorPolicy
} from './groupControlGovernor';
import { createRedisGroupControlBudgetStore } from './groupControlBudgetStore';
import { createRedisGroupControlCooldownStore } from './redisGroupControlCooldownStore';
import {
  createRedisPrivateMessageSafetyStore,
  PrivateMessageSafety,
  setActivePrivateMessageSafety,
  type PrivateMessageSafetyPolicy
} from './privateMessageSafety';
import { logger } from '../logging/logger';
import { NativeGroupMutationPacer } from './nativeGroupMutationPacer';
import { createPacedTransport, PaceGate } from './paceGate';
import { createRedisGroupSnapshotCache, type GroupSnapshotCache } from './groupSnapshotCache';
import type { ReadArchivedGroupHistory } from './groupHistoryBundle';
import type { ResolveSendQuote } from './sendQuote';

export interface CreateRuntimeTransportOptions {
  restrictionDb?: PrismaClient;
  companion?: CompanionBinding | undefined;
  expectedAccountPhoneNumber?: string | undefined;
  createNewWhatsmeowDevice?: boolean | undefined;
  chatStateObserver?: ChatStateObserver | undefined;
  onPictureChanged?: ((wid: string, removedAt?: Date) => Promise<void>) | undefined;
  isIngressOpen?: (() => boolean) | undefined;
  /** Allows cache-only reads by the account runtime. The transport closes this cache on shutdown. */
  groupSnapshots?: GroupSnapshotCache;
  groupControlPolicy: () => GroupControlGovernorPolicy | Promise<GroupControlGovernorPolicy>;
  /** Account-wide message limits. Without them the transport refuses every message (pace gate: nothing goes unpaced). */
  privateMessagePolicy?: (() => PrivateMessageSafetyPolicy | Promise<PrivateMessageSafetyPolicy>) | undefined;
  /** Whether a plugin has queue priority on this account (declared and granted): its work runs at the critical tier. */
  pluginQueuePriority?: ((pluginId: string) => boolean | Promise<boolean>) | undefined;
  /** Whether the person has ever written to this account privately. */
  isKnownPrivateContact?: ((chatId: string) => Promise<boolean>) | undefined;
  /** A person's saved addresses (phone number and @lid), so first-contact tracking counts per person. */
  privateChatAliases?: ((chatId: string) => Promise<readonly string[]>) | undefined;
  /** The chat archive, for native history shares after a restart emptied the live sessions' caches. */
  readArchivedGroupHistory?: ReadArchivedGroupHistory | undefined;
  resolveSendQuote?: ResolveSendQuote | undefined;
  identityAddresses: Pick<
    IdentityAddressService,
    | 'resolveDeliveryAddress'
    | 'resolveGroupParticipantAddress'
    | 'resolveStableIdentity'
    | 'resolveGroupParticipantEvidenceByIdentityId'
    | 'correlateGroupParticipantEvidence'
    | 'resolveMentionAddress'
  >;
}

/**
 * The only way a process gets a WhatsApp transport: the providers behind the router, behind the pace gate (user 12-09:
 * "the pacing can have no exceptions"; paceGate.ts).
 */
export function createRuntimeTransport(config: AppConfig, options: CreateRuntimeTransportOptions): TransportAdapter {
  const nativeGroupMutationPolicy = async () => {
    const policy = await options.groupControlPolicy();
    return {
      quietPeriodMs: policy.mutationSpacingMs,
      jitterMs: policy.spacingJitterMs
    };
  };
  const featureNativeGroupMutations = new NativeGroupMutationPacer({
    policy: nativeGroupMutationPolicy
  });
  const cooldownPersistence = createRedisGroupControlCooldownStore(config.REDIS_URL);
  // Human pace (Core API 0.3.61): hourly and daily budgets shared by every process of the account.
  const budgetStore = createRedisGroupControlBudgetStore(config.REDIS_URL, logger);
  const groupControlGovernor = createGroupControlGovernorRuntime(
    new GroupControlGovernor({
      accountId: config.WHATSAPP_ACCOUNT_ID,
      cooldownStore: cooldownPersistence.store,
      budgetStore,
      policy: options.groupControlPolicy,
      logger
    }),
    async () => {
      await Promise.all([cooldownPersistence.close(), budgetStore.close()]);
    }
  );
  const db = options.restrictionDb;
  const report = async (notice: RestrictionNotice) => {
    if (db) await observeRestriction(db, config.WHATSAPP_ACCOUNT_ID, notice);
  };
  const privateMessageSafety = options.privateMessagePolicy && options.isKnownPrivateContact
    ? new PrivateMessageSafety({
        accountId: config.WHATSAPP_ACCOUNT_ID,
        store: createRedisPrivateMessageSafetyStore(config.REDIS_URL),
        policy: options.privateMessagePolicy,
        onFirstContactPause: endsAt => report({ kind: 'first-contact', active: true, source: 'WAAP', endsAt }),
        isKnownContact: options.isKnownPrivateContact,
        chatAliases: options.privateChatAliases,
        logger
      })
    : undefined;
  setActivePrivateMessageSafety(privateMessageSafety);
  const whatsmeow = new WhatsmeowRpcAdapter(config, {
    companion: options.companion,
    expectedAccountPhoneNumber: options.expectedAccountPhoneNumber,
    createNewDevice: options.createNewWhatsmeowDevice,
    nativeGroupMutationPolicy,
    isIngressOpen: options.isIngressOpen,
    chatStateObserver: options.chatStateObserver,
    onPictureChanged: options.onPictureChanged,
    identityAddresses: options.identityAddresses,
    nativeGroupMutationPacer: featureNativeGroupMutations,
    readArchivedGroupHistory: options.readArchivedGroupHistory,
    resolveSendQuote: options.resolveSendQuote,
    onReachoutTimelock: async lock => {
      const kind = lock.temporary ? 'temporary' : lock.enforcementType === 'RESTRICT_ALL_COMPANIONS' ? 'linked' : 'reachout';
      if (kind === 'reachout') await privateMessageSafety?.noteReachoutTimelock(lock);
      await report({ kind, active: lock.active, source: 'whatsmeow', enforcementType: lock.enforcementType, endsAt: lock.endsAt });
    }
  });
  // whatsmeow is the only transport: nothing to choose, prefer or fall back to.
  const router: TransportAdapter = createTransportRouter(createWhatsmeowTransportProvider(whatsmeow), {
    identityAddresses: options.identityAddresses,
    closeNativeGroupMutationPacer: () => featureNativeGroupMutations.close()
  });
  const snapshots = options.groupSnapshots ?? createRedisGroupSnapshotCache(config.REDIS_URL);
  const gate = new PaceGate({
    accountId: config.WHATSAPP_ACCOUNT_ID,
    governor: groupControlGovernor,
    ...(db && { automationHold: () => automationHold(db, config.WHATSAPP_ACCOUNT_ID),
      onCooldown: (endsAt: number) => report({ kind: 'cooldown', active: true, source: 'WAAP', endsAt }) }),
    privateMessageSafety,
    budgetStore,
    policy: options.groupControlPolicy,
    snapshots,
    pluginQueuePriority: options.pluginQueuePriority,
    typing: true,
    currentBotWid: async () => whatsmeow.getCurrentBotWid(),
    logger
  });
  return createPacedTransport(router, gate, {
    close: async () => {
      const results = await Promise.allSettled([groupControlGovernor.close(), snapshots.close(),
        ...(privateMessageSafety ? [privateMessageSafety.close()] : [])]);
      const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'The pace gate failed to close.');
    }
  });
}

export function createWhatsmeowTransportProvider(adapter: TransportAdapter): TransportProviderBinding {
  return {
    id: 'whatsmeow',
    adapter,
    capabilities: transportCapabilitySet(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES)
  };
}
