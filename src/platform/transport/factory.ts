import type { AppConfig } from '../config/runtimeConfig';
import {
  BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES,
  transportCapabilitySet
} from './capabilities';
import { createTransportRouter, type TransportProviderBinding } from './router';
import type { TransportAdapter } from './transportTypes';
import { BaileysAdapter } from './baileysAdapter';
import { WhatsmeowRpcAdapter } from './whatsmeowRpcAdapter';
import { transportProviderDefaultOrder, transportProviderKind, transportProviderLabel } from './providerRegistry';
import type { TransportProviderMethodPolicy } from './methodPolicy';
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
import type { ReadArchivedGroupHistory } from './groupHistoryBundle';

export interface CreateRuntimeTransportOptions {
  expectedAccountPhoneNumber?: string | undefined;
  createNewWhatsmeowDevice?: boolean | undefined;
  isIngressOpen?: (() => boolean) | undefined;
  groupControlPolicy: () => GroupControlGovernorPolicy | Promise<GroupControlGovernorPolicy>;
  /** Account-wide private message limits. Every runtime that sends for an account must pass these. */
  privateMessagePolicy?: (() => PrivateMessageSafetyPolicy | Promise<PrivateMessageSafetyPolicy>) | undefined;
  /** Whether the person has ever written to this account privately. */
  isKnownPrivateContact?: ((chatId: string) => Promise<boolean>) | undefined;
  /** A person's saved addresses (phone number and @lid), so "one message until they reply" counts per person. */
  privateChatAliases?: ((chatId: string) => Promise<readonly string[]>) | undefined;
  /** The chat archive, for native history shares after a restart emptied the live sessions' caches. */
  readArchivedGroupHistory?: ReadArchivedGroupHistory | undefined;
  providerEventModes?: Partial<Record<string, TransportProviderBinding['eventMode']>> | undefined;
  methodPolicy?: TransportProviderMethodPolicy | undefined;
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

export function createRuntimeTransport(config: AppConfig, options: CreateRuntimeTransportOptions): TransportAdapter {
  const primaryProviderId = config.WA_PRIMARY_TRANSPORT_PROVIDER;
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
  const privateMessageSafety = options.privateMessagePolicy && options.isKnownPrivateContact
    ? new PrivateMessageSafety({
        accountId: config.WHATSAPP_ACCOUNT_ID,
        store: createRedisPrivateMessageSafetyStore(config.REDIS_URL),
        policy: options.privateMessagePolicy,
        isKnownContact: options.isKnownPrivateContact,
        chatAliases: options.privateChatAliases,
        logger
      })
    : undefined;
  setActivePrivateMessageSafety(privateMessageSafety);
  const baileys: BaileysAdapter = new BaileysAdapter(config, {
    identityAddresses: options.identityAddresses,
    // Linked history: the live group text the native whatsmeow session holds for the same account.
    readLinkedGroupHistory: async (chatId, limit) => {
      const messages = await whatsmeow.getChatMessages(chatId, { limit });
      return { account: await whatsmeow.getCurrentBotWid(), messages };
    },
    readArchivedGroupHistory: options.readArchivedGroupHistory,
    nativeGroupMutationPacer: featureNativeGroupMutations
  });
  const whatsmeow = new WhatsmeowRpcAdapter(config, {
    expectedAccountPhoneNumber: options.expectedAccountPhoneNumber,
    createNewDevice: options.createNewWhatsmeowDevice,
    nativeGroupMutationPolicy,
    isIngressOpen: options.isIngressOpen,
    identityAddresses: options.identityAddresses,
    nativeGroupMutationPacer: featureNativeGroupMutations,
    readArchivedGroupHistory: options.readArchivedGroupHistory
  });
  const transport: TransportAdapter = createTransportRouter([
    createWhatsmeowTransportProvider(whatsmeow, options.providerEventModes?.whatsmeow, 'hybrid'),
    createBaileysFeatureTransportProvider(
      baileys,
      options.providerEventModes?.baileys
    )
  ], {
    mode: 'hybrid',
    primaryProviderId,
    methodPolicy: options.methodPolicy,
    identityAddresses: options.identityAddresses,
    groupControlGovernor,
    privateMessageSafety,
    closeNativeGroupMutationPacer: () => featureNativeGroupMutations.close()
  });
  return transport;
}

export function createBaileysFeatureTransportProvider(
  adapter: TransportAdapter,
  eventMode?: TransportProviderBinding['eventMode'] | undefined
): TransportProviderBinding {
  return {
    id: 'baileys',
    adapter,
    capabilities: transportCapabilitySet(BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES),
    label: transportProviderLabel('baileys'),
    kind: transportProviderKind('baileys'),
    primaryEligible: true,
    linkable: true,
    defaultOrder: transportProviderDefaultOrder('baileys'),
    eagerStart: true,
    eventMode
  };
}

export function createWhatsmeowTransportProvider(
  adapter: TransportAdapter,
  eventMode?: TransportProviderBinding['eventMode'] | undefined,
  capabilityMode: 'daemon' | 'hybrid' = 'daemon'
): TransportProviderBinding {
  return {
    id: 'whatsmeow',
    adapter,
    capabilities: transportCapabilitySet(
      capabilityMode === 'hybrid'
        ? WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES
        : WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES
    ),
    label: transportProviderLabel('whatsmeow'),
    kind: transportProviderKind('whatsmeow'),
    primaryEligible: true,
    linkable: true,
    defaultOrder: transportProviderDefaultOrder('whatsmeow'),
    eventMode
  };
}
