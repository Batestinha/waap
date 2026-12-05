import type { AppConfig } from '../config/runtimeConfig';
import {
  BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES,
  WEB_FEATURE_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES,
  transportCapabilitySet
} from './capabilities';
import { createTransportRouter, type TransportProviderBinding } from './router';
import type { TransportAdapter } from './transportTypes';
import { BaileysAdapter } from './baileysAdapter';
import { WhatsappWebJsAdapter } from './whatsappAdapter';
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
import { createNativeRequestPacer } from './nativeRequestPacer';
import { NativeGroupMutationPacer } from './nativeGroupMutationPacer';

export interface CreateRuntimeTransportOptions {
  expectedAccountPhoneNumber?: string | undefined;
  createNewWhatsmeowDevice?: boolean | undefined;
  isIngressOpen?: (() => boolean) | undefined;
  groupControlPolicy: () => GroupControlGovernorPolicy | Promise<GroupControlGovernorPolicy>;
  /** Account-wide private message limits. Every runtime that sends for an account must pass these. */
  privateMessagePolicy?: (() => PrivateMessageSafetyPolicy | Promise<PrivateMessageSafetyPolicy>) | undefined;
  /** Whether the person has ever written to this account privately. */
  isKnownPrivateContact?: ((chatId: string) => Promise<boolean>) | undefined;
  webFeatureEventMode?: TransportProviderBinding['eventMode'] | undefined;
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
  const nativeRequestPacer = createNativeRequestPacer(config.REDIS_URL);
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
      nativeRequestPacer.close();
      await Promise.all([cooldownPersistence.close(), budgetStore.close()]);
    }
  );
  const privateMessageSafety = options.privateMessagePolicy && options.isKnownPrivateContact
    ? new PrivateMessageSafety({
        accountId: config.WHATSAPP_ACCOUNT_ID,
        store: createRedisPrivateMessageSafetyStore(config.REDIS_URL),
        policy: options.privateMessagePolicy,
        isKnownContact: options.isKnownPrivateContact,
        logger
      })
    : undefined;
  setActivePrivateMessageSafety(privateMessageSafety);
  const baileys: BaileysAdapter = new BaileysAdapter(config, {
    identityAddresses: options.identityAddresses,
    readLinkedGroupHistory: async (chatId, limit) => {
      const messages = await transport.getChatMessages(chatId, { limit, requiredProviderId: 'web' });
      return { account: await web.getCurrentBotWid(), messages };
    },
    nativeGroupMutationPacer: featureNativeGroupMutations
  });
  const web: WhatsappWebJsAdapter = new WhatsappWebJsAdapter(config, {
    acquireNativeRequestSlot:nativeRequestPacer.acquire,
    nativeGroupMutationPacer: featureNativeGroupMutations,
    prepareAddedGroupHistory: async (accountWid) => {
      const share = await baileys.prepareAddedGroupHistory(accountWid);
      return async (chatId, participants, count, startedAt) => {
        const nativeIds = await Promise.all(participants.map(wid => options.identityAddresses.resolveGroupParticipantAddress(wid, 'baileys')));
        return share(chatId, nativeIds, count, startedAt);
      };
    }
  });
  const transport: TransportAdapter = createTransportRouter([
    createWhatsmeowTransportProvider(
      new WhatsmeowRpcAdapter(config, {
        expectedAccountPhoneNumber: options.expectedAccountPhoneNumber,
        createNewDevice: options.createNewWhatsmeowDevice,
        nativeGroupMutationPolicy,
        isIngressOpen: options.isIngressOpen
      }),
      options.providerEventModes?.whatsmeow,
      'hybrid'
    ),
    createBaileysFeatureTransportProvider(
      baileys,
      options.providerEventModes?.baileys
    ),
    createWebFeatureTransportProvider(
      web,
      options.providerEventModes?.web ?? options.webFeatureEventMode
    )
  ], {
    mode: 'hybrid',
    primaryProviderId,
    lazyProviderIdleTimeoutMs: config.WA_WEB_FEATURE_IDLE_TIMEOUT_MS,
    methodPolicy: options.methodPolicy,
    identityAddresses: options.identityAddresses,
    groupControlGovernor,
    privateMessageSafety,
    acquireNativeRequestSlot: nativeRequestPacer.acquire,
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

export function createWebFeatureTransportProvider(
  adapter: TransportAdapter,
  eventMode: TransportProviderBinding['eventMode'] = 'silent'
): TransportProviderBinding {
  return {
    id: 'web',
    adapter,
    capabilities: transportCapabilitySet(WEB_FEATURE_TRANSPORT_METHOD_NAMES),
    label: transportProviderLabel('web'),
    kind: transportProviderKind('web'),
    primaryEligible: false,
    linkable: true,
    defaultOrder: transportProviderDefaultOrder('web'),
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
