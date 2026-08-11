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

export interface CreateRuntimeTransportOptions {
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
  return createTransportRouter([
    createWhatsmeowTransportProvider(
      new WhatsmeowRpcAdapter(config),
      options.providerEventModes?.whatsmeow,
      'hybrid'
    ),
    createBaileysFeatureTransportProvider(
      new BaileysAdapter(config, { identityAddresses: options.identityAddresses }),
      options.providerEventModes?.baileys
    ),
    createWebFeatureTransportProvider(
      new WhatsappWebJsAdapter(config),
      options.providerEventModes?.web ?? options.webFeatureEventMode
    )
  ], {
    mode: 'hybrid',
    primaryProviderId,
    lazyProviderIdleTimeoutMs: config.WA_WEB_FEATURE_IDLE_TIMEOUT_MS,
    methodPolicy: options.methodPolicy,
    identityAddresses: options.identityAddresses
  });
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
