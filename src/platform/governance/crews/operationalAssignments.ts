import { chatPool, type AuthorityReader } from '../units/authority';
import { blockingRestriction } from '../../transport/accountRestrictions';
import { Prisma, type OperationalAssignment, type OperationalWork, type PrismaClient } from '@prisma/client';
import type { PaceOutlookReader } from '../../transport/paceOutlook';
import { withUnitClockContext } from '../scopes/unitClockContext';
import { CREWS_SETTING_KEY, crewRolesOf, crewRoleOf, readCrews, type CrewDocument } from './crewRegistry';
import { crewMembers, rankCrewBots, CREW_CLAIM_STEP_MS } from './crewWork';
import { operationalRecoverySchema, type OperationalRecovery } from './operationalWorkRecovery';

type Db = AuthorityReader & Pick<PrismaClient, '$transaction' | 'crewRoster' | 'botSetting' | 'groupRegistry' | 'unitChat' | 'dismantledChat' | 'operationalAssignment' | 'operationalWork' | 'pluginInstance'>;
type Source = { bindingId: string; profileId: string; directlyAttached: boolean };
const LEASE_MS = 30_000;
const RECOVERY_MS = 30 * 60_000;
const RECOVERY_BATCH = 24;
const ABANDONED_EXECUTION_MS = 15 * 60_000;

export function assignmentMembers(assignment: Pick<OperationalAssignment, 'routeKind' | 'routeId'>, document: CrewDocument): string[] {
  if (assignment.routeKind === 'solo') return [assignment.routeId];
  const crew = document.crews.find(row => row.id === assignment.routeId);
  return crew ? crewMembers(crew) : [];
}

export function initialAssignmentRoute(sources: Source[], document: CrewDocument) {
  const ranked = sources.map(source => ({ ...source, crew: crewRoleOf(document, source.bindingId)?.crew.id }))
    .sort((a, b) => Number(b.directlyAttached) - Number(a.directlyAttached) || Number(Boolean(b.crew)) - Number(Boolean(a.crew))
      || (a.crew ?? '').localeCompare(b.crew ?? '') || a.bindingId.localeCompare(b.bindingId));
  const first = ranked[0]!;
  return first.crew ? { routeKind: 'crew', routeId: first.crew } : { routeKind: 'solo', routeId: first.bindingId };
}

// A delegation names both unit and binding. A crew role alone grants no approvals.
function delegated(document: CrewDocument, assignment: OperationalAssignment, unit: string | undefined, binding: string, receipt: string | undefined) {
  if (!unit || assignment.routeKind !== 'crew') return false;
  const shared = document.crews.find(c => c.id === assignment.routeId)?.sharedData;
  if (!receipt || receipt !== shared?.admissionReceipt) return false;
  const ids = shared.admissions?.[unit];
  return Array.isArray(ids) && ids.includes(binding);
}

export interface OperationalRoute {
  assignment: OperationalAssignment;
  managed?: boolean;
  observedAt: number;
  starts?: Promise<Map<string, number>>;
  admission?: boolean;
  unitId: string; botProfileId: string; groupId: string; groupWid: string;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
  candidates: Array<{ bindingId: string; accountId: string; profileId?: string; preferred: boolean; verified: boolean; approver?: boolean }>;
}
interface Fence { id: string; assignmentId: string; fence: number; revision: number }
/**
 * Why a bot did or did not take a piece of work: `no_eligible_responder` (no candidate bot at all), `other_responder`
 * (this bot is not a candidate), `owner_elsewhere` (bound to another candidate), `out_of_pace`, `revalidation_failed`
 * (the assignment or this bot's standing changed), `handled_elsewhere` (another bot took or finished it).
 */
export type OperationalClaimReason = 'acquired' | 'no_eligible_responder' | 'other_responder' | 'owner_elsewhere' | 'out_of_pace'
  | 'revalidation_failed' | 'handled_elsewhere';

export class OperationalAssignments {
  private recovering = false;
  private recoveryAfterId: string | undefined;
  constructor(private readonly db: Db, private readonly actorId: string, private readonly outlook?: PaceOutlookReader,
    private readonly admissionReceipt?: string | ((scope: string) => string | undefined),
    private readonly assistance?: (route: OperationalRoute, workKey: string) => void) {
  }

  private receipt(scope?: string) {
    if (typeof this.admissionReceipt === 'function') return scope ? this.admissionReceipt(scope) : undefined;
    return this.admissionReceipt;
  }

  /** Materialize new chat choices once. Changing the serving pool never changes the identity of the assignment. */
  async routes(chatId: string): Promise<OperationalRoute[] | null> {

    const [groups, unit, dismantled, document, assignments] = await Promise.all([
      this.db.groupRegistry.findMany({ where: { chatId, enrollmentStatus: 'ENROLLED', whatsAppDeparture: null },
        select: { id: true, runtimeBindingId: true, standsAside: true, managementMode: true,
          binding: { select: { whatsAppAccountId: true, desiredRunning: true, account: { select: { retiredAt: true, restrictions: true } }, whatsAppSession: { select: { state: true } } } },
          communityMetadata: { select: { isCommunity: true } },
          capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1, select: { botIsMember: true, botIsAdmin: true, canSend: true, canApproveMembers: true } },
          chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }], take: 1, select: { botProfileId: true, directlyAttached: true } } } }),
      this.db.unitChat.findUnique({ where: { chatId }, select: { unitId: true } }),
      this.db.dismantledChat.findUnique({ where: { chatId }, select: { chatId: true } }),
      readCrews(this.db), this.db.operationalAssignment.findMany({ where: { targetId: chatId, targetKind: { in: ['community', 'group'] } } })
    ]);
    const self = groups.find(group => group.runtimeBindingId === this.actorId);
    if (!self || self.standsAside || dismantled) return [];
    const targetKind = groups.some(group => group.communityMetadata?.isCommunity) ? 'community' : 'group';
    const sources = groups.flatMap(group => {
      const choice = group.chatProfiles[0];
      return !group.standsAside && choice ? [{ bindingId: group.runtimeBindingId, profileId: choice.botProfileId, directlyAttached: choice.directlyAttached }] : [];
    });
    const pool = await chatPool(this.db, chatId);
    const own = pool?.members.find(m => m.bindingId === this.actorId);
    if (pool && !own) return [];
    const newProfiles = (pool ? [pool.owner.defaultProfileId] : [...new Set(sources.map(source => source.profileId))]).filter(id => !assignments.some(row => row.profileId === id));
    for (const profileId of newProfiles) {
      const create = { targetKind, targetId: chatId, profileId, ...(pool ? { routeKind: pool.owner.crewId ? 'crew' : 'solo', routeId: pool.owner.crewId ?? this.actorId }
        : initialAssignmentRoute(sources.filter(source => source.profileId === profileId), document)) };
      assignments.push(await this.db.operationalAssignment.upsert({ where: { targetKind_targetId_profileId: { targetKind, targetId: chatId, profileId } }, create, update: {} }));
    }
    const observedAt = Date.now();
    return assignments.flatMap(assignment => {
      if (!assignment.active || pool && (assignment.profileId !== pool.owner.defaultProfileId ||
        assignment.routeId !== (pool.owner.crewId ?? this.actorId))) return [];
      const members = assignmentMembers(assignment, document);
      if (!members.includes(this.actorId)) return [];
      const candidates = groups.flatMap(group => {
        if (!members.includes(group.runtimeBindingId) || group.standsAside || !group.binding.desiredRunning || group.binding.whatsAppSession.state !== 'READY') return [];
        const cap = group.capabilitySnapshots[0];
        const member = pool?.members.find(m => m.bindingId === group.runtimeBindingId);
        if (pool && (!member || group.binding.account.retiredAt || blockingRestriction(group.binding.account.restrictions)
          || group.chatProfiles[0]?.botProfileId !== member.profileId)) return [];
        const preferred = member ? member.specialist : group.chatProfiles[0]?.botProfileId === assignment.profileId;
        const verified = Boolean(cap?.botIsMember && cap.canSend && (group.managementMode !== 'MANAGE' || cap.botIsAdmin));
        if (pool && !verified || cap?.botIsMember === false || cap?.canSend === false || (!preferred || assignment.routeKind === 'crew') && !verified) return [];
        return [{ ...(member && { profileId: member.profileId }), bindingId: group.runtimeBindingId, accountId: group.binding.whatsAppAccountId, preferred, verified,
          approver: Boolean((preferred || pool) && verified && cap?.botIsAdmin && cap.canApproveMembers &&
            (group.managementMode === 'MANAGE' || delegated(document, assignment, unit?.unitId, group.runtimeBindingId, this.receipt(unit?.unitId)))) }];
      });
      return [{ assignment, managed: !!pool, observedAt, candidates, unitId: unit?.unitId ?? assignment.profileId, botProfileId: own?.profileId ?? assignment.profileId,
        groupId: self.id, groupWid: chatId, managementMode: self.managementMode }];
    });
  }

  /** Revalidate membership and revision under the same locks used when changing either. */
  private async current(tx: Prisma.TransactionClient, route: OperationalRoute, ready: boolean, requireVerified = false) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CREWS_SETTING_KEY}))`;
    const [assignment] = await tx.$queryRaw<OperationalAssignment[]>`SELECT * FROM "OperationalAssignment" WHERE id = ${route.assignment.id} FOR SHARE`;
    const document = await readCrews(tx);
    if (!assignment?.active || assignment.revision !== route.assignment.revision
      || !assignmentMembers(assignment, document).includes(this.actorId)) return false;
    const [group, unit, dismantled] = await Promise.all([
      tx.groupRegistry.findFirst({ where: { id: route.groupId, runtimeBindingId: this.actorId, chatId: route.groupWid,
        enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null,
        ...(ready ? { binding: { desiredRunning: true, whatsAppSession: { state: 'READY' } } } : {}) },
        select: { managementMode: true,
          chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }], take: 1, select: { botProfileId: true } },
          capabilitySnapshots: { take: 1, orderBy: { checkedAt: 'desc' }, select: { botIsMember: true, canSend: true, botIsAdmin: true, canApproveMembers: true } } } }),
      tx.unitChat.findUnique({ where: { chatId: route.groupWid }, select: { unitId: true } }),
      tx.dismantledChat.findUnique({ where: { chatId: route.groupWid }, select: { chatId: true } })
    ]);
    if (!group || dismantled || group.managementMode !== route.managementMode || (unit?.unitId ?? assignment.profileId) !== route.unitId) return false;
    if (route.managed && group.chatProfiles[0]?.botProfileId !== route.botProfileId) return false;
    const caps = group.capabilitySnapshots[0];
    // A managed assignment may record an unmet duty. Execution still requires verified membership.
    if (!ready) return !!route.managed || caps?.botIsMember !== false;
    const preferred = group.chatProfiles[0]?.botProfileId === assignment.profileId;
    if (route.admission) return Boolean((preferred || route.managed) &&
      (group.managementMode === 'MANAGE' || delegated(document, assignment, unit?.unitId, this.actorId, this.receipt(unit?.unitId))) && caps?.botIsMember &&
      caps.botIsAdmin && caps.canSend && caps.canApproveMembers);
    if (requireVerified || !preferred || assignment.routeKind === 'crew') return Boolean(caps?.botIsMember && caps.canSend && (group.managementMode !== 'MANAGE' || caps.botIsAdmin));
    return caps?.botIsMember !== false && caps?.canSend !== false;

  }

  private async remember(route: OperationalRoute, workKey: string, input: OperationalRecovery) {
    const parsed = operationalRecoverySchema.safeParse(input);
    if (!parsed.success) return;
    await this.db.$transaction(async tx => {
      if (!await this.current(tx, route, false)) return;
      await tx.operationalWork.createMany({ data: [{ assignmentId: route.assignment.id, workKey,
        observedBindingId: this.actorId, observedRevision: route.assignment.revision, observedUnitId: route.unitId,
        recoveryJson: parsed.data as Prisma.InputJsonObject, expiresAt: new Date(route.observedAt + RECOVERY_MS),
        localReplayOnly: input.kind === 'job' && !input.assistance?.transferable }], skipDuplicates: true });
    });
  }

  async lease(route: OperationalRoute, workKey: string, input?: OperationalRecovery, recovering = false): Promise<Fence | null> {
    return (await this.claim(route, workKey, { input, recovering })).lease;
  }

  /**
   * Tries to take one piece of work of the route (synergetic: crewWork.ts rankCrewBots), saying why when it does not.
   * `owner`: the crew bot the work belongs to (the bot whose message it quotes): while that bot is a candidate, it alone
   * takes it, at once; otherwise the work is shared as usual.
   */
  async claim(route: OperationalRoute, workKey: string, options: { input?: OperationalRecovery | undefined; recovering?: boolean | undefined;
    owner?: string | undefined } = {}): Promise<{ lease: Fence | null; reason: OperationalClaimReason; candidates: number }> {
    const { input, recovering = false } = options;
    if (input) await this.remember(route, workKey, input);
    const now = route.observedAt;
    if (input?.kind === 'participant' && input.event.action === 'membership_request') route.admission = true;
    const enabled = route.managed && input?.pluginId ? new Set((await this.db.pluginInstance.findMany({
      where: { pluginId: input.pluginId, enabled: true, botProfileId: { in: route.candidates.flatMap(c => c.profileId ?? []) } },
      select: { botProfileId: true }
    })).map(p => p.botProfileId)) : null;
    const candidates = route.candidates.filter(candidate =>
      (input?.kind !== 'job' || input.assistance?.transferable || candidate.bindingId === this.actorId) && (!enabled || enabled.has(candidate.profileId!)) && (!recovering || candidate.verified) && (!route.admission || candidate.approver));
    const declined = (reason: OperationalClaimReason) => ({ lease: null, reason, candidates: candidates.length });
    const ask = () => {
      if (route.managed && input && !options.owner && route.assignment.routeKind === 'crew')
        this.assistance?.(route, workKey);
    };
    if (!candidates.length) { ask(); return declined('no_eligible_responder'); }
    if (!candidates.some(candidate => candidate.bindingId === this.actorId)) {
      if (input?.kind === 'job') ask();
      return declined('other_responder');
    }
    const owned = options.owner !== undefined && candidates.some(candidate => candidate.bindingId === options.owner);
    if (owned && options.owner !== this.actorId) return declined('owner_elsewhere');
    route.starts ??= Promise.all(route.candidates.map(async member => [member.bindingId,
      this.outlook ? await this.outlook(member.accountId, 'groupMessage', 1, now).then(result => result.startAt, () => Infinity) : now] as const)).then(entries => new Map(entries));
    const starts = await route.starts;
    const members = candidates.map(member => member.bindingId);
    // Within one claim step, a bot whose own chat profile is the route's goes first.
    const preferred = new Set(candidates.filter(member => member.preferred && (starts.get(member.bindingId) ?? Infinity) <= now + CREW_CLAIM_STEP_MS).map(member => member.bindingId));
    const ranked = owned ? [this.actorId] : rankCrewBots({ members, eligible: new Set(members), workKey, startAt: starts, preferred, now });
    // A multi-call step can finish sooner on a peer even when both accounts can start now.
    // Keep the first-call forecast for the execution guard below.
    const calls = input?.kind === 'job' && input.assistance?.transferable ? input.assistance.calls ?? 1 : 1;
    const finishes = calls > 1 && this.outlook && !owned && route.managed && this.assistance && candidates.length > 1
      ? new Map(await Promise.all(candidates.map(async member => [member.bindingId,
        await this.outlook!(member.accountId, 'groupMessage', calls, now).then(result => result.doneAt, () => Infinity)] as const)))
      : starts;
    if (finishes !== starts && ranked.every(id => Number.isFinite(finishes.get(id))))
      ranked.sort((a, b) => finishes.get(a)! - finishes.get(b)!);
    const rank = ranked.indexOf(this.actorId);
    const start = starts.get(this.actorId) ?? Infinity;
    if (input && (rank === 0 || input.kind === 'job') &&
      (start > now + 30_000 || input.kind === 'job' && (rank !== 0 || input.assistance))) ask();
    // A transferable job was queued once. Let the faster account recover its immutable input after dispatch returns.
    if (rank > 0 && input?.kind === 'job' && input.assistance?.transferable && !owned &&
      Number.isFinite(finishes.get(this.actorId)) &&
      (finishes.get(ranked[0]!) ?? Infinity) + CREW_CLAIM_STEP_MS < finishes.get(this.actorId)! && this.assistance && route.managed)
      return declined('other_responder');
    if (rank < 0 || !Number.isFinite(start) || (input || recovering) && start > now + 30_000) return declined('out_of_pace');
    const wait = now + rank * CREW_CLAIM_STEP_MS - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    return this.db.$transaction(async tx => {
      if (!await this.current(tx, route, true, recovering)) return declined('revalidation_failed');
      const assignmentId = route.assignment.id;
      const revision = route.assignment.revision;
      const at = new Date();
      if (!recovering) await tx.operationalWork.createMany({ data: [{ assignmentId, workKey }], skipDuplicates: true });
      const observed = { observedRevision: revision, observedUnitId: route.unitId, expiresAt: { gt: at } };
      const result = await tx.operationalWork.updateMany({ where: { assignmentId, workKey, AND: [
        { OR: [observed, ...(!recovering ? [{ observedRevision: null }] : [])] },
        { OR: [{ localReplayOnly: false }, { observedBindingId: this.actorId }] },
        { OR: [{ state: 'WAITING' }, { state: 'LEASED', leaseUntil: { lt: at } }, { state: 'LEASED', revision: { not: revision } }] }
      ] }, data: { actorId: this.actorId, revision, state: 'LEASED', fence: { increment: 1 }, leaseUntil: new Date(at.getTime() + LEASE_MS) } });
      if (!result.count) return declined('handled_elsewhere');
      const row = await tx.operationalWork.findUniqueOrThrow({ where: { assignmentId_workKey: { assignmentId, workKey } }, select: { id: true, fence: true } });
      return { lease: { ...row, assignmentId, revision }, reason: 'acquired' as const, candidates: candidates.length };
    });
  }

  async canApprove(unitId: string, chatId: string): Promise<boolean> {
    const routes = await this.routes(chatId);
    const route = routes?.find(r => r.unitId === unitId && r.candidates.some(c => c.bindingId === this.actorId && c.approver));
    return !!route && this.stillAuthorized({ ...route, admission: true });
  }

  async stillAuthorized(route: OperationalRoute): Promise<boolean> {
    return this.db.$transaction(tx => this.current(tx, route, true, true));
  }

  async begin(route: OperationalRoute, lease: Fence, recovering = false): Promise<boolean> {
    if (lease.assignmentId !== route.assignment.id || lease.revision !== route.assignment.revision) return false;
    return this.db.$transaction(async tx => {
      if (!await this.current(tx, route, true, recovering)) return false;
      const now = new Date();
      const row = await tx.operationalWork.updateMany({ where: { id: lease.id, fence: lease.fence, actorId: this.actorId,
        revision: lease.revision, state: 'LEASED', leaseUntil: { gt: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        data: { state: 'EXECUTING', leaseUntil: null } });
      return row.count === 1;
    });
  }

  /** A command is one request even when two profiles declare its plugin. Keep the chosen duty stable on every reader. */
  async command(chatId: string, pluginId: string | undefined, workKey: string, run: (unitId: string) => Promise<void>, input?: OperationalRecovery): Promise<boolean> {
    const routes = await this.routes(chatId);
    if (routes === null) return false;
    const managed = routes.find(r => r.managed);
    if (managed) {
      if (pluginId) {
        const enabled = await this.db.pluginInstance.findMany({ where: { pluginId, enabled: true,
          botProfileId: { in: managed.candidates.flatMap(c => c.profileId ?? []) } }, select: { botProfileId: true } });
        managed.candidates = managed.candidates.filter(c => enabled.some(p => p.botProfileId === c.profileId));
      }
      await this.execute(managed, workKey, () => run(managed.unitId), input);
      return true;
    }
    const all = await this.db.operationalAssignment.findMany({ where: { targetKind: { in: ['group', 'community'] }, targetId: chatId, active: true },
      orderBy: { id: 'asc' }, select: { id: true, profileId: true } });
    if (!all.length) return false;
    const enabled = pluginId ? await this.db.pluginInstance.findMany({ where: { pluginId, enabled: true, botProfileId: { in: all.map(row => row.profileId) } },
      select: { botProfileId: true } }) : null;
    const selected = all.find(row => !enabled || enabled.some(instance => instance.botProfileId === row.profileId));
    if (!selected) return false;
    const route = routes.find(row => row.assignment.id === selected.id);
    if (!route) return true;
    await this.execute(route, workKey, () => run(route.unitId), input);
    return true;
  }

  private async execute(route: OperationalRoute, workKey: string, run: () => Promise<void>, input?: OperationalRecovery, recovering = false) {
    const lease = await this.lease(route, workKey, input, recovering);
    if (!lease || !await this.begin(route, lease, recovering)) return;
    try {
      await withUnitClockContext({ unitId: route.unitId, botProfileId: route.botProfileId, groupWid: route.groupWid }, run);
    } catch (error) {
      await this.finish(lease, 'UNCERTAIN');
      throw error;
    }
    await this.finish(lease, 'DONE');
  }

  async finish(lease: Fence, state: 'DONE' | 'UNCERTAIN') {
    await this.db.operationalWork.updateMany({ where: { id: lease.id, fence: lease.fence, actorId: this.actorId,
      state: state === 'DONE' ? { in: ['EXECUTING', 'UNCERTAIN'] } : 'EXECUTING' }, data: { state, recoveryJson: Prisma.DbNull } });
  }

  async recover(prepare: (input: OperationalRecovery, work: OperationalWork, route: OperationalRoute) => Promise<(() => Promise<void>) | undefined>) {
    if (this.recovering) return;
    this.recovering = true;
    try {

      const crews = crewRolesOf(await readCrews(this.db), this.actorId);
      const duty: Prisma.OperationalAssignmentWhereInput = { OR: [{ routeKind: 'solo', routeId: this.actorId },
        ...crews.map(({ crew }) => ({ routeKind: 'crew', routeId: crew.id }))] };
      const now = new Date();
      const abandoned = { state: 'EXECUTING', updatedAt: { lte: new Date(+now - ABANDONED_EXECUTION_MS) } };
      const expired = { state: { in: ['WAITING', 'LEASED'] }, expiresAt: { lte: now } };
      for (const [condition, state] of [[{ assignment: duty, ...abandoned }, 'UNCERTAIN'], [expired, 'EXPIRED']] as const) {
        const rows = await this.db.operationalWork.findMany({ where: condition,
          select: { id: true }, orderBy: { id: 'asc' }, take: RECOVERY_BATCH });
        if (rows.length) await this.db.operationalWork.updateMany({ where: { id: { in: rows.map(row => row.id) }, ...condition },
          data: { state, leaseUntil: null, recoveryJson: Prisma.DbNull } });
      }
      const waiting = await this.db.operationalWork.findMany({ where: { assignment: { ...duty, active: true },
        expiresAt: { gt: now }, ...(this.recoveryAfterId ? { id: { gt: this.recoveryAfterId } } : {}), AND: [
          { OR: [{ state: 'WAITING' }, { state: 'LEASED', leaseUntil: { lte: now } }] },
          { OR: [{ localReplayOnly: false }, { observedBindingId: this.actorId }] }
        ] },
        include: { assignment: true }, orderBy: { id: 'asc' }, take: RECOVERY_BATCH });
      this.recoveryAfterId = waiting.length === RECOVERY_BATCH ? waiting.at(-1)?.id : undefined;
      const routes = new Map<string, OperationalRoute[] | null>();
      let firstError: unknown;
      for (const work of waiting) {
        try {
          if (work.assignment.revision !== work.observedRevision || !work.observedBindingId) continue;
          if (!routes.has(work.assignment.targetId)) routes.set(work.assignment.targetId, await this.routes(work.assignment.targetId));
          const route = routes.get(work.assignment.targetId)?.find(route => route.assignment.id === work.assignmentId
            && route.assignment.revision === work.observedRevision && route.unitId === work.observedUnitId);
          if (!route?.candidates.some(candidate => candidate.bindingId === this.actorId && candidate.verified)) continue;
          const parsed = operationalRecoverySchema.safeParse(work.recoveryJson);
          if (!parsed.success || (parsed.data.kind === 'job' && !parsed.data.assistance?.transferable && work.observedBindingId !== this.actorId)) continue;
          if (parsed.data.pluginId && !await this.db.pluginInstance.findUnique({ where: {
            pluginId_botProfileId: { botProfileId: route.botProfileId, pluginId: parsed.data.pluginId }
          }, select: { enabled: true } }).then(row => row?.enabled)) continue;
          const recoveryRoute = parsed.data.kind === 'participant' && parsed.data.event.action === 'membership_request'
            ? { ...route, admission: true } : route;
          const run = await prepare(parsed.data, work, recoveryRoute);
          if (run) await this.execute(recoveryRoute, work.workKey, run, undefined, true);
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError) throw firstError;
    } finally {
      this.recovering = false;
    }
  }
}
