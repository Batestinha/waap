import type { AppConfig } from '../config/runtimeConfig';
import {
  TRANSPORT_METHOD_NAMES,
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
}

export function createRuntimeTransport(config: AppConfig, options: CreateRuntimeTransportOptions = {}): TransportAdapter {
  if (!config.ENABLE_WHATSAPP_RUNTIME) {
    return new MockTransportAdapter(
      options.mockBotWid ?? 'bot@mock',
      options.mockGroups ?? []
    );
  }
  if (config.WA_TRANSPORT_MODE === 'whatsmeow') {
    return createTransportRouter([
      createWhatsmeowTransportProvider(new WhatsmeowRpcAdapter(config), 'full', 'daemon')
    ], { mode: 'whatsmeow' });
  }
  if (config.WA_TRANSPORT_MODE === 'hybrid') {
    return createTransportRouter([
      createWhatsmeowTransportProvider(new WhatsmeowRpcAdapter(config), 'silent', 'hybrid'),
      createWebPrimaryTransportProvider(new WhatsappWebJsAdapter(config))
    ], { mode: 'hybrid' });
  }
  return createTransportRouter([
    createWebPrimaryTransportProvider(new WhatsappWebJsAdapter(config))
  ], { mode: 'web' });
}

export function createWebPrimaryTransportProvider(adapter: TransportAdapter): TransportProviderBinding {
  return {
    id: 'web',
    adapter,
    capabilities: transportCapabilitySet(TRANSPORT_METHOD_NAMES),
    eventMode: 'full'
  };
}

export function createWebFeatureTransportProvider(adapter: TransportAdapter): TransportProviderBinding {
  return {
    id: 'web',
    adapter,
    capabilities: transportCapabilitySet(WEB_FEATURE_TRANSPORT_METHOD_NAMES),
    eventMode: 'silent'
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
