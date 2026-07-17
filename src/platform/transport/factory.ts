import type { AppConfig } from '../config/runtimeConfig';
import {
  WEB_FEATURE_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES,
  transportCapabilitySet
} from './capabilities';
import { createTransportRouter, type TransportProviderBinding } from './router';
import { MockTransportAdapter, type KnownGroup, type TransportAdapter } from './transportTypes';
import { WhatsappWebJsAdapter } from './whatsappAdapter';
import { WhatsmeowRpcAdapter } from './whatsmeowRpcAdapter';

export interface CreateRuntimeTransportOptions {
  mockBotWid?: string | undefined;
  mockGroups?: KnownGroup[] | undefined;
  webFeatureEventMode?: TransportProviderBinding['eventMode'] | undefined;
}

export function createRuntimeTransport(config: AppConfig, options: CreateRuntimeTransportOptions = {}): TransportAdapter {
  if (!config.ENABLE_WHATSAPP_RUNTIME) {
    return new MockTransportAdapter(
      options.mockBotWid ?? 'bot@mock',
      options.mockGroups ?? []
    );
  }
  if (config.WA_TRANSPORT_MODE === 'hybrid') {
    return createTransportRouter([
      createWhatsmeowTransportProvider(new WhatsmeowRpcAdapter(config), 'full', 'hybrid'),
      createWebFeatureTransportProvider(new WhatsappWebJsAdapter(config), options.webFeatureEventMode)
    ], { mode: 'hybrid', lazyProviderIdleTimeoutMs: config.WA_WEB_FEATURE_IDLE_TIMEOUT_MS });
  }
  return createTransportRouter([
    createWhatsmeowTransportProvider(new WhatsmeowRpcAdapter(config), 'full', 'daemon')
  ], { mode: 'whatsmeow' });
}

export function createWebFeatureTransportProvider(
  adapter: TransportAdapter,
  eventMode: TransportProviderBinding['eventMode'] = 'silent'
): TransportProviderBinding {
  return {
    id: 'web',
    adapter,
    capabilities: transportCapabilitySet(WEB_FEATURE_TRANSPORT_METHOD_NAMES),
    eventMode
  };
}

export function createWhatsmeowTransportProvider(
  adapter: TransportAdapter,
  eventMode: TransportProviderBinding['eventMode'] = 'full',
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
    eventMode
  };
}
