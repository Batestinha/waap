import { createHash } from 'node:crypto';
import type { CrewAssistance, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { blockingRestriction } from '../../transport/accountRestrictions';
import type { PaceOutlookReader } from '../../transport/paceOutlook';
import type { BotJobQueue } from '../../jobs/queue';
import { owedPrompt } from './privateFlowContinuations';
import { activeUnit, serving, chatPool, projectUnit } from '../units/authority';
import { chatLifecycle, departureReason } from '../units/chatDepartures';
import { crewRolesOf, readCrews } from './crewRegistry';
import { repairCoverage } from './crewAccess';
import { planDuty, policyAllows, mayPrepare, type DutyMember } from './assistancePlan';
import { operationalRecoverySchema, assistanceHints } from './operationalWorkRecovery';
import type { OperationalRoute } from './operationalAssignments';

const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const planned = z.object({ source: z.string(), jobId: z.string(), timestamp: z.number(), pluginId: z.string(),
  at: z.number(), hints: assistanceHints.optional() });
const terminal = ['Cancelled','Closed'];
const minute = 60_000;
type Job = Awaited<ReturnType<BotJobQueue['getJob']>>;
type Context = {
  binding: string;
  outlook: PaceOutlookReader;
  wake?(target: string, requestId: string, delay: number): Promise<void>;
  job(source: string, id: string): Promise<Job>;
  operations: Parameters<typeof repairCoverage>[2];
  capabilities(chatId: string): Promise<{ botIsMember: boolean; botIsAdmin: boolean; canSend: boolean }>;
  refresh(chatId: string): Promise<unknown>;
  enabled(): boolean;
  observeOnly: boolean;
  warn(error: unknown): void;
};

/** The request tracks preparation only. OperationalWork remains the sole execution fence. */
export class CrewAssistanceService {
  private scanning = false;
  constructor(private db: PrismaClient, private ctx: Context) {}

  /** Private sender changes stay with the delivery and consent protocols. Only store opaque references. */
  async privateDuty(unitId: string, reference: string, kind: 'Private prompt' | 'Private delivery', deadline: Date) {
    const pool = await serving(this.db, unitId);
    if (!pool?.owner.crewId || !activeUnit(pool.owner) || !pool.members.some(m => m.bindingId === this.ctx.binding)) return;
    const id = digest(unitId, kind, reference);
    const expiresAt = kind === 'Private prompt' ? deadline : new Date(Date.now() + 24 * 60 * minute);
    const created = await this.db.crewAssistance.createMany({ skipDuplicates: true, data: [{
      id, unitId, crewId: pool.owner.crewId, revision: pool.owner.revision, chatId: '', kind, schedule: { reference },
      dueAt: deadline, expiresAt, status: 'Preparing assistance', reason: 'Checking private delivery', nextAt: new Date()
    }] });
    if (created.count) await this.scan(id);
  }

  private async reviewPrivate(row: CrewAssistance) {
    const pool = await serving(this.db, row.unitId);
    if (!pool || !activeUnit(pool.owner) || pool.owner.crewId !== row.crewId || pool.owner.revision !== row.revision ||
      row.expiresAt.getTime() <= Date.now()) return this.record(row, 'Closed', 'The duty ended or changed', false);
    const { reference } = z.object({ reference: z.string() }).parse(row.schedule);
    if (row.kind === 'Private delivery') {
      const delivery = await this.db.outboxMessage.findUnique({ where: { id: reference }, select: { status: true } });
      if (delivery?.status === 'FAILED')
        return this.record(row, 'Critical', 'Private delivery could not meet its deadline', true);
    } else {
      const [session, invite] = await Promise.all([
        this.db.flowSession.findUnique({ where: { id: reference } }),
        this.db.flowContinuation.findUnique({ where: { flowSessionId: reference } })
      ]);
      if (session?.unitId === row.unitId && owedPrompt(session, Date.now()) && !invite)
        return this.record(row, 'Coverage gap', 'No authorized sender can continue before expiry', true);
    }
    await this.record(row, 'Closed', 'No longer blocked', false);
  }

  async scheduled(job: Job) {
    if (!job || job.data.type !== 'plugin.job' || job.delay <= 0) return;
    const { pluginId, unitId, groupWid, commandConversation, assistance } = job.data.payload;
    if (!groupWid || commandConversation || !unitId) return;
    const pool = await chatPool(this.db, groupWid);
    const origin = pool?.members.find(m => m.bindingId === this.ctx.binding);
    if (!pool?.owner.crewId || pool.owner.unitId !== unitId || !origin) return;
    if (!await this.db.pluginInstance.count({ where: { pluginId, botProfileId: origin.profileId, enabled: true } })) return;
    const hints = assistanceHints.safeParse(assistance).data;
    const at = job.timestamp + job.delay;
    const id = digest(unitId, pool.owner.revision, 'job:' + this.ctx.binding + ':' + job.id + ':' + job.timestamp + ':' + pluginId);
    const schedule = { source: this.ctx.binding, jobId: job.id, timestamp: job.timestamp, at, pluginId, ...(hints && { hints }) };
    await this.db.crewAssistance.createMany({ skipDuplicates: true, data: [{
      id,
      unitId, crewId: pool.owner.crewId, revision: pool.owner.revision, chatId: groupWid, kind: 'Scheduled job',
      schedule: JSON.parse(JSON.stringify(schedule)), dueAt: hints?.deadline ? new Date(hints.deadline) : null,
      expiresAt: new Date(at + 30 * minute), status: 'Scheduled', reason: 'Check before dispatch',
      nextAt: new Date(Math.max(Date.now(), at - 5 * minute))
    }] });
    await this.ctx.wake?.(this.ctx.binding, id, Math.max(0, at - 5 * minute - Date.now()));
  }

  async request(route: OperationalRoute, workKey: string) {
    const { unitId, groupWid: chatId, assignment } = route;
    const work = await this.db.operationalWork.findUnique({ where: { assignmentId_workKey: { assignmentId: assignment.id, workKey } } });
    if (!work?.expiresAt || work.state !== 'WAITING' || !work.observedBindingId || work.observedRevision !== assignment.revision) return;
    const input = operationalRecoverySchema.safeParse(work.recoveryJson).data;
    const pool = await chatPool(this.db, chatId);
    if (!input || pool?.owner.crewId !== assignment.routeId || pool.owner.unitId !== unitId || !pool.members.length) return;
    const id = digest(unitId, pool.owner.revision, workKey);
    const hints = input.kind === 'job' ? input.assistance : undefined;
    await this.db.crewAssistance.createMany({ skipDuplicates: true, data: [{
      id, unitId, crewId: assignment.routeId, revision: pool.owner.revision, chatId, kind: input.kind,
      workId: work.id, dueAt: hints?.deadline ? new Date(hints.deadline) : null, expiresAt: work.expiresAt,
      status: 'Preparing assistance', reason: 'Checking eligible crew members', nextAt: new Date()
    }] });
    if (input.kind === 'job') {
      // Dispatch can race with the preflight sweep seeing an active queue job. A validated waiting
      // work item takes over the preflight row, but never overrides an operator's decision.
      const prior = await this.db.crewAssistance.findUnique({ where: { id } });
      if (prior && !prior.workId && prior.status !== 'Cancelled') {
        await this.db.crewAssistance.updateMany({ where: { id, workId: null, crewId: assignment.routeId,
          revision: pool.owner.revision, version: prior.version }, data: {
          ...(prior.status === 'Closed' && { status: 'Preparing assistance', reason: 'Checking eligible crew members' }),
          workId: work.id, expiresAt: work.expiresAt, nextAt: new Date(), version: { increment: 1 }
        } });
      }
    }
    await this.scan(id);
  }

  /** A delayed job can be cancelled or replaced while approval is pending. */
  private async duty(row: CrewAssistance) {
    if (row.expiresAt.getTime() <= Date.now()) return;
    if (row.workId) {
      const w = await this.db.operationalWork.findUnique({ where: { id: row.workId }, include: { assignment: true } });
      if (!w || !w.observedBindingId || w.observedUnitId !== row.unitId || w.observedRevision !== w.assignment.revision ||
        !w.assignment.active || w.assignment.routeId !== row.crewId || w.assignment.routeKind !== 'crew' ||
        w.assignment.targetId !== row.chatId || w.state !== 'WAITING') return;
      const task = operationalRecoverySchema.safeParse(w.recoveryJson).data;
      if (!task) return;
      return { plugin: task.pluginId, pinned: w.localReplayOnly ? w.observedBindingId : null,
        calls: task.kind === 'job' ? task.assistance?.calls ?? 1 : 1,
        admission: task.kind === 'participant' && task.event.action === 'membership_request', at: Date.now() };
    }
    const s = planned.parse(row.schedule);
    const job = await this.ctx.job(s.source, s.jobId);
    if (!job || job.id !== s.jobId || job.timestamp !== s.timestamp || job.data.type !== 'plugin.job' || job.data.payload.commandConversation ||
      job.data.payload.groupWid !== row.chatId || job.data.payload.unitId !== row.unitId || job.data.payload.pluginId !== s.pluginId ||
      !['delayed','waiting','prioritized'].includes(await job.getState())) return;
    return { source: s.source, plugin: s.pluginId, pinned: s.hints?.transferable ? null : s.source, calls: s.hints?.calls ?? 1, admission: false, at: s.at };
  }

  private async evaluate(row: CrewAssistance) {
    const task = await this.duty(row);
    if (!task) return;
    const pool = await chatPool(this.db, row.chatId);
    if (!pool || pool.owner.unitId !== row.unitId || pool.owner.crewId !== row.crewId ||
      pool.owner.revision !== row.revision || !pool.members.some(m => m.bindingId === this.ctx.binding)) return;
    const ids = pool.members.flatMap(m => m.bindingId ?? []);
    const [groups, dismantled, bindings, plugins] = await Promise.all([
      this.db.groupRegistry.findMany({ where: { chatId: row.chatId, runtimeBindingId: { in: ids } },
        include: { capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1 }, chatProfiles: true } }),
      this.db.dismantledChat.count({ where: { chatId: row.chatId } }),
      this.db.runtimeBinding.findMany({ where: { id: { in: ids }, desiredRunning: true, whatsAppSession: { state: 'READY' } },
        select: { id: true, whatsAppAccountId: true, account: { select: { retiredAt: true, restrictions: true, identityId: true, wid: true } } } }),
      task.plugin ? this.db.pluginInstance.findMany({ where: { enabled: true, pluginId: task.plugin,
        botProfileId: { in: pool.members.map(m => m.profileId) } }, select: { botProfileId: true } }) : []
    ]);
    if (chatLifecycle(groups, !!dismantled) !== 'Current') return;
    if ('source' in task) {
      if (!pool.members.some(m => m.bindingId === task.source && plugins.some(p => p.botProfileId === m.profileId))) return;
      // Normal dispatch creates a missing assignment. It cannot revive a disabled or reassigned route.
      const assignments = await this.db.operationalAssignment.findMany({ where: {
        targetId: row.chatId, targetKind: { in: ['group', 'community'] }, profileId: pool.owner.defaultProfileId
      }, select: { active: true, routeKind: true, routeId: true } });
      if (assignments.length && !assignments.some(a => a.active && a.routeKind === 'crew' && a.routeId === row.crewId)) return;
    }
    const now = Date.now();
    const members: DutyMember[] = [];
    for (const binding of bindings) {
      const { account, whatsAppAccountId: id } = binding;
      if (account.retiredAt || blockingRestriction(account.restrictions)) continue;
      const m = pool.members.find(m => m.bindingId === binding.id)!;
      const group = groups.find(g => g.runtimeBindingId === binding.id);
      if (group && !mayPrepare(group)) continue;
      const cap = group?.capabilitySnapshots[0];
      const needsAdmin = group?.managementMode === 'MANAGE' || task.admission;
      const enrolled = group?.enrollmentStatus === 'ENROLLED' && !departureReason(group);
      const enabled = (!task.pinned || task.pinned === binding.id) && (!task.plugin || plugins.some(p => p.botProfileId === m.profileId))
        && (!task.admission || group?.managementMode === 'MANAGE');
      const [work, change, lookup] = await Promise.all([
        this.ctx.outlook(id, task.admission ? 'groupChange' : 'groupMessage', task.calls, Math.max(now, task.at)),
        this.ctx.outlook(id, 'groupChange', 1, now), this.ctx.outlook(id, 'lookup', 2, now)
      ]).catch(() => [undefined, undefined, undefined] as const);
      const canAct = !!(enrolled && group.chatProfiles.some(p => p.botProfileId === m.profileId) && cap?.botIsMember && cap.canSend &&
        (!needsAdmin || cap.botIsAdmin) && (!task.admission || cap.canApproveMembers));
      members.push({ botId: m.botId, binding: binding.id, enabled: enabled && (canAct || !!(account.identityId && account.wid)),
        enrollmentStatus: group?.enrollmentStatus ?? 'ABSENT', whatsAppDeparture: group?.whatsAppDeparture ?? null,
        standsAside: !!group?.standsAside, member: cap?.botIsMember, admin: cap?.botIsAdmin, needsAdmin, canAct,
        canAdd: !!(enrolled && cap?.canAddMembers), canPromote: !!(enrolled && cap?.canPromoteDemote),
        finish: work?.doneAt ?? Infinity, setup: change && lookup ? Math.max(1000, change.doneAt - now) + Math.max(1000, lookup.doneAt - now) : Infinity });
    }
    const result = planDuty(members, row.dueAt?.getTime());
    const path = result.best;
    const identity = (id: string) => bindings.find(b => b.id === id)?.account.identityId;
    const proposal = path ? digest(row.id, row.revision, path.operation, path.via.binding, identity(path.via.binding),
      path.target.binding, identity(path.target.binding)) : null;
    return { ...result, proposal, policy: pool.owner.assistancePolicy, members };
  }

  async scan(id?: string) {
    if ((!id && this.scanning) || !this.ctx.enabled()) return;
    if (!id) this.scanning = true;
    try {
      const crews = crewRolesOf(await readCrews(this.db), this.ctx.binding).map(r => r.crew.id);
      if (!crews.length) return;
      const rows = await this.db.crewAssistance.findMany({ where: { ...(id && { id }), crewId: { in: crews },
        nextAt: { lte: new Date() }, status: { notIn: terminal } }, orderBy: { nextAt: 'asc' }, take: 12 });
      for (const row of rows) {
        if (!this.ctx.enabled()) break;
        try { await this.process(row); } catch (error) { this.ctx.warn(error); }
      }
    } finally { if (!id) this.scanning = false; }
  }

  private async record(row: CrewAssistance, status: string, reason: string, required: boolean,
    proposal: string | null = null, path?: ReturnType<typeof planDuty>['best']) {
    if (!required && status === 'Coverage gap') status = 'Assistance unavailable';
    const nextAt = status === 'Critical' && !row.chatId ? new Date(Math.min(+row.expiresAt, Date.now() + 10 * minute)) :
      new Date(Date.now() + (status === 'Verifying' ? 0 : status === 'Preparing assistance' ? 5000 : 2 * minute));
    const data = { status, reason, required, nextAt, proposal, targetId: path?.target.botId ?? row.targetId,
      viaId: path?.via.botId ?? row.viaId, operation: path?.operation ?? row.operation,
      ...(row.proposal !== proposal && { approved: null }) };
    if (row.status === status && row.proposal === proposal && row.reason === reason && row.required === required) {
      await this.db.crewAssistance.updateMany({ where: { id: row.id, version: row.version }, data: { nextAt } });
      return;
    }
    await this.db.$transaction(async tx => {
      const changed = await tx.crewAssistance.updateMany({ where: { id: row.id, version: row.version },
        data: { ...data, version: { increment: 1 } } });
      if (!changed.count) return;
      const key = { sourceKind: 'crew.assistance', sourceId: row.id };
      await tx.auditLog.create({ data: { action: 'crew.assistance.changed', unitId: row.unitId,
        targetJson: { requestId: row.id, chatId: row.chatId }, metadataJson: { status, reason, targetId: data.targetId,
          viaId: data.viaId, operation: data.operation, actor: row.actor } } });
      if (required && ['Approval required','Coverage gap','Critical'].includes(status)) {
        const unit = await tx.unit.findUniqueOrThrow({ where: { id: row.unitId }, select: { name: true } });
        const notice = { title: unit.name + ' · ' + status, detail: row.kind + ' · ' + reason, domain: 'runtime',
          severity: status === 'Critical' ? 'critical' : 'warning', category: 'runtime-problems', referenceId: row.unitId,
          contentHash: digest(status, reason), resolvedAt: null };
        await tx.operatorConsoleNotification.upsert({ where: { sourceKind_sourceId: key },
          create: { ...key, ...notice }, update: { ...notice, lastOccurredAt: new Date(), readAt: null } });
      } else await tx.operatorConsoleNotification.updateMany({ where: { ...key, resolvedAt: null }, data: { resolvedAt: new Date() } });
    });
  }

  private async process(row: CrewAssistance) {
    if (!row.chatId) return this.reviewPrivate(row);
    const plan = await this.evaluate(row);
    if (!plan) return this.record(row, 'Closed', 'The duty ended or its assignment changed', false);
    const { best, proposal, required } = plan;
    if (row.status === 'Declined' || row.status === 'Declined request') {
      return this.record(row, 'Declined request', 'Access change declined', required);
    }
    const reason = !plan.covered ? 'No eligible responder' : required ? 'Deadline at risk' : 'Earlier estimated completion';
    if (row.dueAt && +row.dueAt <= Date.now() && required)
      return this.record(row, 'Critical', 'The requested deadline has passed', true);
    if (row.status === 'Verifying' && row.targetId) {
      const target = plan.members.find(m => m.botId === row.targetId && m.enabled);
      if (target && target.binding !== this.ctx.binding) {
        if (Date.now() - row.updatedAt.getTime() >= 2 * minute)
          await this.record(row, 'Coverage gap', 'The assisting account has not confirmed access', required);
        return;
      }
      if (target) {
        await this.verify(row, target, required);
        return;
      }
    }
    if (!best || !proposal) {
      await this.record(row, required ? 'Coverage gap' : 'Covered', required ? reason : 'Existing access is sufficient', required);
      const fastest = plan.members.filter(m => m.enabled && m.canAct).sort((a,b) => a.finish - b.finish)[0];
      if (!required && row.workId && fastest && fastest.binding !== this.ctx.binding && row.status !== 'Covered')
        await this.ctx.wake?.(fastest.binding, row.id, 2000);
      return;
    }
    const { via, target, operation } = best;
    if (this.ctx.observeOnly) return this.record(row, required ? 'Coverage gap' : 'Covered',
      'Observation only · ' + reason, required, proposal, best);
    if (operation === 'refresh' && row.operation === 'refresh' && row.targetId === target.botId && ['Coverage gap','Assistance unavailable'].includes(row.status))
      return this.record(row, 'Coverage gap', 'Review the verified capabilities', required, proposal, best);
    if (!policyAllows(plan.policy, operation) && row.approved !== proposal)
      return this.record(row, 'Approval required', reason, required, proposal, best);
    if (via.binding !== this.ctx.binding) {
      await this.ctx.wake?.(via.binding, row.id, 0);
      return;
    }
    if (!await this.claim(row)) return;
    if (operation === 'refresh') {
      await this.verify(row, target, required, best, proposal);
      return;
    }
    try {
      const key = digest(row.chatId, target.binding, operation);
      // A timeout may mean WhatsApp accepted the request. Re-inspect without submitting it again.
      const pending = await this.db.crewAccessAttempt.findUnique({ where: { key } });
      const result = await repairCoverage(this.db, { action: 'repair', operation: pending ? 'refresh' : operation, chatId: row.chatId, unitId: row.unitId,
        revision: row.revision, via: via.botId, botId: target.botId, confirm: true }, this.ctx.operations, async () => {
        const live = await this.evaluate(row);
        if (!this.ctx.enabled() || live?.proposal !== proposal || (!policyAllows(live.policy, operation) && row.approved !== proposal))
          throw new Error('Assistance conditions changed.');
        await this.db.$transaction(async tx => {
          await tx.crewAssistance.findUniqueOrThrow({ where: { id: row.id, version: row.version } });
          await tx.unitAuthority.findUniqueOrThrow({ where: { unitId: row.unitId, crewId: row.crewId, revision: row.revision } });
          await tx.crewAccessAttempt.create({ data: { key, requestId: row.id, operation } });
          await tx.auditLog.create({ data: { action: 'crew.access.requested', unitId: row.unitId,
            targetJson: { requestId: row.id, chatId: row.chatId, via: via.botId, target: target.botId, operation },
            metadataJson: { policy: live.policy, actor: row.actor } } });
        });
      });
      if (!result.member || operation === 'promote' && !result.admin) {
        return this.record(row, 'Coverage gap', 'Access unconfirmed. Check pending invitations or permissions.', required, proposal, best);
      }
      await this.db.crewAccessAttempt.deleteMany({ where: { key } });
      await this.record(row, 'Verifying', 'Checking access on the assisting account', required, proposal, best);
      await this.ctx.wake?.(target.binding, row.id, 1000);
    } catch (error) {
      this.ctx.warn(error);
      await this.record(row, 'Coverage gap', 'Access unconfirmed. Check pending invitations or permissions.', required, proposal, best);
    }
  }

  private async claim(row: CrewAssistance) {
    const changed = await this.db.crewAssistance.updateMany({ where: { id: row.id, version: row.version,
      nextAt: { lte: new Date() } }, data: { version: { increment: 1 }, nextAt: new Date(Date.now() + 2 * minute) } });
    if (changed.count) row.version++;
    return changed.count === 1;
  }

  private async verify(row: CrewAssistance, target: DutyMember, required: boolean, path?: ReturnType<typeof planDuty>['best'], proposal?: string) {
    if (this.ctx.observeOnly || target.binding !== this.ctx.binding || !this.ctx.enabled()) return;
    if (!path && !await this.claim(row)) return;
    try {
      const observedAt = new Date();
      const cap = await this.ctx.capabilities(row.chatId);
      if (!cap.botIsMember || row.operation === 'promote' && !cap.botIsAdmin) {
        if (!cap.botIsMember) await this.ctx.refresh(row.chatId);
        throw new Error('Access not confirmed.');
      }
      if (!await this.duty(row)) return this.record(row, 'Closed', 'Work is no longer pending', false);
      await this.db.$transaction(async tx => {
        const pool = await chatPool(tx, row.chatId);
        if (pool?.owner.unitId !== row.unitId || pool.owner.crewId !== row.crewId || pool.owner.revision !== row.revision ||
          !pool.members.some(m => m.botId === target.botId && m.bindingId === target.binding) ||
          await tx.dismantledChat.count({ where: { chatId: row.chatId } })) throw new Error('Assignment changed.');
        const key = { chatId: row.chatId, runtimeBindingId: target.binding };
        const before = await tx.groupRegistry.findUnique({ where: { runtimeBindingId_chatId: key } });
        if (before && (!mayPrepare(before) || before.membershipObservedAt && before.membershipObservedAt > observedAt))
          throw new Error('New membership evidence requires review.');
        if (!before || before.enrollmentStatus !== 'ENROLLED' || before.whatsAppDeparture) {
          const data = { membershipObservedAt: observedAt, enrollmentStatus: 'ENROLLED' as const, whatsAppDeparture: null };
          const current = await tx.groupRegistry.findFirstOrThrow({ where: { chatId: row.chatId, enrollmentStatus: 'ENROLLED',
            standsAside: false, whatsAppDeparture: null, runtimeBindingId: { in: pool.members.flatMap(m => m.bindingId ?? []) } },
            select: { displayName: true } });
          await tx.groupRegistry.upsert({ where: { runtimeBindingId_chatId: key },
            create: { ...key, displayName: current.displayName, ...data }, update: data });
        }
        await projectUnit(tx, row.unitId, false);
      }, { isolationLevel: 'Serializable' });
      await this.ctx.refresh(row.chatId);
      const fresh = await this.evaluate(row);
      const available = fresh?.members.some(m => m.binding === target.binding && m.canAct && m.enabled);
      if (available) return this.record(row, 'Covered', 'Assisting account verified', false, null, path);
      if (fresh?.best?.operation === 'promote') {
        await this.record(row, 'Preparing assistance', 'Administrator access needed', fresh.required);
        await this.ctx.wake?.(fresh.best.via.binding, row.id, 5500);
        return;
      }
      throw new Error('The required capabilities are unavailable.');
    } catch (error) {
      this.ctx.warn(error);
      await this.record(row, 'Coverage gap', 'Review the verified capabilities', required, proposal ?? null, path);
    }
  }
}
