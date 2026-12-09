import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient, BotProfileKind } from '@prisma/client';
import { resolveWorkspaceOtpMessageSettings } from '../src/platform/integrations/topomareMfaWhatsapp/messageSettings';

function setup(scopes: Array<{ id: string; kind: BotProfileKind }>, configs: Record<string, Record<string, unknown>>) {
  const findMany = vi.fn().mockResolvedValue(scopes);
  const resolveConfig = vi.fn(async (_pluginId: string, scopeId: string) => ({ config: { enabled: true, websiteAccountAccess: true, ...configs[scopeId] } }));
  const run = () => resolveWorkspaceOtpMessageSettings({
    db: { botProfile: { findMany } } as unknown as Pick<PrismaClient, 'botProfile'>,
    whatsAppAccountId: 'account-fixture', pluginId: 'official.integration-manager', resolveConfig
  });
  return { run, findMany, resolveConfig };
}

describe('account OTP message settings', () => {
  it('uses an existing community scope when the account has no Global scope', async () => {
    const fixture = setup([{ id: 'community', kind: 'GROUP_BUNDLE' }], {
      community: { otpCodeSeparate: true, otpLoginExplanation: 'Custom explanation' }
    });
    expect(await fixture.run()).toMatchObject({ otpCodeSeparate: true, otpLoginExplanation: 'Custom explanation' });
    expect(fixture.findMany.mock.calls[0]?.[0].where).toEqual({ whatsAppAccountId: 'account-fixture', OR: [
      { kind: 'GLOBAL' }, { pluginInstances: { some: { pluginId: 'official.integration-manager', enabled: true } } }
    ] });
  });
  it('prefers the account Global scope over group overrides', async () => {
    const fixture = setup([{ id: 'community', kind: 'GROUP_BUNDLE' }, { id: 'global', kind: 'GLOBAL' }], {
      community: { otpCodeSeparate: true }, global: { otpCodeSeparate: false }
    });
    expect((await fixture.run()).otpCodeSeparate).toBe(false);
    expect(fixture.resolveConfig).toHaveBeenCalledTimes(1);
    expect(fixture.resolveConfig).toHaveBeenCalledWith('official.integration-manager', 'global');
  });
  it('accepts matching private-delivery settings across multiple enabled scopes', async () => {
    const fixture = setup([{ id: 'one', kind: 'GROUP_BUNDLE' }, { id: 'two', kind: 'SINGLE_GROUP' }], {
      one: { otpCodeSeparate: true, allowedCapabilities: ['one'] },
      two: { otpCodeSeparate: true, allowedCapabilities: ['two'] }
    });
    expect((await fixture.run()).otpCodeSeparate).toBe(true);
  });
  it('rejects conflicting account-wide modes instead of picking an arbitrary scope', async () => {
    const fixture = setup([{ id: 'one', kind: 'GROUP_BUNDLE' }, { id: 'two', kind: 'SINGLE_GROUP' }], {
      one: { otpCodeSeparate: true }, two: { otpCodeSeparate: false }
    });
    await expect(fixture.run()).rejects.toThrow('must match');
  });
  it('ignores inactive explanation overrides while combined mode is selected', async () => {
    const fixture = setup([{ id: 'one', kind: 'GROUP_BUNDLE' }, { id: 'two', kind: 'SINGLE_GROUP' }], {
      one: { otpLoginExplanation: 'Unused' }, two: {}
    });
    expect((await fixture.run()).otpCodeSeparate).toBe(false);
  });
  it('preserves combined delivery when no connector scope is configured', async () => {
    expect((await setup([], {}).run()).otpCodeSeparate).toBe(false);
  });
});
