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

/**
 * The providers WABP knows. whatsmeow is the only WhatsApp transport (Baileys was removed on 12-09): there is no
 * primary to choose and no provider order.
 */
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
  // It stays registered because stored provider links still name it.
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
