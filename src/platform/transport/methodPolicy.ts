import type { TransportMethodName, TransportProviderId } from './capabilities';

export interface TransportProviderMethodPolicy {
  disabled?: Partial<Record<TransportProviderId, readonly TransportMethodName[]>> | undefined;
  preferences?: Partial<Record<TransportMethodName, readonly TransportProviderId[]>> | undefined;
}

export const EMPTY_TRANSPORT_PROVIDER_METHOD_POLICY: TransportProviderMethodPolicy = {};
