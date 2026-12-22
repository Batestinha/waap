import { describe, expect, it, vi } from 'vitest';
import { CREWS_SETTING_KEY } from '../src/platform/governance/crews/crewRegistry';
import {
  CREW_PEER_GONE_MS,
  CREW_READY_SETTLE_MS,
  CREW_RECYCLE_WAIT_LIMIT_MS,
  CREW_ROLE_READINESS_KEY_PREFIX,
  CrewRecycleTurn,
  CrewRoleReadinessPublisher
} from '../src/platform/governance/crews/crewRecycleTurn';
import type { CrewStanding } from '../src/platform/governance/crews/crewRoles';
import { CREW_ROLE_DRAIN_KEY_PREFIX } from '../src/platform/governance/crews/crewRoleState';
import { PluginRuntimeActivationSession } from '../src/platform/pluginRuntime/runtime/pluginRuntimeActivationSession';
import { accountRuntimePluginConsumerKey } from '../src/platform/pluginRuntime/runtime/pluginRuntimeRevisionService';

const EMPLOYER = 'bot-wa-employer';
const STANDBY = 'bot-wa-standby';
const WORKER = 'bot-wa-worker';
const ROLE = 'login-codes';
const NOW = Date.parse('2026-12-07T20:00:00.000Z');
const REVISION = 7;

interface Activation {
  consumerKey: string;
  processInstanceId: string;
  state: 'LOADING' | 'ACTIVE' | 'DRAINING' | 'STOPPED' | 'FAILED';
  targetRevision: number;
  heartbeatAt: Date;
  stoppedAt: Date | null;
}

function crewDb(workers: Array<{ bindingId: string; duties: string[] }> = [{ bindingId: STANDBY, duties: ['standby'] }]) {
  const settings = new Map<string, unknown>([[CREWS_SETTING_KEY, {
    version: 1,
    crews: [{ id: 'crew-1', employerBindingId: EMPLOYER, workers: workers.map((worker) => ({ ...worker, addedAt: 'x', addedBy: 'y' })), createdAt: 'x', createdBy: 'y' }]
  }]]);
  const activations = new Map<string, Activation>();
  return {
    settings,
    activations,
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
    pluginRuntimeActivation: {
      findMany: vi.fn(async ({ where }: { where: { consumerKey: { in: string[] } } }) =>
        where.consumerKey.in.flatMap((key) => (activations.has(key) ? [activations.get(key)!] : [])))
    }
  };
}

type Db = ReturnType<typeof crewDb>;

/** A crew member's runtime as the gate sees it: its plugin runtime activation and its crew-role readiness record. */
function member(db: Db, bindingId: string, input: {
  process?: string; state?: Activation['state']; revision?: number; heartbeatAgoMs?: number;
  ready?: boolean; readyForMs?: number; recordProcess?: string; roles?: string[];
}, at = NOW) {
  const process = input.process ?? `${bindingId}-p1`;
  db.activations.set(accountRuntimePluginConsumerKey(bindingId), {
    consumerKey: accountRuntimePluginConsumerKey(bindingId),
    processInstanceId: process,
    state: input.state ?? 'ACTIVE',
    targetRevision: input.revision ?? REVISION - 1,
    heartbeatAt: new Date(at - (input.heartbeatAgoMs ?? 1_000)),
    stoppedAt: input.state === 'STOPPED' ? new Date(at - (input.heartbeatAgoMs ?? 1_000)) : null
  });
  db.settings.set(`${CREW_ROLE_READINESS_KEY_PREFIX}${bindingId}`, {
    processInstanceId: input.recordProcess ?? process,
    roles: input.roles ?? [ROLE],
    ready: input.ready === false ? [] : [ROLE],
    since: new Date(at - (input.readyForMs ?? 60_000)).toISOString()
  });
}

/** An operator took this bot out of the role by hand (Bot crews page). */
function drain(db: Db, bindingId: string) {
  db.settings.set(`${CREW_ROLE_DRAIN_KEY_PREFIX}${bindingId}`, { roles: [ROLE], at: new Date(NOW).toISOString(), by: 'operator', reason: 'maintenance' });
}

function turn(db: Db, bindingId: string, now = () => NOW, roles: string[] = [ROLE]) {
  return new CrewRecycleTurn({ db: db as never, bindingId, roles, now });
}

describe('crew role readiness record', () => {
  it('does not let a retiring worker overwrite the new generation readiness', async () => {
    const db = crewDb();
    let owner = true;
    const client = { ...db, $transaction: (fn: (tx: unknown) => Promise<void>) =>
      fn({ ...db, $queryRaw: async () => owner ? [{}] : [] }) };
    const publisher = new CrewRoleReadinessPublisher({
      db: client as never, bindingId: EMPLOYER, processInstanceId: 'worker-old', consumerKey: 'account-runtime:employer',
      roles: { [ROLE]: async () => true }, standing: async () => ({ kind: 'employer', crewId: 'crew-1' })
    });
    await publisher.check();
    expect(db.botSetting.upsert).toHaveBeenCalledTimes(1);
    owner = false;
    await publisher.stop();
    expect(db.botSetting.upsert).toHaveBeenCalledTimes(1);
  });

  it('writes only when its roles or their readiness change, and nothing for a bot in no crew', async () => {
    const db = crewDb();
    let ready = false;
    let standing: CrewStanding = { kind: 'employer', crewId: 'crew-1' };
    const publisher = new CrewRoleReadinessPublisher({
      db: db as never, bindingId: EMPLOYER, processInstanceId: 'p-1',
      roles: { [ROLE]: async () => ready }, standing: async () => standing, now: () => new Date(NOW)
    });
    await publisher.check();
    await publisher.check();
    expect(db.botSetting.upsert).toHaveBeenCalledTimes(1);
    expect(db.settings.get(`${CREW_ROLE_READINESS_KEY_PREFIX}${EMPLOYER}`)).toEqual({
      processInstanceId: 'p-1', roles: [ROLE], ready: [], since: new Date(NOW).toISOString()
    });
    ready = true;
    await publisher.check();
    expect(db.botSetting.upsert).toHaveBeenCalledTimes(2);
    expect(db.settings.get(`${CREW_ROLE_READINESS_KEY_PREFIX}${EMPLOYER}`)).toMatchObject({ ready: [ROLE] });

    // Going down: it serves nothing from now on.
    await publisher.stop();
    expect(db.settings.get(`${CREW_ROLE_READINESS_KEY_PREFIX}${EMPLOYER}`)).toMatchObject({ processInstanceId: 'p-1', ready: [] });

    const solo = crewDb();
    standing = { kind: 'solo' };
    const alone = new CrewRoleReadinessPublisher({
      db: solo as never, bindingId: 'bot-wa-solo', processInstanceId: 'p-2', roles: { [ROLE]: async () => true }, standing: async () => standing
    });
    await alone.check();
    await alone.stop();
    expect(solo.botSetting.upsert).not.toHaveBeenCalled();
  });

  it('records the relay\'s contact at most once a minute, keeping when the bot became ready', async () => {
    const db = crewDb();
    let now = NOW;
    const publisher = new CrewRoleReadinessPublisher({
      db: db as never, bindingId: EMPLOYER, processInstanceId: 'p-1', roles: { [ROLE]: async () => true },
      standing: async () => ({ kind: 'employer', crewId: 'crew-1' }), now: () => new Date(now)
    });
    const key = `${CREW_ROLE_READINESS_KEY_PREFIX}${EMPLOYER}`;
    await publisher.check();
    publisher.relayChecked();
    await publisher.check();
    expect(db.settings.get(key)).toEqual({ processInstanceId: 'p-1', roles: [ROLE], ready: [ROLE], since: new Date(NOW).toISOString(),
      relayCheckedAt: new Date(NOW).toISOString() });
    now += 30_000;
    publisher.relayChecked();
    publisher.relayed();
    await publisher.check();
    expect(db.settings.get(key)).toMatchObject({ relayCheckedAt: new Date(NOW + 30_000).toISOString(), relayedAt: new Date(NOW + 30_000).toISOString() });
    now += 20_000;
    publisher.relayChecked();
    publisher.relayed();
    await publisher.check();
    expect(db.botSetting.upsert).toHaveBeenCalledTimes(3);
    now += 45_000;
    publisher.relayChecked();
    await publisher.check();
    expect(db.botSetting.upsert).toHaveBeenCalledTimes(4);
    expect(db.settings.get(key)).toMatchObject({ since: new Date(NOW).toISOString(), relayCheckedAt: new Date(NOW + 95_000).toISOString() });
  });

  it('never reports a role it was taken out of by hand as ready', async () => {
    const db = crewDb();
    const roleReady = vi.fn(async () => true);
    const publisher = new CrewRoleReadinessPublisher({
      db: db as never, bindingId: EMPLOYER, processInstanceId: 'p-1', roles: { [ROLE]: roleReady },
      standing: async () => ({ kind: 'employer', crewId: 'crew-1' }), drained: async () => [ROLE]
    });
    await publisher.check();
    expect(db.settings.get(`${CREW_ROLE_READINESS_KEY_PREFIX}${EMPLOYER}`)).toMatchObject({ roles: [ROLE], ready: [] });
    expect(roleReady).not.toHaveBeenCalled();
  });

  it('never reports a worker without the standby duty as ready', async () => {
    const db = crewDb([{ bindingId: WORKER, duties: ['privateMessages'] }]);
    const publisher = new CrewRoleReadinessPublisher({
      db: db as never, bindingId: WORKER, processInstanceId: 'p-1', roles: { [ROLE]: async () => true },
      standing: async () => ({ kind: 'worker', crewId: 'crew-1', employerBindingId: EMPLOYER })
    });
    await publisher.check();
    expect(db.settings.get(`${CREW_ROLE_READINESS_KEY_PREFIX}${WORKER}`)).toMatchObject({ roles: [ROLE], ready: [] });
  });
});

describe('crew restart turns for a plugin update', () => {
  it('lets a bot that serves no crew role, or is in no crew, restart at once', async () => {
    const db = crewDb();
    member(db, STANDBY, { ready: false });
    expect((await turn(db, EMPLOYER, () => NOW, []).decide(REVISION)).go).toBe(true);
    expect((await turn(db, 'bot-wa-solo').decide(REVISION)).go).toBe(true);
  });

  it('restarts the standby first, once the employer can serve the role', async () => {
    const db = crewDb();
    member(db, EMPLOYER, { ready: false });
    member(db, STANDBY, {});
    const standby = turn(db, STANDBY);
    expect(await standby.decide(REVISION)).toEqual({ go: false, reason: 'waiting for another crew member to serve its roles' });
    member(db, EMPLOYER, { ready: true, readyForMs: CREW_READY_SETTLE_MS - 1 });
    expect((await standby.decide(REVISION)).go).toBe(false);
    member(db, EMPLOYER, { ready: true });
    expect(await standby.decide(REVISION)).toEqual({ go: true, reason: `crew member ${EMPLOYER} can serve its roles` });
  });

  it('keeps the employer up until the standby has restarted on the new revision and serves the role again', async () => {
    const db = crewDb();
    member(db, EMPLOYER, {});
    const employer = turn(db, EMPLOYER);
    const waiting = { go: false, reason: `waiting for crew member ${STANDBY} to restart first and serve its roles again` };

    // The standby still runs the old revision (ready, but not restarted yet).
    member(db, STANDBY, { revision: REVISION - 1 });
    expect(await employer.decide(REVISION)).toEqual(waiting);
    // It is restarting: drained and stopped, its record says it serves nothing.
    member(db, STANDBY, { state: 'STOPPED', revision: REVISION - 1, heartbeatAgoMs: 3_000, ready: false });
    expect(await employer.decide(REVISION)).toEqual(waiting);
    // The new process is loading; the record is still the old process's.
    member(db, STANDBY, { process: 'standby-p2', state: 'LOADING', revision: REVISION, recordProcess: 'standby-p1' });
    expect(await employer.decide(REVISION)).toEqual(waiting);
    // The new process serves the role, but the relay may not have seen it yet.
    member(db, STANDBY, { process: 'standby-p2', revision: REVISION, readyForMs: 1_000 });
    expect(await employer.decide(REVISION)).toEqual(waiting);
    member(db, STANDBY, { process: 'standby-p2', revision: REVISION });
    expect(await employer.decide(REVISION)).toEqual({ go: true, reason: `crew member ${STANDBY} can serve its roles` });
  });

  it('does not wait for a crew member that is gone, serves another role, or has no standby duty', async () => {
    const gone = crewDb();
    member(gone, EMPLOYER, {});
    member(gone, STANDBY, { state: 'STOPPED', heartbeatAgoMs: CREW_PEER_GONE_MS + 1, ready: false });
    expect(await turn(gone, EMPLOYER).decide(REVISION))
      .toEqual({ go: true, reason: 'no other crew member serving its roles is running or restarting' });

    const other = crewDb();
    member(other, STANDBY, { roles: ['registration'], ready: false });
    expect((await turn(other, EMPLOYER).decide(REVISION)).go).toBe(true);

    const worker = crewDb([{ bindingId: WORKER, duties: ['privateMessages'] }]);
    member(worker, WORKER, { ready: false });
    expect(await turn(worker, EMPLOYER).decide(REVISION)).toEqual({ go: true, reason: 'no other crew member serves its roles' });
    expect(await turn(worker, WORKER).decide(REVISION)).toEqual({ go: true, reason: 'serves no crew role for a crew' });
  });

  it('neither waits for nor counts on a crew member taken out by hand, and restarts a drained bot at once', async () => {
    const db = crewDb();
    member(db, EMPLOYER, {});
    // Not restarted yet: the employer would wait for it, but it serves nothing.
    member(db, STANDBY, { revision: REVISION - 1 });
    drain(db, STANDBY);
    expect(await turn(db, EMPLOYER).decide(REVISION))
      .toEqual({ go: true, reason: 'no other crew member serving its roles is running or restarting' });
    drain(db, EMPLOYER);
    expect(await turn(db, EMPLOYER).decide(REVISION)).toEqual({ go: true, reason: 'taken out of its crew roles by hand' });
  });

  it('restarts anyway after waiting its limit, counted per revision', async () => {
    const db = crewDb();
    member(db, EMPLOYER, {});
    member(db, STANDBY, { ready: false });
    let now = NOW;
    const employer = turn(db, EMPLOYER, () => now);
    // The standby keeps running (fresh heartbeats) but never serves the role.
    const later = (ms: number) => { now += ms; member(db, STANDBY, { ready: false }, now); };
    expect((await employer.decide(REVISION)).go).toBe(false);
    later(CREW_RECYCLE_WAIT_LIMIT_MS - 1);
    expect((await employer.decide(REVISION)).go).toBe(false);
    // A newer revision starts a new wait.
    expect((await employer.decide(REVISION + 1)).go).toBe(false);
    later(1);
    expect((await employer.decide(REVISION + 1)).go).toBe(false);
    later(CREW_RECYCLE_WAIT_LIMIT_MS);
    expect(await employer.decide(REVISION + 1)).toEqual({ go: true, reason: `waited ${CREW_RECYCLE_WAIT_LIMIT_MS / 1000} s for its crew turn` });
  });
});

describe('plugin runtime activation monitor', () => {
  async function session(mayRecycle: () => Promise<{ go: boolean; reason: string }>) {
    // The monitor compares activateAfter with the real clock.
    const desired = {
      revision: 2, desiredFingerprint: 'new', reason: 'plugin update', requestedAt: new Date(Date.now() - 10_000), activateAfter: new Date(Date.now() - 5_000)
    };
    const service = {
      ensure: vi.fn(async () => ({ desired: { ...desired, revision: 1, desiredFingerprint: 'old' } })),
      markLoading: vi.fn(async () => ({})),
      current: vi.fn(async () => desired),
      heartbeat: vi.fn(async () => ({})),
      markRecycleRequested: vi.fn(async () => undefined)
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const db = { pluginInstallation: { findMany: vi.fn(async () => []) } };
    const active = await PluginRuntimeActivationSession.begin({
      db: db as never, consumerKey: 'account-runtime:bot-wa-employer', consumerKind: 'ACCOUNT_RUNTIME', logger, service: service as never
    });
    const recycle = vi.fn();
    active.startMonitor(recycle, { pollIntervalMs: 60_000, heartbeatIntervalMs: 1, mayRecycle });
    await vi.waitFor(() => expect(service.current).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    active.stopMonitor();
    return { recycle, service, logger };
  }

  it('waits for its turn without missing a heartbeat, and recycles when the turn check fails', async () => {
    const waiting = await session(async () => ({ go: false, reason: 'waiting for crew member x' }));
    expect(waiting.recycle).not.toHaveBeenCalled();
    expect(waiting.service.heartbeat).toHaveBeenCalled();
    expect(waiting.logger.info).toHaveBeenCalledWith(expect.objectContaining({ reason: 'waiting for crew member x' }), 'Plugin runtime recycle waits for its turn');

    const going = await session(async () => ({ go: true, reason: 'crew member y can serve its roles' }));
    expect(going.recycle).toHaveBeenCalledTimes(1);

    const failing = await session(async () => { throw new Error('database unavailable'); });
    expect(failing.recycle).toHaveBeenCalledTimes(1);
    expect(failing.logger.warn).toHaveBeenCalled();
  });
});
