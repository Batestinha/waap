import { describe, expect, it, vi } from 'vitest';
import { CREWS_SETTING_KEY } from '../src/platform/governance/crews/crewRegistry';
import {
  cachedCrewRoleDrain,
  CREW_RELAY_HEADER,
  CREW_ROLE_ENDPOINT_PATH,
  CREW_ROLE_SERVING_KEY_PREFIX,
  cachedCrewStanding,
  crewRolePreference,
  crewRoleStatus,
  crewServedAccounts,
  crewStanding,
  CrewRoleServingRecorder,
  readCrewRoleServing
} from '../src/platform/governance/crews/crewRoles';
import { createServer } from '../src/runtime/accountRuntime/httpServer';
import { parseAppConfigInput } from '../src/platform/config/runtimeConfig';

const EMPLOYER = 'bot-wa-employer';
const STANDBY = 'bot-wa-standby';
const WORKER = 'bot-wa-worker';
const SOLO = 'bot-wa-solo';

function db(workers: Array<{ bindingId: string; duties: string[] }> = [{ bindingId: STANDBY, duties: ['standby', 'privateMessages'] }]) {
  const settings = new Map<string, unknown>([[CREWS_SETTING_KEY, {
    version: 1,
    crews: [{ id: 'crew-1', employerBindingId: EMPLOYER, workers: workers.map((worker) => ({ ...worker, addedAt: 'x', addedBy: 'y' })), createdAt: 'x', createdBy: 'y' }]
  }]]);
  return {
    settings,
    crewRoster: { findUnique: vi.fn(async () => ({ valueJson: settings.get(CREWS_SETTING_KEY) })) },
    botSetting: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { key: where.key, valueJson: settings.get(where.key) } : null)),
      findMany: vi.fn(async ({ where }: { where: { key: { in: string[] } } }) =>
        where.key.in.filter((key) => settings.has(key)).map((key) => ({ key, valueJson: settings.get(key) }))),
      upsert: vi.fn(async ({ where, create, update }: { where: { key: string }; create: { valueJson: unknown }; update: { valueJson: unknown } }) => {
        settings.set(where.key, settings.has(where.key) ? update.valueJson : create.valueJson);
        return {};
      })
    },
    runtimeBinding: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        [EMPLOYER, STANDBY, WORKER].includes(where.id) ? { id: where.id, whatsAppAccountId: `acct-${where.id}` } : null)
    }
  };
}

describe('crew standing for crew roles', () => {
  it('prefers the employer, falls back to a standby worker and never uses a worker without the standby duty', async () => {
    const crews = db([{ bindingId: STANDBY, duties: ['standby'] }, { bindingId: WORKER, duties: ['privateMessages'] }]);
    const standings = await Promise.all([EMPLOYER, STANDBY, WORKER, SOLO].map((id) => crewStanding(crews as never, id)));
    expect(standings.map((standing) => standing.kind)).toEqual(['employer', 'standby', 'worker', 'solo']);
    expect(standings.map(crewRolePreference)).toEqual([0, 1, null, 0]);
  });

  it('serves the employer\'s account only from a standby', async () => {
    const crews = db();
    expect(await crewServedAccounts(crews as never, await crewStanding(crews as never, STANDBY)))
      .toEqual([{ bindingId: EMPLOYER, whatsAppAccountId: `acct-${EMPLOYER}` }]);
    expect(await crewServedAccounts(crews as never, await crewStanding(crews as never, EMPLOYER))).toEqual([]);
  });

  it('caches the standing for a few seconds', async () => {
    const crews = db();
    let now = 0;
    const standing = cachedCrewStanding(crews as never, STANDBY, 5_000, () => now);
    await standing();
    await standing();
    expect(crews.crewRoster.findUnique).toHaveBeenCalledTimes(1);
    now = 5_000;
    await standing();
    expect(crews.crewRoster.findUnique).toHaveBeenCalledTimes(2);
  });

  it('reports a worker without the standby duty as never ready, without asking the role', async () => {
    const roleReady = vi.fn(async () => true);
    const status = await crewRoleStatus({
      bindingId: WORKER, role: 'login-codes', roleReady,
      standing: async () => ({ kind: 'worker', crewId: 'crew-1', employerBindingId: EMPLOYER })
    });
    expect(status).toMatchObject({ ready: false, preference: null, standing: 'worker' });
    expect(roleReady).not.toHaveBeenCalled();
    const failing = await crewRoleStatus({
      bindingId: STANDBY, role: 'login-codes', roleReady: async () => { throw new Error('transport down'); },
      standing: async () => ({ kind: 'standby', crewId: 'crew-1', employerBindingId: EMPLOYER })
    });
    expect(failing).toMatchObject({ ready: false, preference: 1 });
  });

  it('answers not ready, and why, for a role an operator took the bot out of by hand', async () => {
    const roleReady = vi.fn(async () => true);
    const employer = async () => ({ kind: 'employer' as const, crewId: 'crew-1' });
    const status = await crewRoleStatus({ bindingId: EMPLOYER, role: 'login-codes', roleReady, standing: employer, drained: async () => ['login-codes'] });
    expect(status).toEqual({ schemaVersion: 1, bindingId: EMPLOYER, role: 'login-codes', ready: false, preference: 0, standing: 'employer', drained: true });
    expect(roleReady).not.toHaveBeenCalled();
    // Another role, or a failing read, takes nothing out.
    expect(await crewRoleStatus({ bindingId: EMPLOYER, role: 'login-codes', roleReady, standing: employer, drained: async () => ['archive'] }))
      .toEqual({ schemaVersion: 1, bindingId: EMPLOYER, role: 'login-codes', ready: true, preference: 0, standing: 'employer' });
    expect((await crewRoleStatus({ bindingId: EMPLOYER, role: 'login-codes', roleReady, standing: employer,
      drained: async () => { throw new Error('database unavailable'); } })).ready).toBe(true);
  });

  it('reads the roles taken out by hand from the bot\'s own row, cached for a few seconds', async () => {
    const crews = db();
    crews.settings.set(`runtime.crewRoleDrain.v1.${EMPLOYER}`, { roles: ['login-codes'], at: 'x', by: 'operator', reason: 'maintenance' });
    let now = 0;
    const drained = cachedCrewRoleDrain(crews as never, EMPLOYER, 5_000, () => now);
    expect(await drained()).toEqual(['login-codes']);
    crews.settings.delete(`runtime.crewRoleDrain.v1.${EMPLOYER}`);
    expect(await drained()).toEqual(['login-codes']);
    now = 5_000;
    expect(await drained()).toEqual([]);
  });
});

describe('a standby serving its employer', () => {
  it('records one stretch of serving, writes at most once a minute and audits the start', async () => {
    const crews = db();
    const audit = { record: vi.fn(async () => undefined) };
    let now = new Date('2026-12-07T15:00:00.000Z');
    const recorder = new CrewRoleServingRecorder(crews as never, audit, STANDBY, () => now);
    const standby = { kind: 'standby' as const, crewId: 'crew-1', employerBindingId: EMPLOYER };
    await recorder.served('login-codes', standby);
    now = new Date('2026-12-07T15:00:30.000Z');
    await recorder.served('login-codes', standby);
    expect(crews.botSetting.upsert).toHaveBeenCalledTimes(1);
    now = new Date('2026-12-07T15:02:00.000Z');
    await recorder.served('login-codes', standby);
    const serving = (await readCrewRoleServing(crews as never, [STANDBY])).get(STANDBY);
    expect(serving).toEqual([{ role: 'login-codes', since: '2026-12-07T15:00:00.000Z', lastAt: '2026-12-07T15:02:00.000Z', employerBindingId: EMPLOYER }]);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'runtime.crew.role_served_by_standby' }));
    // After a quiet 10 minutes the next request starts a new stretch.
    now = new Date('2026-12-07T15:13:00.000Z');
    await recorder.served('login-codes', standby);
    expect(audit.record).toHaveBeenCalledTimes(2);
    expect(crews.settings.get(`${CREW_ROLE_SERVING_KEY_PREFIX}${STANDBY}`)).toMatchObject({
      'login-codes': { since: '2026-12-07T15:13:00.000Z' }
    });
  });

  it('records nothing for the employer itself', async () => {
    const crews = db();
    const recorder = new CrewRoleServingRecorder(crews as never, { record: vi.fn() }, EMPLOYER);
    await recorder.served('login-codes', { kind: 'employer', crewId: 'crew-1' });
    expect(crews.botSetting.upsert).not.toHaveBeenCalled();
  });
});

describe('the crew-role endpoint on the account runtime', () => {
  const config = parseAppConfigInput({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'session-giz',
    RUNTIME_BINDING_ID: STANDBY,
    WHATSAPP_ACCOUNT_ID: `acct-${STANDBY}`,
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    LOG_LEVEL: 'silent'
  });

  it('answers the relay for a known role and refuses an unknown one', async () => {
    const served = vi.fn(async () => undefined);
    const server = createServer({
      config,
      deploymentIntegrations: [{ id: 'deployment', crewRoles: { 'login-codes': async () => true } }],
      crew: { bindingId: STANDBY, standing: async () => ({ kind: 'standby', crewId: 'crew-1', employerBindingId: EMPLOYER }), serving: { served } }
    });
    const known = await server.inject({ method: 'GET', url: `${CREW_ROLE_ENDPOINT_PATH}?role=login-codes` });
    expect(known.statusCode).toBe(200);
    expect(known.json()).toEqual({ schemaVersion: 1, bindingId: STANDBY, role: 'login-codes', ready: true, preference: 1, standing: 'standby' });
    expect(served).not.toHaveBeenCalled();
    const unknown = await server.inject({ method: 'GET', url: `${CREW_ROLE_ENDPOINT_PATH}?role=archive` });
    expect(unknown.statusCode).toBe(404);
    await server.inject({ method: 'GET', url: '/health', headers: { [CREW_RELAY_HEADER]: 'login-codes' } });
    await vi.waitFor(() => expect(served).toHaveBeenCalledWith('login-codes', expect.objectContaining({ kind: 'standby' })));
    await server.close();
  });

  it('notes the relay\'s checks and requests, and answers not ready while taken out by hand', async () => {
    const contact = { relayChecked: vi.fn(), relayed: vi.fn() };
    const server = createServer({
      config,
      deploymentIntegrations: [{ id: 'deployment', crewRoles: { 'login-codes': async () => true } }],
      crew: { bindingId: STANDBY, standing: async () => ({ kind: 'standby', crewId: 'crew-1', employerBindingId: EMPLOYER }),
        drained: async () => ['login-codes'], contact }
    });
    const check = await server.inject({ method: 'GET', url: `${CREW_ROLE_ENDPOINT_PATH}?role=login-codes` });
    expect(check.json()).toMatchObject({ ready: false, drained: true, preference: 1 });
    expect(contact.relayChecked).toHaveBeenCalledTimes(1);
    expect(contact.relayed).not.toHaveBeenCalled();
    await server.inject({ method: 'GET', url: '/health', headers: { [CREW_RELAY_HEADER]: 'login-codes' } });
    expect(contact.relayed).toHaveBeenCalledTimes(1);
    await server.inject({ method: 'GET', url: '/health', headers: { [CREW_RELAY_HEADER]: 'archive' } });
    expect(contact.relayed).toHaveBeenCalledTimes(1);
    await server.close();
  });
});
