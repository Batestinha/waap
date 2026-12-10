import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanionRoutes } from '../src/platform/operatorConsole/companionRoutes';
import { IdentityChannel, type IdentityStatus, type SeparateIdentities } from '../src/platform/operatorConsole/primaryDeviceIdentities';

describe('companion exit policy', () => {
  let directory: string;
  let mode: SeparateIdentities;
  let routes: CompanionRoutes;
  const companion = { slot: 1, routeKey: 'key', targetNumber: null, manualExit: null, account: null, session: null };
  const update = vi.fn();
  const findMany = vi.fn(async () => [companion]);

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'wabp-companion-policy-'));
    mode = 'until-full';
    update.mockClear();
    findMany.mockClear();
    const channel = new IdentityChannel(directory);
    const exit: NonNullable<IdentityStatus['exitList']>[number] = {
      name: 'free', up: true, system: false, assigned: [], identities: [], handshakeAt: null, problem: null
    };
    vi.spyOn(channel, 'status').mockResolvedValue({
      format: 1, at: new Date().toISOString(), applied: null, identities: {}, problem: null,
      exitList: [exit, { ...exit, name: 'taken', identities: ['com.whatsapp@10'] },
        { ...exit, name: 'reserved', assigned: ['WABP companion 2'] },
        { ...exit, name: 'mine', assigned: ['WABP companion 1'] }],
      exits: { on: true, up: 4, free: 1, whenFull: 'share' }
    });
    routes = new CompanionRoutes({
      botSetting: { findUnique: async () => ({ valueJson: { businessShare: 100, appSharing: 'always',
        separateIdentities: mode, accounts: {}, revision: 1, updatedAt: null } }) },
      whatsmeowRouteRevision: { findUniqueOrThrow: async () => ({ revision: 6n }) },
      whatsmeowCompanion: { findMany, findUnique: async () => companion, update }
    } as unknown as PrismaClient, channel);
  });

  afterEach(async () => {
    await rm(directory, { force: true, recursive: true });
  });

  it('publishes the account identity mode even when the account mappings did not change', async () => {
    const policy = async () => JSON.parse(await readFile(join(directory, 'companion-policy.json'), 'utf8'));
    await routes.sync();
    expect(await policy()).toMatchObject({ revision: '6', identityMode: 'until-full' });
    await routes.sync();
    expect(findMany).toHaveBeenCalledTimes(1);
    mode = 'always';
    await routes.sync();
    expect(await policy()).toMatchObject({ revision: '6', identityMode: 'always' });
    await writeFile(join(directory, 'companion-status.json'), JSON.stringify({
      format: 1, revision: '6', identityMode: 'until-full', at: new Date().toISOString(),
      accounts: { 1: { route: 'host', state: 'ready', source: 'manual', detail: 'previous setting' } }
    }));
    expect((await routes.view(null, 'session'))?.state).toBe('unknown');
  });

  it('uses the same mode for external route choices and updates', async () => {
    expect((await routes.view(null, 'session'))?.exits).toEqual(['host', 'free', 'mine']);
    await expect(routes.setManual(null, 'session', { exit: 'taken' })).rejects.toMatchObject({ statusCode: 409 });
    mode = 'never';
    expect((await routes.view(null, 'session'))?.exits).toEqual(['host']);
    await expect(routes.setManual(null, 'session', { exit: 'free' })).rejects.toMatchObject({ statusCode: 409 });
    await routes.setManual(null, 'session', { exit: 'host' });
    mode = 'always';
    expect((await routes.view(null, 'session'))?.exits).toEqual(['free', 'mine']);
    await expect(routes.setManual(null, 'session', { exit: 'host' })).rejects.toMatchObject({ statusCode: 409 });
    await routes.setManual(null, 'session', { exit: 'mine' });
    expect(update.mock.calls.map(([request]) => request.data.manualExit)).toEqual(['host', 'mine']);
  });
});
