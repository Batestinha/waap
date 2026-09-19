import type { AppConfig } from '../config/runtimeConfig';
import { parseCanonicalHttpsIssuer } from '../identity/clientCredentialsTokenProvider';

export function chatArchiveWebConfigFromAppConfig(config: Pick<AppConfig,
  'TOPOMARE_CHATARCHIVE_MODE' | 'TOPOMARE_CHATARCHIVE_PUBLIC_URL' | 'TOPOMARE_CHATARCHIVE_SCOPE_IDS' |
  'TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID' | 'TOPOMARE_OIDC_ISSUER'>) {
  if (config.TOPOMARE_CHATARCHIVE_MODE !== 'active') return undefined;
  const issuer = parseCanonicalHttpsIssuer(config.TOPOMARE_OIDC_ISSUER ?? '');
  const clientId = config.TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID?.trim() ?? '';
  const allowedScopeIds = [...new Set(config.TOPOMARE_CHATARCHIVE_SCOPE_IDS ?? [])];
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/u.test(clientId) || !allowedScopeIds.length) {
    throw new Error('Active Chat Archive requires its dedicated service client and explicit scope allowlist.');
  }
  const url = new URL(config.TOPOMARE_CHATARCHIVE_PUBLIC_URL ?? '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Active Chat Archive requires a canonical HTTPS public origin.');
  }
  return { issuer, clientId, allowedScopeIds, publicUrl: url.origin };
}
