import {
  WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES,
  type TransportMethodName
} from './capabilities';

export type TransportProviderKind = 'socket' | 'web' | 'feature';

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
const TEST_ONLY_TRANSPORT_PROVIDER_IDS = new Set(['mock']);
/**
 * Providers WABP no longer has. Stored settings and session rows may still name them; they are never primary,
 * never linked. Baileys was removed on 12-09 after R1 moved its operations to whatsmeow.
 */
const RETIRED_TRANSPORT_PROVIDER_IDS: ReadonlySet<string> = new Set(['baileys']);

export const BUILTIN_TRANSPORT_PROVIDERS = [
  {
    id: 'whatsmeow',
    label: 'whatsmeow',
    kind: 'socket',
    primaryEligible: true,
    linkable: true,
    defaultOrder: 10,
    capabilities: WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES
  },
  // The operator console's WhatsApp Web viewer: a linked device of its own, not a bot transport. It routes no
  // transport methods and the bot runtime never starts, pairs or logs it out; the viewer links it itself.
  // It stays registered so its stored link keeps a label and it is never chosen as primary.
  {
    id: 'web',
    label: 'WhatsApp Web viewer',
    kind: 'web',
    primaryEligible: false,
    linkable: false,
    defaultOrder: 100,
    capabilities: []
  }
] as const satisfies readonly TransportProviderMetadata[];

export function transportProviderMetadata(providerId: string): TransportProviderMetadata | undefined {
  return BUILTIN_TRANSPORT_PROVIDERS.find((provider) => provider.id === providerId);
}

export function transportProviderMetadataOrDefault(providerId: string): TransportProviderMetadata {
  const primaryEligible = isPrimaryEligibleTransportProviderId(providerId);
  return transportProviderMetadata(providerId) ?? {
    id: providerId,
    label: providerId,
    kind: primaryEligible ? 'socket' : 'feature',
    primaryEligible,
    linkable: isLinkableTransportProviderId(providerId),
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
  return transportProviderMetadata(providerId)?.kind ?? (isPrimaryEligibleTransportProviderId(providerId) ? 'socket' : 'feature');
}

export function transportProviderDefaultOrder(providerId: string): number {
  return transportProviderMetadata(providerId)?.defaultOrder ?? 500;
}

export function isPrimaryEligibleTransportProviderId(providerId: string): boolean {
  return transportProviderMetadata(providerId)?.primaryEligible
    ?? (!isTestOnlyTransportProviderId(providerId) && !isRetiredTransportProviderId(providerId));
}

export function isLinkableTransportProviderId(providerId: string): boolean {
  return transportProviderMetadata(providerId)?.linkable
    ?? (!isTestOnlyTransportProviderId(providerId) && !isRetiredTransportProviderId(providerId));
}

function isTestOnlyTransportProviderId(providerId: string): boolean {
  return TEST_ONLY_TRANSPORT_PROVIDER_IDS.has(providerId);
}

export function isRetiredTransportProviderId(providerId: string): boolean {
  return RETIRED_TRANSPORT_PROVIDER_IDS.has(providerId);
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
  return 3;
}

export function normalizeTransportProviderId(raw: unknown, fallback = DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID): string {
  const value = String(raw ?? '').trim();
  if (!value) {
    return fallback;
  }
  return value;
}
