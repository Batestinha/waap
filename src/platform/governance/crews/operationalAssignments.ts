import type { OperationalAssignment, Prisma, PrismaClient } from '@prisma/client';
import type { PaceOutlookReader } from '../../transport/paceOutlook';
import { cachedProfilesMode } from '../units/unitResolver';
import { CREWS_SETTING_KEY, crewRoleOf, readCrews, type CrewDocument } from './crewRegistry';
import { crewMembers, rankCrewBots, CREW_CLAIM_STEP_MS } from './crewWork';

type Db = Pick<PrismaClient, '$transaction' | 'botSetting' | 'groupRegistry' | 'unitChat' | 'dismantledChat' | 'operationalAssignment' | 'operationalWork'>;
type Source = { bindingId: string; profileId: string; directlyAttached: boolean };
const LEASE_MS = 30_000;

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

export interface OperationalRoute {
  assignment: OperationalAssignment;
  scopeId: string; botProfileId: string; groupId: string; groupWid: string;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
  candidates: Array<{ bindingId: string; accountId: string; preferred: boolean }>;
}
interface Fence { id: string; assignmentId: string; fence: number; revision: number }

export class OperationalAssignments {
  private readonly mode: ReturnType<typeof cachedProfilesMode>;
  constructor(private readonly db: Db, private readonly actorId: string, private readonly outlook?: PaceOutlookReader) {
    this.mode = cachedProfilesMode(db);
  }

  /** Materialize new chat choices once. Changing the serving pool never changes the identity of the assignment. */
  async routes(chatId: string): Promise<OperationalRoute[] | null> {
    if (!(await this.mode()).v2) return null;
    const [groups, unit, dismantled, document, assignments] = await Promise.all([
      this.db.groupRegistry.findMany({ where: { chatId, enrollmentStatus: 'ENROLLED' },
        select: { id: true, runtimeBindingId: true, standsAside: true, managementMode: true,
          binding: { select: { whatsAppAccountId: true, desiredRunning: true, whatsAppSession: { select: { state: true } } } },
          communityMetadata: { select: { isCommunity: true } },
          capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1, select: { botIsMember: true, botIsAdmin: true, canSend: true } },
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
    const newProfiles = [...new Set(sources.map(source => source.profileId))].filter(id => !assignments.some(row => row.profileId === id));
    for (const profileId of newProfiles) {
      const create = { targetKind, targetId: chatId, profileId, ...initialAssignmentRoute(sources.filter(source => source.profileId === profileId), document) };
      assignments.push(await this.db.operationalAssignment.upsert({ where: { targetKind_targetId_profileId: { targetKind, targetId: chatId, profileId } }, create, update: {} }));
    }
    return assignments.flatMap(assignment => {
      if (!assignment.active) return [];
      const members = assignmentMembers(assignment, document);
      if (!members.includes(this.actorId)) return [];
      const candidates = groups.flatMap(group => {
        if (!members.includes(group.runtimeBindingId) || group.standsAside || !group.binding.desiredRunning || group.binding.whatsAppSession.state !== 'READY') return [];
        const cap = group.capabilitySnapshots[0];
        const preferred = group.chatProfiles[0]?.botProfileId === assignment.profileId;
        if (cap?.botIsMember === false || !preferred && (!cap?.canSend || !cap.botIsMember || group.managementMode === 'MANAGE' && !cap.botIsAdmin)) return [];
        return [{ bindingId: group.runtimeBindingId, accountId: group.binding.whatsAppAccountId, preferred }];
      });
      if (!candidates.some(candidate => candidate.bindingId === this.actorId)) return [];
      return [{ assignment, candidates, scopeId: unit?.unitId ?? assignment.profileId, botProfileId: assignment.profileId,
        groupId: self.id, groupWid: chatId, managementMode: self.managementMode }];
    });
  }

  /** Revalidate membership and revision under the same locks used when changing either. */
  private async current(tx: Prisma.TransactionClient, route: OperationalRoute) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CREWS_SETTING_KEY}))`;
    const [assignment] = await tx.$queryRaw<OperationalAssignment[]>`SELECT * FROM "OperationalAssignment" WHERE id = ${route.assignment.id} FOR SHARE`;
    return assignment?.active && assignment.revision === route.assignment.revision
      && assignmentMembers(assignment, await readCrews(tx)).includes(this.actorId);
  }

  async lease(route: OperationalRoute, workKey: string): Promise<Fence | null> {
    const now = Date.now();
    const starts = new Map(await Promise.all(route.candidates.map(async member => [member.bindingId,
      this.outlook ? await this.outlook(member.accountId, 'groupMessage', 1, now).then(result => result.startAt, () => Infinity) : now] as const)));
    const members = route.candidates.map(member => member.bindingId);
    const ranked = rankCrewBots({ members, eligible: new Set(members), mode: 'synergetic', workKey, startAt: starts, now });
    const preferred = new Set(route.candidates.filter(member => member.preferred && (starts.get(member.bindingId) ?? Infinity) <= now + CREW_CLAIM_STEP_MS).map(member => member.bindingId));
    ranked.sort((a, b) => Number(preferred.has(b)) - Number(preferred.has(a)));
    const rank = ranked.indexOf(this.actorId);
    if (rank < 0 || !Number.isFinite(starts.get(this.actorId))) return null;
    if (rank) await new Promise(resolve => setTimeout(resolve, rank * CREW_CLAIM_STEP_MS));
    return this.db.$transaction(async tx => {
      if (!await this.current(tx, route)) return null;
      const assignmentId = route.assignment.id;
      const revision = route.assignment.revision;
      const at = new Date();
      await tx.operationalWork.createMany({ data: [{ assignmentId, workKey }], skipDuplicates: true });
      const result = await tx.operationalWork.updateMany({ where: { assignmentId, workKey, OR: [
        { state: 'WAITING' }, { state: 'LEASED', leaseUntil: { lt: at } }, { state: 'LEASED', revision: { not: revision } }
      ] }, data: { actorId: this.actorId, revision, state: 'LEASED', fence: { increment: 1 }, leaseUntil: new Date(at.getTime() + LEASE_MS) } });
      if (!result.count) return null;
      const row = await tx.operationalWork.findUniqueOrThrow({ where: { assignmentId_workKey: { assignmentId, workKey } }, select: { id: true, fence: true } });
      return { ...row, assignmentId, revision };
    });
  }

  async begin(route: OperationalRoute, lease: Fence): Promise<boolean> {
    return this.db.$transaction(async tx => {
      if (!await this.current(tx, route)) return false;
      const row = await tx.operationalWork.updateMany({ where: { id: lease.id, fence: lease.fence, actorId: this.actorId,
        revision: lease.revision, state: 'LEASED', leaseUntil: { gt: new Date() } }, data: { state: 'EXECUTING', leaseUntil: null } });
      return row.count === 1;
    });
  }

  async finish(lease: Fence, state: 'DONE' | 'UNCERTAIN') {
    await this.db.operationalWork.updateMany({ where: { id: lease.id, fence: lease.fence, actorId: this.actorId, state: 'EXECUTING' }, data: { state } });
  }
}
