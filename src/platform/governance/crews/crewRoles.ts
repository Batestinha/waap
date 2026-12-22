import type { PrismaClient } from '@prisma/client';
import { crewRolesOf, readCrews } from './crewRegistry';
import { CREW_ROLE_SERVING_KEY_PREFIX, type CrewRoleServing } from './crewRoleServing';
import { crewRoleDrainKey, parseCrewRoleDrain } from './crewRoleState';

export { CREW_ROLE_SERVING_KEY_PREFIX, readCrewRoleServing, type CrewRoleServing } from './crewRoleServing';

/**
 * Crew roles (USER 12-07, crew failover): a service other systems depend on (a deployment's sign-in codes, for
 * one) belongs to the crew, not to one bot. The host's crew relay (cmd/wabp-crew-relay) asks every bot that may
 * serve a role how it stands, sends requests to the employer while it is ready, and to a ready standby worker
 * while it is not. This is the runtime's side: where the bot stands in its crew, and whose communities it serves.
 */
export type CrewStanding =
  | { kind: 'solo' }
  | { kind: 'ambiguous' }
  | { kind: 'employer'; crewId: string }
  | { kind: 'standby'; crewId: string; employerBindingId: string }
  | { kind: 'worker'; crewId: string; employerBindingId: string };

export const CREW_ROLE_ENDPOINT_PATH = '/.well-known/wabp-crew-role';
/** Set by the crew relay on every request it forwards (never on its own health checks). */
export const CREW_RELAY_HEADER = 'wabp-crew-relay';
/** Set on a refusal that happened before the bot claimed anything, so the relay may ask another bot instead. */
export const CREW_RETRY_HEADER = 'wabp-crew-retry';
export const CREW_RETRY_UNCLAIMED = 'unclaimed';

type CrewDb = Pick<PrismaClient, 'crewRoster' | 'botSetting'>;

export async function crewStanding(db: CrewDb, bindingId: string, crewId?: string): Promise<CrewStanding> {
  const roles = crewRolesOf(await readCrews(db), bindingId);
  if (!roles.length && !crewId) return { kind: 'solo' };
  const serving = roles.filter(r => r.role === 'employer' || r.crew.workers.some(w => w.bindingId === bindingId && w.duties.includes('standby')));
  const found = crewId ? roles.find(r => r.crew.id === crewId) : roles.length === 1 ? roles[0] : serving.length === 1 ? serving[0] : undefined;
  if (!found) return { kind: 'ambiguous' };
  if (found.role === 'employer') return { kind: 'employer', crewId: found.crew.id };
  const worker = found.crew.workers.find((candidate) => candidate.bindingId === bindingId);
  return worker?.duties.includes('standby')
    ? { kind: 'standby', crewId: found.crew.id, employerBindingId: found.crew.employerBindingId }
    : { kind: 'worker', crewId: found.crew.id, employerBindingId: found.crew.employerBindingId };
}

/** 0: serve first (the employer, or a bot in no crew). 1: serve while the preferred bot is down. null: never. */
export function crewRolePreference(standing: CrewStanding): number | null {
  if (standing.kind === 'solo' || standing.kind === 'employer') return 0;
  return standing.kind === 'standby' ? 1 : null;
}

/** Standing is read for every relay health check (every 2 s) and every relayed request: a short cache keeps it to one key read. */
export function cachedCrewStanding(db: CrewDb, bindingId: string, ttlMs = 5_000, now: () => number = Date.now): () => Promise<CrewStanding> {
  let cached: { at: number; value: Promise<CrewStanding> } | undefined;
  return () => {
    const at = now();
    if (!cached || at - cached.at >= ttlMs) {
      const value = crewStanding(db, bindingId);
      cached = { at, value };
      value.catch(() => { if (cached?.value === value) cached = undefined; });
    }
    return cached.value;
  };
}

/**
 * The crew roles an operator took this bot out of by hand (Bot crews page): the relay must not send it their requests.
 * Read for every relay health check, so cached like the standing.
 */
export function cachedCrewRoleDrain(db: CrewDb, bindingId: string, ttlMs = 5_000, now: () => number = Date.now): () => Promise<readonly string[]> {
  let cached: { at: number; value: Promise<readonly string[]> } | undefined;
  return () => {
    const at = now();
    if (!cached || at - cached.at >= ttlMs) {
      const value = db.botSetting.findUnique({ where: { key: crewRoleDrainKey(bindingId) } })
        .then((row) => parseCrewRoleDrain(row?.valueJson)?.roles ?? []);
      cached = { at, value };
      value.catch(() => { if (cached?.value === value) cached = undefined; });
    }
    return cached.value;
  };
}

/**
 * The accounts whose communities this bot serves crew roles for: a standby worker serves its employer's (only
 * for crew roles such as sign-in codes and registration; plugin background work stays with each account).
 */
export async function crewServedAccounts(
  db: Pick<PrismaClient, 'crewRoster' | 'botSetting' | 'runtimeBinding'>,
  standing: CrewStanding
): Promise<Array<{ bindingId: string; whatsAppAccountId: string }>> {
  if (standing.kind !== 'standby') return [];
  const employer = await db.runtimeBinding.findUnique({
    where: { id: standing.employerBindingId },
    select: { id: true, whatsAppAccountId: true }
  });
  return employer ? [{ bindingId: employer.id, whatsAppAccountId: employer.whatsAppAccountId }] : [];
}

export interface CrewRoleStatus {
  schemaVersion: 1;
  bindingId: string;
  role: string;
  ready: boolean;
  preference: number | null;
  standing: CrewStanding['kind'];
  /** Present (true) when an operator took this bot out of the role by hand: it answers not ready. */
  drained?: true;
}

/** The answer to the relay's health check: whether this bot can serve the role now, and how much it is preferred. */
export async function crewRoleStatus(input: {
  bindingId: string;
  role: string;
  standing: () => Promise<CrewStanding>;
  roleReady: () => Promise<boolean>;
  /** Roles an operator took this bot out of by hand. A failing read takes nothing out. */
  drained?: (() => Promise<readonly string[]>) | undefined;
}): Promise<CrewRoleStatus> {
  const standing = await input.standing();
  const preference = crewRolePreference(standing);
  const drained = input.drained ? (await input.drained().catch(() => [] as readonly string[])).includes(input.role) : false;
  let ready = false;
  if (preference !== null && !drained) {
    try {
      ready = await input.roleReady();
    } catch {
      ready = false;
    }
  }
  return {
    schemaVersion: 1, bindingId: input.bindingId, role: input.role, ready, preference, standing: standing.kind,
    ...(drained ? { drained: true as const } : {})
  };
}

/**
 * Records that a standby served a relayed request for its employer: the Bot crews page shows it, and the audit log
 * gets one row per stretch of serving (a stretch ends after 10 minutes without a relayed request). Writes at most once
 * a minute per role.
 */
export class CrewRoleServingRecorder {
  private readonly lastWrite = new Map<string, number>();

  constructor(
    private readonly db: Pick<PrismaClient, 'crewRoster' | 'botSetting'>,
    private readonly audit: { record(input: { action: string; targetJson?: unknown; metadataJson?: unknown }): Promise<unknown> },
    private readonly bindingId: string,
    private readonly now: () => Date = () => new Date()
  ) {}

  async served(role: string, standing: CrewStanding): Promise<void> {
    if (standing.kind !== 'standby') return;
    const at = this.now();
    const previous = this.lastWrite.get(role);
    if (previous !== undefined && at.getTime() - previous < 60_000) return;
    this.lastWrite.set(role, at.getTime());
    const key = `${CREW_ROLE_SERVING_KEY_PREFIX}${this.bindingId}`;
    const row = await this.db.botSetting.findUnique({ where: { key } });
    const roles = row?.valueJson && typeof row.valueJson === 'object' && !Array.isArray(row.valueJson)
      ? { ...(row.valueJson as unknown as Record<string, CrewRoleServing>) } : {};
    const current = roles[role];
    const lastAt = current ? Date.parse(current.lastAt) : Number.NaN;
    const newStretch = !current || !Number.isFinite(lastAt) || at.getTime() - lastAt > 10 * 60_000
      || current.employerBindingId !== standing.employerBindingId;
    roles[role] = {
      role,
      since: newStretch ? at.toISOString() : current.since,
      lastAt: at.toISOString(),
      employerBindingId: standing.employerBindingId
    };
    await this.db.botSetting.upsert({
      where: { key },
      create: { key, valueJson: roles as object },
      update: { valueJson: roles as object }
    });
    if (newStretch) {
      await this.audit.record({
        action: 'runtime.crew.role_served_by_standby',
        targetJson: { bindingId: this.bindingId, employerBindingId: standing.employerBindingId, crewId: standing.crewId, role },
        metadataJson: { since: at.toISOString() }
      }).catch(() => undefined);
    }
  }
}
