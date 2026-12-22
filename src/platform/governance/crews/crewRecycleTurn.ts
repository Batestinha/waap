import type { PrismaClient } from '@prisma/client';
import { crewRoleOf, readCrews, type Crew } from './crewRegistry';
import { crewRoleStatus, type CrewStanding } from './crewRoles';
import {
  CREW_READY_SETTLE_MS,
  crewRoleReadinessKey,
  readCrewRoleStates,
  type CrewRoleReadiness
} from './crewRoleState';

export { CREW_PEER_GONE_MS, CREW_READY_SETTLE_MS, CREW_ROLE_READINESS_KEY_PREFIX } from './crewRoleState';

/**
 * Crew failover (USER 12-07): the crew relay keeps a crew role (sign-in codes) answered while one bot is down, but only
 * if another bot of the crew can serve it then. A plugin update restarts every account runtime at once, which took
 * all of them down together. So bots that serve a crew role restart one at a time: standby workers first, the employer
 * last, each only once another crew member can serve the role, and each after the ones before it are back.
 *
 * Every bot that serves a crew role records whether it can serve it now (crewRoleState.ts; written on a change, and
 * at most once a minute for the relay's contact); a bot about to restart reads its crew members' records and their
 * plugin runtime activations (who is running, and on which plugin revision).
 */
/** A restart never waits longer than this for its turn: a crew member that does not come back must not block updates. */
export const CREW_RECYCLE_WAIT_LIMIT_MS = 5 * 60_000;
/** The relay checks every bot every 2 s and forwards requests all the time: record its contact at most this often. */
export const CREW_RELAY_CONTACT_WRITE_MS = 60_000;

type ReadinessDb = Pick<PrismaClient, 'botSetting'>;

/** Records, for this process, which crew roles the bot can serve now and when the crew relay was last in touch. */
export class CrewRoleReadinessPublisher {
  private written: { signature: string; since: string; relayCheckedAt: number | undefined; relayedAt: number | undefined } | undefined;
  private relayCheckedAt: number | undefined;
  private relayedAt: number | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(private readonly input: {
    db: ReadinessDb & Pick<PrismaClient, '$transaction'>;
    consumerKey?: string;
    bindingId: string;
    processInstanceId: string;
    roles: Readonly<Record<string, () => Promise<boolean>>>;
    standing: () => Promise<CrewStanding>;
    /** Roles an operator took this bot out of by hand (crewRoles.ts cachedCrewRoleDrain). */
    drained?: (() => Promise<readonly string[]>) | undefined;
    now?: (() => Date) | undefined;
  }) {}

  private nowMs(): number {
    return (this.input.now?.() ?? new Date()).getTime();
  }

  /** The crew relay checked whether this bot can serve one of its roles (the role endpoint). */
  relayChecked(): void {
    this.relayCheckedAt = this.nowMs();
  }

  /** The crew relay sent this bot one of a role's requests. */
  relayed(): void {
    this.relayedAt = this.nowMs();
  }

  /**
   * One check; writes when this process's roles or their readiness changed, or the relay's contact is due to be
   * recorded, and only while the bot is in a crew.
   */
  async check(): Promise<void> {
    const roles = Object.keys(this.input.roles).sort();
    if (!roles.length) return;
    const standing = await this.input.standing();
    if (standing.kind === 'solo' && this.written === undefined) return;
    const ready: string[] = [];
    for (const role of roles) {
      const status = await crewRoleStatus({
        bindingId: this.input.bindingId, role, standing: async () => standing, roleReady: this.input.roles[role]!,
        ...(this.input.drained ? { drained: this.input.drained } : {})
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
    const last = this.written;
    const changed = signature !== last?.signature;
    const due = (at: number | undefined, written: number | undefined) =>
      at !== undefined && (written === undefined || at - written >= CREW_RELAY_CONTACT_WRITE_MS);
    if (!changed && !due(this.relayCheckedAt, last?.relayCheckedAt) && !due(this.relayedAt, last?.relayedAt)) return;
    const since = changed || !last ? new Date(this.nowMs()).toISOString() : last.since;
    const relayCheckedAt = this.relayCheckedAt;
    const relayedAt = this.relayedAt;
    const value: CrewRoleReadiness = {
      processInstanceId: this.input.processInstanceId, roles, ready, since,
      ...(relayCheckedAt !== undefined ? { relayCheckedAt: new Date(relayCheckedAt).toISOString() } : {}),
      ...(relayedAt !== undefined ? { relayedAt: new Date(relayedAt).toISOString() } : {})
    };
    const key = crewRoleReadinessKey(this.input.bindingId);
    const write = (db: ReadinessDb) => db.botSetting.upsert({
      where: { key }, create: { key, valueJson: value as object }, update: { valueJson: value as object }
    });
    const { consumerKey, processInstanceId } = this.input;
    if (consumerKey) {
      // A late heartbeat or stop from the previous generation must never clear its successor's readiness.
      await this.input.db.$transaction(async tx => {
        const owners = await tx.$queryRaw<unknown[]>`
          SELECT 1 FROM "PluginRuntimeActivation"
          WHERE "consumerKey" = ${consumerKey} AND "processInstanceId" = ${processInstanceId} FOR SHARE
        `;
        if (owners.length) await write(tx);
      });
    } else await write(this.input.db);
    this.written = { signature, since, relayCheckedAt, relayedAt };
  }
}

export interface CrewRecycleDecision {
  go: boolean;
  reason: string;
}

type TurnDb = Pick<PrismaClient, 'crewRoster' | 'botSetting' | 'pluginRuntimeActivation'>;

/** 0: the employer, 1: a standby worker, null: serves no crew role (crewRolePreference). */
export function crewRolePreferenceIn(crew: Crew, bindingId: string): number | null {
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
    const own = found ? crewRolePreferenceIn(found.crew, bindingId) : null;
    if (!found || own === null) return go('serves no crew role for a crew');
    const crew = found.crew;
    const members = [crew.employerBindingId, ...crew.workers.map((worker) => worker.bindingId)]
      .filter((id) => id !== bindingId && crewRolePreferenceIn(crew, id) !== null);
    if (!members.length) return go('no other crew member serves its roles');
    const now = this.input.now?.() ?? Date.now();
    const states = await readCrewRoleStates(db, [bindingId, ...members], now);
    // Taken out of its roles by hand: the relay sends it nothing, so its restart takes nothing away.
    if (roles.every((role) => states.get(bindingId)?.drained?.roles.includes(role))) return go('taken out of its crew roles by hand');
    const peers = members.flatMap((id) => {
      const state = states.get(id);
      // Only crew members that serve one of the same roles and are running or restarting (draining, stopped and
      // started again within seconds). A bot stopped for longer comes back on the new revision anyway, and one
      // taken out of the roles by hand is neither waited for nor counted on.
      const shared = state?.roles.filter((role) => roles.includes(role)) ?? [];
      if (!state?.present || !shared.length || shared.every((role) => state.drained?.roles.includes(role))) return [];
      const ready = state.ready.some((role) => roles.includes(role))
        && state.readySince !== null && now - Date.parse(state.readySince) >= CREW_READY_SETTLE_MS;
      return [{ id, preference: crewRolePreferenceIn(crew, id)!, ready, current: (state.targetRevision ?? -1) >= revision }];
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
