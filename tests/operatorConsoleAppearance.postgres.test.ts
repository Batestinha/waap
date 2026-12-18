import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { expect, it } from 'vitest';
import { OperatorAppearanceService } from '../src/platform/operatorConsole/appearance';
import type { OperatorConsolePrincipal } from '../src/platform/operatorConsole/authProvider';

const databaseUrl = process.env.WABP_APPEARANCE_TEST_DATABASE_URL;
it.skipIf(!databaseUrl)('isolates local and OIDC operators and updates BotSetting profiles atomically', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl! });
  const principal: OperatorConsolePrincipal = { schemaVersion: 1, applicationKey: 'operator-console', origin: 'https://test.invalid',
    provider: 'local', operatorId: `local:${randomUUID()}`, displayName: 'Fixture operator', authorizationKind: 'owner',
    accountStatus: 'ACTIVE', permissions: { launch: true, full: true } };
  const request = {} as FastifyRequest;
  try {
    const appearance = new OperatorAppearanceService(db, { issuer: 'https://oidc.test.invalid/one' });
    const otherIssuer = new OperatorAppearanceService(db, { issuer: 'https://oidc.test.invalid/two' });
    const defaults = await appearance.get(principal, request);
    expect(defaults).toEqual({ phone: { theme: 'system' }, desktop: { theme: 'system', density: 'compact' } });
    await appearance.patch(principal, request, 'desktop', { theme: 'dark' });
    await Promise.all([
      appearance.patch(principal, request, 'desktop', { density: 'comfortable' }),
      appearance.patch(principal, request, 'phone', { theme: 'light' })]);
    expect(await appearance.get(principal, request)).toEqual({ phone: { theme: 'light' },
      desktop: { theme: 'light', density: 'comfortable' } });
    const oidc = { ...principal, provider: 'oidc' as const };
    await appearance.patch(oidc, request, 'phone', { theme: "light" });
    expect(await otherIssuer.get(oidc, request)).toEqual(defaults);
    expect(await appearance.get({ ...principal, operatorId: `local:${randomUUID()}` }, request)).toEqual(defaults);
    const auditRows = await db.auditLog.findMany({ where: { action: 'operator_console.appearance.updated',
      targetJson: { equals: { operatorId: principal.operatorId } } } });
    expect(auditRows).toHaveLength(4);
  } finally { await db.$disconnect(); }
});
