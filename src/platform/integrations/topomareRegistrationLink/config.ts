import type { AppConfig } from '../../config/runtimeConfig';
import { parseCanonicalHttpsIssuer } from '../../identity/clientCredentialsTokenProvider';

export const TOPOMARE_REGISTRATION_LINK_PATH =
  '/v1/internal/topomare-registration/federated-link';

export interface TopomareRegistrationLinkOidcConfig {
  issuer: string;
  audience: string;
  clientId: string;
  providerNamespace: string;
}

export function topomareRegistrationLinkOidcConfigFromAppConfig(
  config: Pick<
    AppConfig,
    | 'TOPOMARE_OIDC_ISSUER'
    | 'TOPOMARE_WABP_PROVIDER_NAMESPACE'
    | 'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE'
    | 'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID'
  >
): TopomareRegistrationLinkOidcConfig | undefined {
  const audience = config.TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE?.trim() ?? '';
  const clientId = config.TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID?.trim() ?? '';
  if (audience === '' && clientId === '') return undefined;
  if (audience === '' || clientId === '') {
    throw new Error('Topomare registration-link audience and client ID must be supplied together.');
  }
  const issuer = config.TOPOMARE_OIDC_ISSUER?.trim() ?? '';
  const providerNamespace = config.TOPOMARE_WABP_PROVIDER_NAMESPACE?.trim() ?? '';
  if (issuer === '' || providerNamespace === '') {
    throw new Error('Topomare registration-link OIDC configuration requires the issuer and WABP provider namespace.');
  }
  for (const [name, value] of [
    ['TOPOMARE_WABP_PROVIDER_NAMESPACE', providerNamespace],
    ['TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE', audience],
    ['TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID', clientId]
  ] as const) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/u.test(value!)) {
      throw new Error(`${name} is invalid.`);
    }
  }
  if (audience !== 'topomare-api') {
    throw new Error('TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE must be topomare-api.');
  }
  return {
    issuer: parseCanonicalHttpsIssuer(issuer),
    providerNamespace,
    audience,
    clientId
  };
}
