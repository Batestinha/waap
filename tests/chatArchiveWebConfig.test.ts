import { describe, expect, it } from 'vitest';
import { chatArchiveWebConfigFromAppConfig } from '../src/platform/chatArchive/chatArchiveWebConfig';

const active = { TOPOMARE_CHATARCHIVE_MODE: 'active' as const, TOPOMARE_OIDC_ISSUER: 'https://auth.topomare.de/realms/topomare',
  TOPOMARE_CHATARCHIVE_PUBLIC_URL: 'https://chatarchive.topomare.de', TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID: 'chatarchive-bff', TOPOMARE_CHATARCHIVE_SCOPE_IDS: ['scope'] };
describe('archive runtime configuration', () => {
  it('requires a dedicated client, explicit scopes and canonical HTTPS origin before activation', () => {
    expect(chatArchiveWebConfigFromAppConfig({ TOPOMARE_OIDC_ISSUER: '' })).toBeUndefined();
    expect(chatArchiveWebConfigFromAppConfig(active)).toMatchObject({ publicUrl: active.TOPOMARE_CHATARCHIVE_PUBLIC_URL, allowedScopeIds: ['scope'] });
    expect(() => chatArchiveWebConfigFromAppConfig({ ...active, TOPOMARE_CHATARCHIVE_SCOPE_IDS: [] })).toThrow();
    expect(() => chatArchiveWebConfigFromAppConfig({ ...active, TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID: '' })).toThrow();
    for (const origin of ['http://chatarchive.topomare.de', 'https://user@chatarchive.topomare.de', 'https://chatarchive.topomare.de/path', 'https://chatarchive.topomare.de/?code=secret']) {
      expect(() => chatArchiveWebConfigFromAppConfig({ ...active, TOPOMARE_CHATARCHIVE_PUBLIC_URL: origin })).toThrow();
    }
  });
});
