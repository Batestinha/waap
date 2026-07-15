import type { AppConfig } from '../config/runtimeConfig';
import {
  TRANSPORT_METHOD_NAMES,
  WEB_FEATURE_TRANSPORT_METHOD_NAMES,
  transportCapabilitySet
} from './capabilities';
import { createTransportRouter, type TransportProviderBinding } from './router';
import { MockTransportAdapter, type KnownGroup, type TransportAdapter } from './transportTypes';
import { WhatsappWebJsAdapter } from './whatsappAdapter';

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
  return createTransportRouter([
    createWebPrimaryTransportProvider(new WhatsappWebJsAdapter(config))
  ]);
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
