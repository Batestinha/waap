import type { AppConfig } from '../config/runtimeConfig';
import { parseCanonicalHttpsIssuer } from '../identity/clientCredentialsTokenProvider';

/**
 * Issuer of the federated links WABP records itself when a member signs in to WABP's own archive site with a
 * one-time link from the bot. A fixed identifier on a reserved, never-resolvable domain (RFC 2606): it names
 * "signed in through WhatsApp at this installation", not a server to contact.
 */
export const NATIVE_ARCHIVE_ISSUER = 'https://whatsapp-sign-in.wabp.invalid/archive';

export interface ChatArchiveWebConfig {
  /** topomare: Topomare's site calls the read API with a Topomare machine token; native: WABP serves the site. */
  mode: 'topomare' | 'native';
  issuer: string;
  clientId: string;
  /** Topomare: the explicit allowlist. Native: every non-global scope of the account (refreshed by the runtime). */
  allowedScopeIds: string[];
  publicUrl: string;
}

export function chatArchiveWebConfigFromAppConfig(config: Pick<AppConfig,
  'TOPOMARE_CHATARCHIVE_MODE' | 'TOPOMARE_CHATARCHIVE_PUBLIC_URL' | 'TOPOMARE_CHATARCHIVE_SCOPE_IDS' |
  'TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID' | 'TOPOMARE_OIDC_ISSUER'> & { WABP_ARCHIVE_PUBLIC_URL?: string | undefined }): ChatArchiveWebConfig | undefined {
  if (config.TOPOMARE_CHATARCHIVE_MODE === 'active') {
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
    return { mode: 'topomare', issuer, clientId, allowedScopeIds, publicUrl: url.origin };
  }
  const nativeUrl = config.WABP_ARCHIVE_PUBLIC_URL?.trim();
  if (!nativeUrl) return undefined;
  return { mode: 'native', issuer: NATIVE_ARCHIVE_ISSUER, clientId: '', allowedScopeIds: [], publicUrl: nativeArchiveOrigin(nativeUrl) };
}

/** WABP's own archive site origin: a bare http(s) origin (http only for loopback, LAN or tailnet installs). */
export function nativeArchiveOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('WABP_ARCHIVE_PUBLIC_URL must be an absolute http(s) origin.');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash
    || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('WABP_ARCHIVE_PUBLIC_URL must be a bare http(s) origin, without path, query or credentials.');
  }
  return url.origin;
}
