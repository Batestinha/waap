import {
  BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES,
  TRANSPORT_METHOD_NAMES,
  WEB_FEATURE_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES,
  type TransportMethodName
} from './capabilities';

export type TransportProviderKind = 'mock' | 'socket' | 'web' | 'feature';

export interface TransportProviderMetadata {
  id: string;
  label: string;
  kind: TransportProviderKind;
  primaryEligible: boolean;
  linkable: boolean;
  defaultOrder: number;
  capabilities: readonly TransportMethodName[];
}

export const DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID = 'whatsmeow';

export const BUILTIN_TRANSPORT_PROVIDERS = [
  {
    id: 'whatsmeow',
    label: 'whatsmeow',
    kind: 'socket',
    primaryEligible: true,
    linkable: true,
    defaultOrder: 10,
    capabilities: WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES
  },
  {
    id: 'baileys',
    label: 'Baileys',
    kind: 'socket',
    primaryEligible: true,
    linkable: true,
    defaultOrder: 20,
    capabilities: BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES
  },
  {
    id: 'web',
    label: 'whatsapp-web.js',
    kind: 'web',
    primaryEligible: false,
    linkable: true,
    defaultOrder: 100,
    capabilities: WEB_FEATURE_TRANSPORT_METHOD_NAMES
  },
  {
    id: 'mock',
    label: 'Mock',
    kind: 'mock',
    primaryEligible: false,
    linkable: false,
    defaultOrder: 1000,
    capabilities: TRANSPORT_METHOD_NAMES
  }
] as const satisfies readonly TransportProviderMetadata[];

export function transportProviderMetadata(providerId: string): TransportProviderMetadata | undefined {
  return BUILTIN_TRANSPORT_PROVIDERS.find((provider) => provider.id === providerId);
}

export function transportProviderMetadataOrDefault(providerId: string): TransportProviderMetadata {
  return transportProviderMetadata(providerId) ?? {
    id: providerId,
    label: providerId,
    kind: isPrimaryEligibleTransportProviderId(providerId) ? 'socket' : 'feature',
    primaryEligible: isPrimaryEligibleTransportProviderId(providerId),
    linkable: true,
    defaultOrder: 500,
    capabilities: []
  };
}

export function transportProviderCapabilities(providerId: string): readonly TransportMethodName[] {
  return transportProviderMetadata(providerId)?.capabilities ?? [];
}

export function transportProviderLabel(providerId: string): string {
  return transportProviderMetadata(providerId)?.label ?? providerId;
}

export function transportProviderKind(providerId: string): TransportProviderKind {
  return transportProviderMetadata(providerId)?.kind ?? 'socket';
}

export function transportProviderDefaultOrder(providerId: string): number {
  return transportProviderMetadata(providerId)?.defaultOrder ?? 500;
}

export function isPrimaryEligibleTransportProviderId(providerId: string): boolean {
  const metadata = transportProviderMetadata(providerId);
  if (metadata) {
    return metadata.primaryEligible;
  }
  return providerId !== 'mock' && providerId !== 'web';
}

export function isLinkableTransportProviderId(providerId: string): boolean {
  return transportProviderMetadata(providerId)?.linkable ?? true;
}

export function primaryEligibleTransportProviders(
  providers: readonly TransportProviderMetadata[] = BUILTIN_TRANSPORT_PROVIDERS
): TransportProviderMetadata[] {
  return providers
    .filter((provider) => provider.primaryEligible)
    .sort((left, right) => left.defaultOrder - right.defaultOrder || left.label.localeCompare(right.label));
}

export function linkableTransportProviders(
  providers: readonly TransportProviderMetadata[] = BUILTIN_TRANSPORT_PROVIDERS
): TransportProviderMetadata[] {
  return providers
    .filter((provider) => provider.linkable)
    .sort((left, right) => left.defaultOrder - right.defaultOrder || left.label.localeCompare(right.label));
}

export function compareTransportProvidersForRuntimeOrder(
  primaryProviderId: string,
  left: TransportProviderMetadata,
  right: TransportProviderMetadata
): number {
  return transportProviderRuntimeTier(primaryProviderId, left) - transportProviderRuntimeTier(primaryProviderId, right) ||
    left.defaultOrder - right.defaultOrder ||
    left.label.localeCompare(right.label) ||
    left.id.localeCompare(right.id);
}

export function orderedRuntimeTransportProviders(
  primaryProviderId: string,
  providers: readonly TransportProviderMetadata[] = BUILTIN_TRANSPORT_PROVIDERS
): TransportProviderMetadata[] {
  return providers
    .filter((provider) => provider.linkable)
    .sort((left, right) => compareTransportProvidersForRuntimeOrder(primaryProviderId, left, right));
}

function transportProviderRuntimeTier(primaryProviderId: string, provider: TransportProviderMetadata): number {
  if (provider.id === primaryProviderId) {
    return 0;
  }
  if (provider.kind === 'socket' || provider.primaryEligible) {
    return 1;
  }
  if (provider.kind === 'web') {
    return 2;
  }
  if (provider.kind === 'feature') {
    return 3;
  }
  return 4;
}

export function normalizeTransportProviderId(raw: unknown, fallback = DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID): string {
  const value = String(raw ?? '').trim();
  if (!value) {
    return fallback;
  }
  return value;
}
