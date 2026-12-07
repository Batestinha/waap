import type { PrismaClient } from '@prisma/client';
import { PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS } from '../../pluginRuntime/manager/pluginRemovalState';
import { accountRuntimePluginConsumerKey } from '../../pluginRuntime/runtime/pluginRuntimeRevisionService';
import { crewRoleOf, readCrews, type Crew } from './crewRegistry';
import { crewRoleStatus, type CrewStanding } from './crewRoles';

/**
 * Crew failover (USER 12-07): the crew relay keeps a crew role (sign-in codes) answered while one bot is down, but only
 * if another bot of the crew can serve it then. A plugin update restarts every account runtime at once, which took
 * all of them down together. So bots that serve a crew role restart one at a time: standby workers first, the employer
 * last, each only once another crew member can serve the role, and each after the ones before it are back.
 *
 * Every bot that serves a crew role records whether it can serve it now (one row, written only on a change); a bot
 * about to restart reads its crew members' rows and their plugin runtime activations (who is running, and on which
 * plugin revision).
 */
export const CREW_ROLE_READINESS_KEY_PREFIX = 'runtime.crewRoleReadiness.v1.';
/** How long a crew member must have been ready before another may restart: the relay checks every 2 s. */
export const CREW_READY_SETTLE_MS = 5_000;
/** A restart never waits longer than this for its turn: a crew member that does not come back must not block updates. */
export const CREW_RECYCLE_WAIT_LIMIT_MS = 5 * 60_000;
/**
 * A crew member whose plugin runtime wrote nothing (heartbeat, drain, stop, start) for this long is gone, not
 * restarting: a restarting runtime writes its stop and, seconds later, its start.
 */
export const CREW_PEER_GONE_MS = 2 * PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS;

interface CrewRoleReadiness {
  processInstanceId: string;
  /** The crew roles this bot serves. */
  roles: string[];
  /** The roles it can serve now. */
  ready: string[];
  /** When `ready` last changed. */
  since: string;
}

type ReadinessDb = Pick<PrismaClient, 'botSetting'>;

function readinessKey(bindingId: string): string {
  return `${CREW_ROLE_READINESS_KEY_PREFIX}${bindingId}`;
}

function parseReadiness(value: unknown): CrewRoleReadiness | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = value as Partial<CrewRoleReadiness>;
  const texts = (list: unknown) => (Array.isArray(list) && list.every((item) => typeof item === 'string') ? list as string[] : undefined);
  const roles = texts(entry.roles);
  const ready = texts(entry.ready);
  return typeof entry.processInstanceId === 'string' && roles && ready && typeof entry.since === 'string'
    ? { processInstanceId: entry.processInstanceId, roles, ready, since: entry.since } : undefined;
}

/** Records, for this process, which crew roles the bot can serve now. */
export class CrewRoleReadinessPublisher {
  private written: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(private readonly input: {
    db: ReadinessDb;
    bindingId: string;
    processInstanceId: string;
    roles: Readonly<Record<string, () => Promise<boolean>>>;
    standing: () => Promise<CrewStanding>;
    now?: (() => Date) | undefined;
  }) {}

  /** One check; writes only when this process's roles or their readiness changed, and only while the bot is in a crew. */
  async check(): Promise<void> {
    const roles = Object.keys(this.input.roles).sort();
    if (!roles.length) return;
    const standing = await this.input.standing();
    if (standing.kind === 'solo' && this.written === undefined) return;
    const ready: string[] = [];
    for (const role of roles) {
      const status = await crewRoleStatus({
        bindingId: this.input.bindingId, role, standing: async () => standing, roleReady: this.input.roles[role]!
      });
      if (status.ready) ready.push(role);
    }
    await this.write(roles, ready);
  }

  /** Checks every `intervalMs`; a failing check is reported at most once a minute. */
  start(intervalMs = 2_000, onError: (error: unknown) => void = () => undefined): void {
    if (this.timer || !Object.keys(this.input.roles).length) return;
    let reportedAt = Number.NEGATIVE_INFINITY;
    const tick = () => {
      if (this.inFlight) return;
      this.inFlight = this.check().catch((error: unknown) => {
        const at = Date.now();
        if (at - reportedAt < 60_000) return;
        reportedAt = at;
        onError(error);
      }).finally(() => { this.inFlight = undefined; });
    };
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref?.();
    tick();
  }

  /** The process is going down: it serves nothing from now on. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
    if (this.written === undefined) return;
    await this.write(Object.keys(this.input.roles).sort(), []);
  }

  private async write(roles: string[], ready: string[]): Promise<void> {
    const signature = JSON.stringify([roles, ready]);
    if (signature === this.written) return;
    const value: CrewRoleReadiness = {
      processInstanceId: this.input.processInstanceId, roles, ready, since: (this.input.now?.() ?? new Date()).toISOString()
    };
    const key = readinessKey(this.input.bindingId);
    await this.input.db.botSetting.upsert({ where: { key }, create: { key, valueJson: value as object }, update: { valueJson: value as object } });
    this.written = signature;
  }
}

export interface CrewRecycleDecision {
  go: boolean;
  reason: string;
}

type TurnDb = Pick<PrismaClient, 'botSetting' | 'pluginRuntimeActivation'>;

/** 0: the employer, 1: a standby worker, null: serves no crew role (crewRolePreference). */
function preferenceIn(crew: Crew, bindingId: string): number | null {
  if (crew.employerBindingId === bindingId) return 0;
  return crew.workers.find((worker) => worker.bindingId === bindingId)?.duties.includes('standby') ? 1 : null;
}

/**
 * Decides when this bot may restart for a new plugin runtime revision. Bots that serve no crew role, or are in no
 * crew, go at once; so does any bot after waiting `waitLimitMs` for its turn.
 */
export class CrewRecycleTurn {
  private waiting: { revision: number; since: number } | undefined;

  constructor(private readonly input: {
    db: TurnDb;
    bindingId: string;
    /** The crew roles this bot serves. */
    roles: readonly string[];
    waitLimitMs?: number | undefined;
    now?: (() => number) | undefined;
  }) {}

  async decide(revision: number): Promise<CrewRecycleDecision> {
    const go = (reason: string): CrewRecycleDecision => {
      this.waiting = undefined;
      return { go: true, reason };
    };
    const { db, bindingId, roles } = this.input;
    if (!roles.length) return go('serves no crew role');
    const found = crewRoleOf(await readCrews(db), bindingId);
    const own = found ? preferenceIn(found.crew, bindingId) : null;
    if (!found || own === null) return go('serves no crew role for a crew');
    const crew = found.crew;
    const members = [crew.employerBindingId, ...crew.workers.map((worker) => worker.bindingId)]
      .filter((id) => id !== bindingId && preferenceIn(crew, id) !== null);
    if (!members.length) return go('no other crew member serves its roles');
    const [readinessRows, activations] = await Promise.all([
      db.botSetting.findMany({ where: { key: { in: members.map(readinessKey) } } }),
      db.pluginRuntimeActivation.findMany({ where: { consumerKey: { in: members.map(accountRuntimePluginConsumerKey) } } })
    ]);
    const readiness = new Map<string, CrewRoleReadiness | undefined>(readinessRows.map((row) => [row.key, parseReadiness(row.valueJson)]));
    const activationOf = new Map<string, (typeof activations)[number]>(activations.map((row) => [row.consumerKey, row]));
    const now = this.input.now?.() ?? Date.now();
    const peers = members.flatMap((id) => {
      const record = readiness.get(readinessKey(id));
      const activation = activationOf.get(accountRuntimePluginConsumerKey(id));
      // Only crew members that serve one of the same roles and are running or restarting (draining, stopped and
      // started again within seconds). A bot stopped for longer comes back on the new revision anyway.
      if (!record?.roles.some((role) => roles.includes(role)) || !activation) return [];
      if (now - activation.heartbeatAt.getTime() > CREW_PEER_GONE_MS) return [];
      const ready = (activation.state === 'LOADING' || activation.state === 'ACTIVE')
        && record.processInstanceId === activation.processInstanceId
        && record.ready.some((role) => roles.includes(role))
        && now - Date.parse(record.since) >= CREW_READY_SETTLE_MS;
      return [{ id, preference: preferenceIn(crew, id)!, ready, current: activation.targetRevision >= revision }];
    });
    if (!peers.length) return go('no other crew member serving its roles is running or restarting');
    // Standby workers restart before the employer; among equals, the lower binding id first.
    const earlier = (peer: { id: string; preference: number }) => peer.preference > own || (peer.preference === own && peer.id < bindingId);
    const behind = peers.filter((peer) => earlier(peer) && !(peer.current && peer.ready));
    const ready = peers.filter((peer) => peer.ready);
    if (!behind.length && ready.length) return go(`crew member ${ready[0]!.id} can serve its roles`);
    if (!this.waiting || this.waiting.revision !== revision) this.waiting = { revision, since: now };
    if (now - this.waiting.since >= (this.input.waitLimitMs ?? CREW_RECYCLE_WAIT_LIMIT_MS)) {
      return go(`waited ${Math.round((now - this.waiting.since) / 1000)} s for its crew turn`);
    }
    return {
      go: false,
      reason: behind.length
        ? `waiting for crew member ${behind[0]!.id} to restart first and serve its roles again`
        : 'waiting for another crew member to serve its roles'
    };
  }
}
