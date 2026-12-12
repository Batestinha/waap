import { randomUUID } from 'node:crypto';
import { applyStartingDefault, captureStartingDefault, parseStartingDefault, planStartingDefault, type CrewStartingDefault, type StartingDefaultPlan } from './crewStartingDefault';
import { deploymentBindingRoles } from '../../integrations/deploymentIntegrations';
import { readCrewRoleServing } from './crewRoleServing';
import { crewRoleDrainKey, parseCrewRoleDrain, readCrewRoleStates, type CrewRoleDrain, type CrewRoleMemberState } from './crewRoleState';
import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Worker bots (user 11-30): an employer bot account with worker accounts that help it.
 *
 * Phase 1 is the crew record and the standby duty: a standby worker sends nothing, and the host shows how
 * ready it is to take the employer's place (running, member and admin of the employer's managed groups,
 * no config drift). Promotion reuses the scope account transfer (#186, "Move a community"); spreading
 * private messages across the crew is phase 2. One crew document lives in BotSetting until crews earn
 * their own tables.
 */
export const CREWS_SETTING_KEY = 'runtime.crews.v1';

/** standby: ready to take over, sends nothing. privateMessages: sends a share of the employer's background private messages. */
export type CrewDuty = 'standby' | 'privateMessages';
export const CREW_DUTIES: readonly CrewDuty[] = ['standby', 'privateMessages'];

/** Bot Profiles v2: how crew bots acting in one chat share its work (crewWork.ts). */
export type CrewDistribution = 'crewOrder' | 'synergetic';
export const CREW_DISTRIBUTIONS: readonly CrewDistribution[] = ['crewOrder', 'synergetic'];

export interface CrewWorker {
  bindingId: string;
  duties: CrewDuty[];
  addedAt: string;
  addedBy: string;
}

export interface Crew {
  id: string;
  employerBindingId: string;
  workers: CrewWorker[];
  createdAt: string;
  createdBy: string;
  /** Bot Profiles v2: how two crew bots acting in one chat share its work (default crew order), and per-chat overrides. */
  distribution?: CrewDistribution | undefined;
  chatDistribution?: Record<string, CrewDistribution> | undefined;
  /** Bot Profiles v2: the setup a bot gets on joining (crewStartingDefault.ts). */
  startingDefault?: CrewStartingDefault | undefined;
  /** Bot Profiles v2: when the crew's plugin data moved to its shared folder (crewPluginData.ts). */
  sharedData?: { since: string; by: string; admissionReceipt?: string; admissions?: Record<string, string[]> } | undefined;
}

export interface CrewDocument {
  version: 1;
  crews: Crew[];
}

type Db = Pick<PrismaClient, 'botSetting' | 'runtimeBinding' | 'groupRegistry' | 'identityAccessRecord' | 'botProfile' | 'outboxMessage' | 'auditLog'
  | 'pluginRuntimeActivation' | 'unit' | 'chatProfile' | 'privateChatProfile' | '$transaction'>;

/** A crew role name as the deployment and the crew relay know it (login-codes). */
const CREW_ROLE_NAME = /^[a-z][a-z0-9-]{0,40}$/;
/** The relay gives a role back to a more preferred bot only once it has been ready this long (crewrelay FailbackAfter). */
const RELAY_FAILBACK_MS = 30_000;

/** One crew bot as the crew relay sees it for one role (Bot crews page). */
export interface CrewRelayMember {
  bindingId: string;
  standing: 'employer' | 'standby';
  running: boolean;
  /** It can serve the role now (and is not taken out of it). */
  ready: boolean;
  readySince: string | null;
  /**
   * The bot the relay should be sending the role's requests to: the most preferred ready bot, except that a bot that
   * came back gets them only after 30 s ready while another serves. Inferred from the records, not read from the relay.
   */
  expectedSender: boolean;
  drained: CrewRoleDrain | null;
  relayCheckedAt: string | null;
  relayedAt: string | null;
}

export interface CrewRelayRole {
  role: string;
  members: CrewRelayMember[];
}

/** 0: the employer, 1: a standby worker, null: serves no crew role. */
function rolePreference(crew: Crew, bindingId: string): number | null {
  if (crew.employerBindingId === bindingId) return 0;
  return crew.workers.find((worker) => worker.bindingId === bindingId)?.duties.includes('standby') ? 1 : null;
}

/**
 * The crew's roles behind the crew relay, from each bot's own record (crewRoleState.ts): the employer and its standby
 * workers, in the relay's order of preference (the employer first, then standbys in crew order).
 */
export function crewRelayRoles(crew: Crew, states: ReadonlyMap<string, CrewRoleMemberState>, now: number = Date.now()): CrewRelayRole[] {
  const members = [crew.employerBindingId, ...crew.workers.map((worker) => worker.bindingId)]
    .filter((id) => rolePreference(crew, id) !== null);
  const roles = [...new Set(members.flatMap((id) => states.get(id)?.roles ?? []))].sort();
  return roles.map((role) => {
    const serving = members.filter((id) => states.get(id)?.roles.includes(role));
    const ready = serving.filter((id) => states.get(id)?.ready.includes(role));
    const settled = (id: string) => now - Date.parse(states.get(id)?.readySince ?? '') >= RELAY_FAILBACK_MS;
    const sender = ready.length > 1 && !settled(ready[0]!) ? ready.find((id) => settled(id)) ?? ready[0] : ready[0];
    return {
      role,
      members: serving.map((id): CrewRelayMember => {
        const state = states.get(id)!;
        const ready = state.ready.includes(role);
        return {
          bindingId: id,
          standing: id === crew.employerBindingId ? 'employer' : 'standby',
          running: state.running,
          ready,
          readySince: ready ? state.readySince : null,
          expectedSender: id === sender,
          drained: state.drained?.roles.includes(role) ? state.drained : null,
          relayCheckedAt: state.relayCheckedAt,
          relayedAt: state.relayedAt
        };
      })
    };
  });
}
type Audit = { record(input: { action: string; targetJson?: unknown; metadataJson?: unknown }): Promise<unknown> };

export class CrewError extends Error {
  readonly statusCode = 409;
}

export async function readCrews(db: Pick<PrismaClient, 'botSetting'>): Promise<CrewDocument> {
  const row = await db.botSetting.findUnique({ where: { key: CREWS_SETTING_KEY } });
  return parseCrewDocument(row?.valueJson);
}

export function parseCrewDocument(value: unknown): CrewDocument {
  if (!value || typeof value !== 'object') return { version: 1, crews: [] };
  const crews = Array.isArray((value as { crews?: unknown }).crews) ? (value as { crews: unknown[] }).crews : [];
  return {
    version: 1,
    crews: crews.flatMap((crew): Crew[] => {
      if (!crew || typeof crew !== 'object') return [];
      const c = crew as Partial<Crew>;
      if (typeof c.id !== 'string' || typeof c.employerBindingId !== 'string') return [];
      const chatDistribution = c.chatDistribution && typeof c.chatDistribution === 'object'
        ? Object.fromEntries(Object.entries(c.chatDistribution).filter(([, mode]) => CREW_DISTRIBUTIONS.includes(mode)))
        : {};
      return [{
        id: c.id,
        employerBindingId: c.employerBindingId,
        createdAt: String(c.createdAt ?? ''),
        createdBy: String(c.createdBy ?? ''),
        ...(c.distribution && CREW_DISTRIBUTIONS.includes(c.distribution) ? { distribution: c.distribution } : {}),
        ...(Object.keys(chatDistribution).length ? { chatDistribution } : {}),
        ...(parseStartingDefault(c.startingDefault) ? { startingDefault: parseStartingDefault(c.startingDefault)! } : {}),
        ...(c.sharedData && typeof c.sharedData.since === 'string'
          ? { sharedData: { since: c.sharedData.since, by: String(c.sharedData.by ?? ''),
            ...(typeof c.sharedData.admissionReceipt === 'string' ? { admissionReceipt: c.sharedData.admissionReceipt } : {}),
            ...(c.sharedData.admissions && typeof c.sharedData.admissions === 'object'
              ? { admissions: Object.fromEntries(Object.entries(c.sharedData.admissions)
                .filter(([, ids]) => Array.isArray(ids) && ids.every(id => typeof id === 'string'))) } : {}) } } : {}),
        workers: (Array.isArray(c.workers) ? c.workers : []).flatMap((worker): CrewWorker[] =>
          worker && typeof worker.bindingId === 'string'
            ? [{ bindingId: worker.bindingId, duties: (worker.duties ?? []).filter((duty) => CREW_DUTIES.includes(duty)),
                addedAt: String(worker.addedAt ?? ''), addedBy: String(worker.addedBy ?? '') }]
            : [])
      }];
    })
  };
}

/** Which crew a binding belongs to and as what; a binding is in at most one crew. */
export function crewRoleOf(document: CrewDocument, bindingId: string): { crew: Crew; role: 'employer' | 'worker' } | undefined {
  for (const crew of document.crews) {
    if (crew.employerBindingId === bindingId) return { crew, role: 'employer' };
    if (crew.workers.some((worker) => worker.bindingId === bindingId)) return { crew, role: 'worker' };
  }
  return undefined;
}

/** A worker bot as plugins see it (operator capability `crewWorkers`, Core API 0.3.45). */
export interface CrewWorkerView {
  runtimeBindingId: string;
  identityId: string;
  wid: string;
  displayName?: string | undefined;
  /** The operator wants it running and its WhatsApp session is ready. */
  running: boolean;
}

/**
 * The workers of the crew whose employer is `employerBindingId`, in crew order; [] when it employs no crew.
 * Workers without a known WhatsApp identity yet (never linked) are left out: a plugin can't add them anywhere.
 */
export async function crewWorkersOf(db: Pick<PrismaClient, 'botSetting' | 'runtimeBinding'>, employerBindingId: string): Promise<CrewWorkerView[]> {
  const membership = crewRoleOf(await readCrews(db), employerBindingId);
  if (membership?.role !== 'employer' || !membership.crew.workers.length) return [];
  const ids = membership.crew.workers.map((worker) => worker.bindingId);
  const bindings = await db.runtimeBinding.findMany({
    where: { id: { in: ids } },
    select: { id: true, desiredRunning: true, displayName: true, whatsAppSession: { select: { state: true } },
      account: { select: { identityId: true, wid: true, displayName: true } } }
  });
  const byId = new Map(bindings.map((binding) => [binding.id, binding]));
  return ids.flatMap((id): CrewWorkerView[] => {
    const binding = byId.get(id);
    const identityId = binding?.account?.identityId;
    const wid = binding?.account?.wid;
    if (!binding || !identityId || !wid) return [];
    const displayName = binding.account?.displayName ?? binding.displayName ?? undefined;
    return [{ runtimeBindingId: id, identityId, wid, ...(displayName ? { displayName } : {}),
      running: Boolean(binding.desiredRunning) && String(binding.whatsAppSession?.state) === 'READY' }];
  });
}

export class CrewRegistry {
  constructor(private readonly db: Db, private readonly audit: Audit, private readonly now: () => Date = () => new Date()) {}

  /** Crews with each member's account and the workers' readiness, plus the bots that can join a crew. */
  async overview() {
    const document = await readCrews(this.db);
    const bindings = await this.bindings();
    const byId = new Map(bindings.map((binding) => [binding.id, binding]));
    const since = new Date(Date.now() - 86_400_000);
    // Crew roles behind the crew relay (login codes): nothing to show before any crew bot recorded one.
    const relayStates = await readCrewRoleStates(this.db, document.crews.flatMap((crew) =>
      [crew.employerBindingId, ...crew.workers.map((worker) => worker.bindingId)]), this.now().getTime())
      .catch(() => new Map<string, CrewRoleMemberState>());
    const at = this.now().getTime();
    const crews = await Promise.all(document.crews.map(async (crew) => {
      const workerIds = crew.workers.map((worker) => worker.bindingId);
      const [communities, workerScopes, activity, expired] = await Promise.all([
        this.ownedUnits(crew.employerBindingId),
        Promise.all(workerIds.map(async (id) => [id, (await this.ownedUnits(id)).length] as const)),
        workerIds.length ? this.db.outboxMessage.groupBy({
          by: ['runtimeBindingId', 'status'],
          where: { runtimeBindingId: { in: workerIds }, dedupeKey: { endsWith: ':crew' }, createdAt: { gte: since } },
          _count: { _all: true }
        }) : Promise.resolve([]),
        this.db.auditLog.count({ where: { action: 'outbox.private_message_expired', createdAt: { gte: since } } })
      ]);
      const ownedByWorker = new Map(workerScopes);
      const counts = (id: string, status: string) =>
        (activity as Array<{ runtimeBindingId: string; status: string; _count: { _all: number } }>)
          .filter((row) => row.runtimeBindingId === id && row.status === status).reduce((sum, row) => sum + row._count._all, 0);
      return {
        ...crew,
        employer: byId.get(crew.employerBindingId) ?? null,
        communities,
        relay: crewRelayRoles(crew, relayStates, at),
        activity: {
          since: since.toISOString(),
          expiredToGroup: expired,
          workers: workerIds.map((id) => ({ bindingId: id, sent: counts(id, 'SENT'), waiting: counts(id, 'PENDING') + counts(id, 'RETRYING'),
            backWithEmployer: counts(id, 'FAILED') }))
        },
        workers: await Promise.all(crew.workers.map(async (worker) => ({
          ...worker,
          binding: byId.get(worker.bindingId) ?? null,
          ownsCommunities: ownedByWorker.get(worker.bindingId) ?? 0,
          readiness: await this.readiness(crew.employerBindingId, worker.bindingId)
        })))
      };
    }));
    return {
      crews,
      available: bindings.filter((binding) => !crewRoleOf(document, binding.id)),
      duties: CREW_DUTIES
    };
  }

  /** A transfer moves responsibility for a unit with member chats. Profiles can serve many units. */
  async ownedUnits(bindingId: string): Promise<Array<{ id: string; name: string; kind: string }>> {
    const binding = await this.db.runtimeBinding.findUnique({ where: { id: bindingId }, select: { whatsAppAccountId: true } });
    if (!binding) return [];
    return this.db.unit.findMany({ where: { whatsAppAccountId: binding.whatsAppAccountId, kind: { not: 'ACCOUNT' }, chats: { some: {} } },
      select: { id: true, name: true, kind: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  }

  async create(input: { employerBindingId: string; actor: string }) {
    await this.requireBinding(input.employerBindingId);
    return this.change('runtime.crew.created', input.actor, (document) => {
      this.requireFree(document, input.employerBindingId);
      const crew: Crew = { id: randomUUID(), employerBindingId: input.employerBindingId, workers: [],
        createdAt: this.now().toISOString(), createdBy: input.actor };
      document.crews.push(crew);
      return { crewId: crew.id, employerBindingId: crew.employerBindingId };
    });
  }

  async addWorker(input: { crewId: string; workerBindingId: string; duties?: readonly CrewDuty[] | undefined; actor: string }) {
    await this.requireBinding(input.workerBindingId);
    const added = await this.change('runtime.crew.worker_added', input.actor, (document) => {
      const crew = this.requireCrew(document, input.crewId);
      this.requireFree(document, input.workerBindingId);
      crew.workers.push({ bindingId: input.workerBindingId, duties: normalizeDuties(input.duties ?? ['standby']),
        addedAt: this.now().toISOString(), addedBy: input.actor });
      return { crewId: crew.id, workerBindingId: input.workerBindingId };
    });
    // Bot Profiles v2: a new crew bot starts from the crew's starting default (never changing what it already has).
    const applied = await this.applyStartingDefault({ crewId: input.crewId, bindingId: input.workerBindingId, actor: input.actor }).catch(() => undefined);
    return { ...added, ...(applied ? { startingDefault: applied } : {}) };
  }

  /** Bot Profiles v2: makes a crew bot's current setup the crew's starting default. */
  async setStartingDefault(input: { crewId: string; fromBindingId: string; actor: string }) {
    const document = await readCrews(this.db);
    const crew = this.requireCrew(document, input.crewId);
    if (crew.employerBindingId !== input.fromBindingId && !crew.workers.some((worker) => worker.bindingId === input.fromBindingId)) {
      throw new CrewError('The starting default comes from a bot of this crew.');
    }
    const captured = await captureStartingDefault(this.db, input.fromBindingId, input.actor, this.now());
    return this.change('runtime.crew.starting_default_set', input.actor, (current) => {
      this.requireCrew(current, input.crewId).startingDefault = captured;
      return { crewId: input.crewId, fromBindingId: input.fromBindingId, chats: captured.chats.length, people: captured.people.length };
    });
  }

  /** What applying the crew's starting default would add for one of its bots (shown before applying). */
  async previewStartingDefault(input: { crewId: string; bindingId: string }): Promise<StartingDefaultPlan> {
    const crew = this.requireCrew(await readCrews(this.db), input.crewId);
    if (!crew.startingDefault) return { bindingId: input.bindingId, chats: [], people: [] };
    return planStartingDefault(this.db, crew.startingDefault, input.bindingId);
  }

  async applyStartingDefault(input: { crewId: string; bindingId: string; actor: string }) {
    const plan = await this.previewStartingDefault(input);
    if (!plan.chats.length && !plan.people.length) return { chats: 0, people: 0 };
    const applied = await this.db.$transaction((tx) => applyStartingDefault(tx, plan));
    await this.audit.record({ action: 'runtime.crew.starting_default_applied',
      targetJson: { crewId: input.crewId, bindingId: input.bindingId, ...applied }, metadataJson: { actor: input.actor } }).catch(() => undefined);
    return applied;
  }

  setDuties(input: { crewId: string; workerBindingId: string; duties: readonly CrewDuty[]; actor: string }) {
    return this.change('runtime.crew.duties_changed', input.actor, (document) => {
      const worker = this.requireWorker(this.requireCrew(document, input.crewId), input.workerBindingId);
      worker.duties = normalizeDuties(input.duties);
      return { crewId: input.crewId, workerBindingId: input.workerBindingId, duties: worker.duties };
    });
  }

  /**
   * Bot Profiles v2: how the crew's bots share the work of a chat they both act in (crew order or synergetic), for the
   * whole crew or, with chatId, for one chat (mode null clears that chat's override).
   */
  setDistribution(input: { crewId: string; mode: CrewDistribution | null; chatId?: string | undefined; actor: string }) {
    if (input.mode !== null && !CREW_DISTRIBUTIONS.includes(input.mode)) throw new CrewError('Unknown distribution mode.');
    if (input.mode === null && !input.chatId) throw new CrewError('Only a chat override can be cleared.');
    return this.change('runtime.crew.distribution_changed', input.actor, (document) => {
      const crew = this.requireCrew(document, input.crewId);
      if (input.chatId) {
        const chats = { ...crew.chatDistribution };
        if (input.mode === null) delete chats[input.chatId];
        else chats[input.chatId] = input.mode;
        if (Object.keys(chats).length) crew.chatDistribution = chats;
        else delete crew.chatDistribution;
      } else {
        crew.distribution = input.mode!;
      }
      return { crewId: crew.id, mode: input.mode, ...(input.chatId ? { chatId: input.chatId } : {}) };
    });
  }

  removeWorker(input: { crewId: string; workerBindingId: string; expectedRoster: string[]; reason: string; actor: string }) {
    return this.change('runtime.crew.worker_removed', input.actor, (document) => {
      const crew = document.crews.find(row => row.id === input.crewId);
      const roster = crew && [crew.employerBindingId, ...crew.workers.map(worker => worker.bindingId)];
      if (!crew || !roster || roster.length !== input.expectedRoster.length ||
          roster.some((id, index) => id !== input.expectedRoster[index])) {
        throw new CrewError('The roster changed. Review the current members before removing a bot.');
      }
      if (crew.employerBindingId === input.workerBindingId) {
        const next = crew.workers.shift();
        if (next) crew.employerBindingId = next.bindingId;
        else document.crews = document.crews.filter(row => row.id !== crew.id);
      } else {
        this.requireWorker(crew, input.workerBindingId);
        crew.workers = crew.workers.filter(worker => worker.bindingId !== input.workerBindingId);
      }
      return { crewId: crew.id, workerBindingId: input.workerBindingId, reason: input.reason };
    });
  }

  /**
   * Takes a crew bot out of a crew role by hand, or puts it back (Bot crews page). While out, it answers the crew
   * relay not ready for the role, so the relay sends the role's requests to another ready crew bot, or to none.
   */
  async setRoleDrain(input: { bindingId: string; role: string; drained: boolean; reason: string; actor: string }) {
    if (!CREW_ROLE_NAME.test(input.role)) throw new CrewError(`Unknown crew role ${input.role}.`);
    const found = crewRoleOf(await readCrews(this.db), input.bindingId);
    if (!found || rolePreference(found.crew, input.bindingId) === null) {
      throw new CrewError('Only a crew employer or a standby worker serves crew roles.');
    }
    const key = crewRoleDrainKey(input.bindingId);
    const result = await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`select pg_advisory_xact_lock(hashtext(${key}))`;
      const current = parseCrewRoleDrain((await tx.botSetting.findUnique({ where: { key } }))?.valueJson);
      const roles = input.drained
        ? [...new Set([...(current?.roles ?? []), input.role])].sort()
        : (current?.roles ?? []).filter((role) => role !== input.role);
      if (!roles.length) {
        await tx.botSetting.deleteMany({ where: { key } });
      } else {
        const value: CrewRoleDrain = input.drained || !current
          ? { roles, at: this.now().toISOString(), by: input.actor, reason: input.reason }
          : { ...current, roles };
        const valueJson = value as unknown as Prisma.InputJsonValue;
        await tx.botSetting.upsert({ where: { key },
          create: { key, valueJson, description: 'Crew roles an operator took this bot out of (crew relay).' },
          update: { valueJson } });
      }
      return { bindingId: input.bindingId, crewId: found.crew.id, role: input.role, drained: input.drained, roles };
    });
    await this.audit.record({
      action: input.drained ? 'runtime.crew.role_drained' : 'runtime.crew.role_restored',
      targetJson: { bindingId: input.bindingId, crewId: found.crew.id, role: input.role },
      metadataJson: { actor: input.actor, reason: input.reason }
    }).catch(() => undefined);
    return result;
  }

  /**
   * After a worker took over the employer's communities ("Move a community"), it becomes the employer and the
   * old employer becomes a standby worker. Refused while the old employer still owns a community.
   */
  async swapEmployer(input: { crewId: string; workerBindingId: string; reason: string; actor: string }) {
    const document = await readCrews(this.db);
    const crew = this.requireCrew(document, input.crewId);
    this.requireWorker(crew, input.workerBindingId);
    const owned = await this.ownedUnits(crew.employerBindingId);
    if (owned.length) {
      throw new CrewError(`Move the employer's communities to the worker first: ${owned.map((scope) => scope.name).join(', ')}.`);
    }
    return this.change('runtime.crew.employer_changed', input.actor, (current) => {
      const target = this.requireCrew(current, input.crewId);
      const previous = target.employerBindingId;
      target.workers = target.workers.filter((worker) => worker.bindingId !== input.workerBindingId);
      target.workers.push({ bindingId: previous, duties: ['standby'], addedAt: this.now().toISOString(), addedBy: input.actor });
      target.employerBindingId = input.workerBindingId;
      return { crewId: target.id, from: previous, to: input.workerBindingId, reason: input.reason };
    });
  }

  remove(input: { crewId: string; reason: string; actor: string }) {
    return this.change('runtime.crew.removed', input.actor, (document) => {
      const crew = this.requireCrew(document, input.crewId);
      if (crew.workers.length) throw new CrewError('Remove the crew\'s workers first.');
      document.crews = document.crews.filter((candidate) => candidate.id !== crew.id);
      return { crewId: crew.id, employerBindingId: crew.employerBindingId, reason: input.reason };
    });
  }

  /**
   * How ready a worker is to take the employer's place: running and recently ready, a member and admin of
   * every group the employer manages, and no stored-config drift. Group state is the worker's own latest
   * capability snapshot, so a stopped worker shows when each was last checked.
   */
  async readiness(employerBindingId: string, workerBindingId: string) {
    const [worker, employerGroups, workerGroups, drift] = await Promise.all([
      this.db.runtimeBinding.findUnique({ where: { id: workerBindingId },
        select: { desiredRunning: true, lastReadyAt: true, account: { select: { identityId: true } } } }),
      this.db.groupRegistry.findMany({
        where: { runtimeBindingId: employerBindingId, enrollmentStatus: 'ENROLLED', chatProfiles: { some: {} } },
        select: { id: true, chatId: true, displayName: true, participantsSyncedAt: true }
      }),
      this.db.groupRegistry.findMany({
        where: { runtimeBindingId: workerBindingId },
        select: { chatId: true, capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1,
          select: { botIsMember: true, botIsAdmin: true, botIsSuperAdmin: true, checkedAt: true } } }
      }),
      this.db.botSetting.findUnique({ where: { key: `runtime.bindingConfigDrift.${workerBindingId}` } })
    ]);
    // The employer's own participant sync says who is in each of its groups and who is admin: the
    // worker's identity there is the first source; the worker's own capability snapshot is the second.
    const identityId = worker?.account?.identityId;
    const roster = identityId && employerGroups.length ? await this.db.identityAccessRecord.findMany({
      where: { runtimeBindingId: employerBindingId, identityId, active: true, groupId: { in: employerGroups.map((group) => group.id) },
        sourceKind: { in: ['MANAGED_GROUP_ADMIN', 'MANAGED_GROUP_MEMBER'] } },
      select: { groupId: true, sourceKind: true, lastSeenAt: true }
    }) : [];
    const rosterByGroup = new Map<string, { admin: boolean; at: Date | null }>();
    for (const record of roster) {
      const previous = rosterByGroup.get(record.groupId!);
      rosterByGroup.set(record.groupId!, { admin: Boolean(previous?.admin) || record.sourceKind === 'MANAGED_GROUP_ADMIN', at: record.lastSeenAt ?? previous?.at ?? null });
    }
    const snapshots = new Map(workerGroups.map((group) => [group.chatId, group.capabilitySnapshots[0]]));
    const groups = employerGroups.map((group) => {
      const seen = rosterByGroup.get(group.id);
      const snapshot = snapshots.get(group.chatId);
      const state: 'known' | 'unknown' = seen || group.participantsSyncedAt || snapshot ? 'known' : 'unknown';
      const member = Boolean(seen) || Boolean(snapshot?.botIsMember);
      const admin = Boolean(seen?.admin) || Boolean(snapshot?.botIsAdmin || snapshot?.botIsSuperAdmin);
      const checkedAt = group.participantsSyncedAt ?? snapshot?.checkedAt ?? null;
      return { chatId: group.chatId, displayName: group.displayName, state, member, admin, checkedAt: checkedAt?.toISOString() ?? null };
    });
    const driftKeys = driftKeysOf(drift?.valueJson);
    const known = groups.filter((group) => group.state === 'known');
    return {
      running: worker?.desiredRunning ?? false,
      lastReadyAt: worker?.lastReadyAt?.toISOString() ?? null,
      groups: {
        total: groups.length,
        member: known.filter((group) => group.member).length,
        admin: known.filter((group) => group.admin).length,
        unknown: groups.length - known.length,
        gaps: groups.filter((group) => group.state === 'unknown' || !group.member || !group.admin)
      },
      configDrift: driftKeys,
      ready: groups.every((group) => group.state === 'known' && group.member && group.admin) && driftKeys.length === 0
    };
  }

  private async change<T>(action: string, actor: string, mutate: (document: CrewDocument) => T): Promise<T> {
    const result = await this.db.$transaction(async (tx) => {
      // Serialises crew changes: the setting row is locked for the transaction.
      await tx.$executeRaw`select pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
      const document = await readCrews(tx);
      const outcome = mutate(document);
      const valueJson = document as unknown as Prisma.InputJsonValue;
      await tx.botSetting.upsert({ where: { key: CREWS_SETTING_KEY },
        create: { key: CREWS_SETTING_KEY, valueJson, description: 'Worker bot crews (employer + workers).' },
        update: { valueJson } });
      return outcome;
    });
    await this.audit.record({ action, targetJson: result, metadataJson: { actor } }).catch(() => undefined);
    return result;
  }

  private async bindings() {
    const rows = await this.db.runtimeBinding.findMany({
      where: { id: { startsWith: 'bot-' } },
      select: { id: true, displayName: true, desiredRunning: true, lastReadyAt: true,
        account: { select: { displayName: true, phoneNumber: true } },
        whatsAppSession: { select: { state: true } },
        config: { select: { configJson: true } } },
      orderBy: { id: 'asc' }
    });
    // Crew failover: when a standby last served a crew role for its employer (crewRoles.ts).
    const serving = await readCrewRoleServing(this.db, rows.map((row) => row.id)).catch(() => new Map<string, never[]>());
    return rows.map(({ config, whatsAppSession, ...binding }) => ({
      ...binding,
      linked: String(whatsAppSession?.state) === 'READY',
      // The deployment's sign-in code senders, from each bot's own settings: the employer, and a standby set up
      // to stand in while the employer is down (the crew relay picks which one serves).
      sendsLoginCodes: deploymentBindingRoles((config?.configJson ?? {}) as Record<string, unknown>).sendsLoginCodes,
      servedRoles: serving.get(binding.id) ?? []
    }));
  }

  private async requireBinding(bindingId: string) {
    const binding = await this.db.runtimeBinding.findUnique({ where: { id: bindingId }, select: { id: true } });
    if (!binding) throw new CrewError(`Unknown bot account ${bindingId}.`);
  }

  private requireFree(document: CrewDocument, bindingId: string) {
    const existing = crewRoleOf(document, bindingId);
    if (existing) throw new CrewError(`That bot is already the ${existing.role} of a crew.`);
  }

  private requireCrew(document: CrewDocument, crewId: string): Crew {
    const crew = document.crews.find((candidate) => candidate.id === crewId);
    if (!crew) throw new CrewError('Unknown crew.');
    return crew;
  }

  private requireWorker(crew: Crew, bindingId: string): CrewWorker {
    const worker = crew.workers.find((candidate) => candidate.bindingId === bindingId);
    if (!worker) throw new CrewError('That bot is not a worker of this crew.');
    return worker;
  }
}

function normalizeDuties(duties: readonly CrewDuty[]): CrewDuty[] {
  const unknown = duties.filter((duty) => !CREW_DUTIES.includes(duty));
  if (unknown.length) throw new CrewError(`Unknown duties: ${unknown.join(', ')}.`);
  return [...new Set(duties)];
}

function driftKeysOf(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const keys = (value as { keys?: unknown; drift?: unknown }).keys ?? (value as { drift?: unknown }).drift;
  if (Array.isArray(keys)) return keys.map((entry) => (typeof entry === 'string' ? entry : String((entry as { key?: unknown })?.key ?? ''))).filter(Boolean);
  return [];
}

/**
 * Bot Profiles v2: a crew bot that first finds a group its crew's starting default names starts there as the default
 * says (with the profile, enrolling the group, or standing aside). Only chats the bot has no choice for yet change.
 */
export async function applyStartingDefaultToNewChats(
  db: Pick<PrismaClient, 'botSetting' | 'botProfile' | 'groupRegistry' | 'chatProfile' | 'privateChatProfile'>,
  bindingId: string,
  chatIds: string[]
): Promise<{ crewId: string; chats: number } | null> {
  if (!chatIds.length) return null;
  const membership = crewRoleOf(await readCrews(db), bindingId);
  const startingDefault = membership?.crew.startingDefault;
  if (!membership || !startingDefault || startingDefault.capturedFrom === bindingId) return null;
  const wanted = new Set(chatIds);
  const plan = await planStartingDefault(db, { ...startingDefault, chats: startingDefault.chats.filter((chat) => wanted.has(chat.chatId)), people: [] }, bindingId);
  if (!plan.chats.length) return null;
  const applied = await applyStartingDefault(db, plan);
  return { crewId: membership.crew.id, chats: applied.chats };
}
