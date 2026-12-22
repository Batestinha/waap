import { activeUnit } from '../units/authority';
import { blockingRestriction } from '../../transport/accountRestrictions';
import { randomUUID } from 'node:crypto';
import { Prisma, type FlowContinuation, type FlowSession, type PrismaClient } from '@prisma/client';
import type { PaceOutlook, PaceOutlookReader } from '../../transport/paceOutlook';
import { CREWS_SETTING_KEY, crewRolesOf, crewRoleOf, readCrews } from './crewRegistry';
import { crewMembers } from './crewWork';

const MINUTE = 60_000;
const OFFLINE_WAIT = 15 * MINUTE;
export const FLOW_PRIVATE_DELIVERY_FALLBACK_KEY = '__privateDeliveryFallback';
const record = (value: Prisma.JsonValue | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const inviteKey = (id: string) => 'flow-continuation/' + id;

export function owedPrompt(session: FlowSession, now: number): string | undefined {
  if (!session.continuationMinutes || !session.unitId || !session.ownerPluginId || session.status !== 'ACTIVE' ||
      session.conversationContext !== 'PRIVATE' || session.expiresAt.getTime() <= now) return;
  const state = record(session.stateJson);
  const delivery = record(state?.promptDelivery);
  if (delivery?.status === 'pending' && delivery.stepId === state?.currentStepId
      && typeof delivery.deliveryKey === 'string' && !delivery.attemptId
      && !delivery.prefaceDeliveredAt && !delivery.prefaceMessageId && delivery.introduction === undefined) {
    return delivery.deliveryKey;
  }
}

export function needsContinuation(now: number, owedSince: number, expires: number, usefulMinutes: number, forecast: PaceOutlook, sourceReady: boolean) {
  if (expires <= now || (forecast.pausedUntil ?? 0) > now) return false;
  if (!sourceReady) return now >= owedSince + OFFLINE_WAIT;
  return forecast.doneAt > Math.min(expires, owedSince + usefulMinutes * MINUTE) && forecast.startAt > now;
}

type Tx = Prisma.TransactionClient;
type Session = FlowSession;
interface Candidate { id: string; account: string; label: string; ready: boolean; known: boolean; chatId: string }
interface Options {
  blocked?(unitId: string, sessionId: string, deadline: Date): Promise<void>;
  outlook: PaceOutlookReader;
  portable(session: Session): Promise<boolean>;
  wake(binding: string, key: string): Promise<void>;
  resume(session: string): Promise<unknown>;
  invitation(identity: string, scope: string, source: string, target: string, token: string): Promise<string>;
}

export async function lockPrivateFlowRecipient(db: Tx, binding: string, identity: string) {
  const subject = JSON.stringify(['private-flow-recipient', binding, identity]);
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${subject}, 0))`;
}

export class PrivateFlowContinuations {
  private scanning = false;
  constructor(private readonly db: PrismaClient, private readonly binding: string, private readonly options: Options) {}

  /** An active, plugin-enabled duty must cover the same group and profile for both sender accounts. */
  private async audience(db: Tx, session: Session) {
    if (!session.unitId || !session.ownerPluginId) return;
    const authority = await db.unitAuthority?.findUnique({ where: { unitId: session.unitId } });
    if (authority && (!authority.crewId || !activeUnit(authority))) return;
    const role = crewRoleOf(await readCrews(db), session.runtimeBindingId, authority?.crewId ?? undefined);
    if (!role) return;
    const members = crewMembers(role.crew);
    const origin = session.originContext === 'GROUP' ? session.originChatId : null;
    const units = await db.unitChat.findMany({ where: { unitId: session.unitId }, select: { chatId: true } });
    const covered = new Set(units.map(row => row.chatId));
    const groups = await db.groupRegistry.findMany({
      where: { runtimeBindingId: { in: members }, enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null,
        ...(origin ? { chatId: origin } : { OR: [{ chatProfiles: { some: { botProfileId: session.unitId } } }, { chatId: { in: [...covered] } }] }) },
      select: { runtimeBindingId: true, chatId: true, managementMode: true,
        communityMetadata: { select: { isCommunity: true } },
        accessRecords: { where: { identityId: session.identityId, active: true, sourceKind: { in: ['MANAGED_GROUP_MEMBER', 'MANAGED_GROUP_ADMIN'] } },
          select: { runtimeBindingId: true } },
        chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }], take: 1, select: { botProfileId: true } },
        capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1, select: { botIsMember: true, botIsAdmin: true, canSend: true } } }
    });
    const sources = groups.filter(row => row.runtimeBindingId === session.runtimeBindingId
      && row.accessRecords.some(access => access.runtimeBindingId === row.runtimeBindingId)
      && row.capabilitySnapshots[0]?.botIsMember !== false && row.chatProfiles[0]
      && (covered.has(row.chatId) || row.chatProfiles[0].botProfileId === session.unitId));
    if (!sources.length) return;
    const targetIds = sources.map(row => row.chatId);
    const [duties, dismantled] = await Promise.all([
      db.operationalAssignment.findMany({ where: { active: true, routeKind: 'crew', routeId: role.crew.id, targetId: { in: targetIds } },
        select: { targetId: true, targetKind: true, profileId: true } }),
      db.dismantledChat.findMany({ where: { chatId: { in: targetIds } }, select: { chatId: true } })
    ]);
    const enabled = await db.pluginInstance.findMany({ where: { enabled: true, pluginId: session.ownerPluginId,
      botProfileId: { in: authority ? groups.flatMap(row => row.chatProfiles.map(p => p.botProfileId)) : duties.map(row => row.profileId) } }, select: { botProfileId: true } });
    const targets = duties.filter(duty => !dismantled.some(row => row.chatId === duty.targetId)
      && (!authority || duty.profileId === authority.defaultProfileId)
      && sources.some(source => source.chatId === duty.targetId
        && (authority || source.chatProfiles[0]!.botProfileId === duty.profileId)
        && enabled.some(row => row.botProfileId === source.chatProfiles[0]!.botProfileId)
        && duty.targetKind === (groups.some(group => group.chatId === source.chatId && group.communityMetadata?.isCommunity) ? 'community' : 'group')));
    if (!targets.length) return;
    const eligible = new Set(groups.filter(group => {
      const cap = group.capabilitySnapshots[0];
      return group.accessRecords.some(access => access.runtimeBindingId === group.runtimeBindingId) && cap?.botIsMember && cap.canSend
        && (group.managementMode !== 'MANAGE' || cap.botIsAdmin)
        && enabled.some(row => row.botProfileId === group.chatProfiles[0]?.botProfileId)
        && targets.some(duty => duty.targetId === group.chatId && (authority || duty.profileId === group.chatProfiles[0]?.botProfileId));
    }).map(group => group.runtimeBindingId));

    const identity = await db.waIdentity.findUnique({ where: { id: session.identityId }, select: { wid: true, aliases: { select: { wid: true } } } });
    if (!identity) return;
    const aliases = [...new Set([identity.wid, ...identity.aliases.map(alias => alias.wid)])].filter(wid => /@(s\.whatsapp\.net|lid|c\.us)$/.test(wid));
    const originalChat = session.conversationChatId ?? session.chatId;
    if (!aliases.includes(originalChat)) return;
    const bindings = await db.runtimeBinding.findMany({ where: { id: { in: [...eligible, session.runtimeBindingId] } },
      select: { id: true, displayName: true, whatsAppAccountId: true, desiredRunning: true, account: { select: { retiredAt: true, restrictions: true } }, whatsAppSession: { select: { state: true } } } });
    const candidates = await Promise.all(bindings.map(async binding => {
      const source = binding.id === session.runtimeBindingId;
      if (binding.account?.retiredAt || blockingRestriction(binding.account?.restrictions ?? [])) return;
      const prior = await db.waMessage.findFirst({
        where: { runtimeBindingId: binding.id, chatId: source ? originalChat : { in: aliases }, fromMe: false, archiveDisposition: 'user_content' },
        orderBy: [{ timestamp: 'desc' }, { id: 'desc' }], select: { chatId: true }
      });
      if (!source && !prior) return;
      return { id: binding.id, account: binding.whatsAppAccountId, label: binding.displayName || 'WhatsApp',
        ready: binding.desiredRunning && binding.whatsAppSession.state === 'READY',
        known: Boolean(prior), chatId: prior?.chatId ?? originalChat };
    }));
    return { crewId: role.crew.id, candidates: candidates.filter(candidate => candidate !== undefined) };
  }

  private async forecast(candidate: Candidate, now: number, count: number) {
    const forecast = await this.options.outlook(candidate.account, candidate.known ? 'privateKnown' : 'privateNew', count, now);
    if (!Number.isFinite(forecast.startAt) || !Number.isFinite(forecast.doneAt)) throw new Error('Continuation pace is unavailable.');
    return forecast;
  }

  async scan() {
    if (this.scanning) return;
    this.scanning = true;
    try {

      const crews = crewRolesOf(await readCrews(this.db), this.binding);
      if (!crews.length) return;
      const now = new Date();
      const pending = await this.db.flowSession.findMany({ where: { runtimeBindingId: this.binding, status: 'ACTIVE',
        expiresAt: { gt: now }, resumedContinuation: { is: { status: 'ACCEPTED', targetBindingId: this.binding } },
        OR: ['pending', 'dispatching'].map(status => ({ stateJson: { path: ['promptDelivery', 'status'], equals: status } })) },
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], select: { id: true }, take: 100 });
      const sessions = await this.db.flowSession.findMany({ where: { runtimeBindingId: { in: crews.flatMap(c => crewMembers(c.crew)) }, continuationMinutes: { not: null },
        expiresAt: { gt: now }, conversationContext: 'PRIVATE', status: 'ACTIVE', continuation: null,
        stateJson: { path: ['promptDelivery', 'status'], equals: 'pending' } }, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take: 40 });

      // A failure in one row must leave the other durable intents recoverable on this pass.
      let firstError: unknown;
      for (const row of pending) {
        try { await this.options.resume(row.id); } catch (error) { firstError ??= error; }
      }
      for (const session of sessions) {
        try { await this.offer(session, now.getTime()); } catch (error) { firstError ??= error; }
      }
      if (firstError) throw firstError;
    } finally { this.scanning = false; }
  }

  private async offer(session: Session, now: number) {
    const key = owedPrompt(session, now);
    if (!key || !await this.options.portable(session)) return;
    const audience = await this.audience(this.db, session);
    const source = audience?.candidates.find(row => row.id === session.runtimeBindingId);
    if (!audience || !source) return;
    const original = await this.forecast(source, now, 1);
    if (!needsContinuation(now, session.updatedAt.getTime(), session.expiresAt.getTime(), session.continuationMinutes!, original, source.ready)) return;
    const peers = await Promise.all(audience.candidates.filter(row => row.id !== source.id && row.account !== source.account && row.ready)
      .map(async row => ({ row, forecast: await this.forecast(row, now, 2) })));
    const best = peers.filter(({ forecast }) => (forecast.pausedUntil ?? 0) <= now
      && forecast.doneAt < Math.min(source.ready ? original.doneAt : Infinity, session.expiresAt.getTime()))
      .sort((a, b) => a.forecast.doneAt - b.forecast.doneAt || a.row.id.localeCompare(b.row.id))[0]?.row;
    if (!best && (!source.ready || original.doneAt >= session.expiresAt.getTime()))
      await this.options.blocked?.(session.unitId!, session.id, session.expiresAt);
    if (!best || this.binding !== best.id) return;
    const invite = source.ready && source.known && original.startAt <= now + MINUTE ? source : best;
    const id = randomUUID();
    const text = await this.options.invitation(session.identityId, session.unitId!, source.label, best.label, id);
    const inserted = await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CREWS_SETTING_KEY}))`;
      const live = await tx.flowSession.findUniqueOrThrow({ where: { id: session.id } });
      if (live.runtimeBindingId !== source.id || owedPrompt(live, Date.now()) !== key || crewRoleOf(await readCrews(tx), best.id, audience.crewId)?.crew.id !== audience.crewId) return false;
      const result = await tx.flowContinuation.createMany({ data: [{ id, flowSessionId: session.id, deliveryKey: key, sourceBindingId: source.id,
        targetBindingId: best.id, inviteBindingId: invite.id, crewId: audience.crewId, identityId: session.identityId,
        chatId: invite.chatId, targetChatId: best.chatId, expiresAt: session.expiresAt }], skipDuplicates: true });
      if (!result.count) return false;
      await tx.outboxMessage.create({ data: { runtimeBindingId: invite.id, dedupeKey: inviteKey(id), chatId: invite.chatId,
        deliveryClass: 'INTERACTIVE', payloadJson: { kind: 'text', text, continuationOfferId: id, deliverBy: session.expiresAt.toISOString() } } });
      return true;
    });
    if (inserted) await this.options.wake(invite.id, inviteKey(id));
  }

  private async current(db: Tx, offer: FlowContinuation, session: Session | null) {
    const now = Date.now();
    if (!session || offer.status !== 'OFFERED' || offer.expiresAt.getTime() <= now
      || session.runtimeBindingId !== offer.sourceBindingId || session.identityId !== offer.identityId
      || owedPrompt(session, now) !== offer.deliveryKey || !await this.options.portable(session)) return;
    const audience = await this.audience(db, session);
    if (audience?.crewId !== offer.crewId) return;
    const source = audience.candidates.find(row => row.id === offer.sourceBindingId);
    const invite = audience.candidates.find(row => row.id === offer.inviteBindingId && row.known && row.ready && row.chatId === offer.chatId);
    const peer = audience.candidates.find(row => row.id === offer.targetBindingId && row.ready && row.chatId === offer.targetChatId);
    if (!source || !invite || !peer || source.account === peer.account) return;
    const [original, target] = await Promise.all([this.forecast(source, now, 1), this.forecast(peer, now, 1)]);
    if ((target.pausedUntil ?? 0) > now || target.doneAt >= Math.min(source.ready ? original.doneAt : Infinity, session.expiresAt.getTime())
      || !needsContinuation(now, session.updatedAt.getTime(), session.expiresAt.getTime(), session.continuationMinutes!, original, source.ready)) return;
    return peer;
  }

  async maySend(id: string, chatId: string) {
    const offer = await this.db.flowContinuation.findUnique({ where: { id }, include: { session: true } });
    if (!offer || offer.inviteBindingId !== this.binding || offer.chatId !== chatId) return false;
    if (await this.current(this.db, offer, offer.session)) return true;
    await this.db.flowContinuation.updateMany({ where: { id, status: 'OFFERED' }, data: { status: 'CANCELLED', decidedAt: new Date() } });
    return false;
  }

  async mayUseResumed(sessionId: string, chatId?: string, identityId?: string) {
    const offer = await this.db.flowContinuation.findUnique({ where: { resumedSessionId: sessionId }, include: { session: true, resumedSession: true } });
    if (!offer) return true;
    const resumed = offer.resumedSession;
    if (offer.status !== 'ACCEPTED' || offer.targetBindingId !== this.binding || !offer.session || !resumed || resumed.status !== 'ACTIVE'
      || resumed.runtimeBindingId !== this.binding || resumed.identityId !== offer.identityId || resumed.conversationChatId !== offer.targetChatId
      || resumed.ownerPluginId !== offer.session.ownerPluginId || resumed.unitId !== offer.session.unitId
      || resumed.conversationContext !== 'PRIVATE' || resumed.expiresAt <= new Date()
      || (chatId !== undefined && chatId !== offer.targetChatId) || (identityId !== undefined && identityId !== offer.identityId) || !await this.options.portable(resumed)) return false;
    const audience = await this.audience(this.db, offer.session);
    if (audience?.crewId !== offer.crewId) return false;
    const peer = audience.candidates.find(row => row.id === this.binding && row.ready && row.chatId === offer.targetChatId);
    if (!peer) return false;
    const now = Date.now();
    const pace = await this.forecast(peer, now, 1).catch(() => undefined);
    return Boolean(pace && (pace.pausedUntil ?? 0) <= now);
  }

  async answer(text: string | undefined, identityId: string, chatId: string, receivedAt: Date, messageAt: Date): Promise<boolean> {
    const match = /^\/(continue|decline)\s+([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(text?.trim() ?? '');
    if (!match) return false;
    const offerId = match[2]!.toLowerCase();
    const result = await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CREWS_SETTING_KEY}))`;
      const offer = await tx.flowContinuation.findFirst({ where: { id: offerId, identityId, chatId, inviteBindingId: this.binding }, include: { session: true } });
      if (!offer) return { handled: false };
      if (offer.status !== 'OFFERED') return { handled: true };
      const receipt = await tx.outboxMessage.findUnique({ where: { dedupeKey: inviteKey(offer.id) },
        select: { runtimeBindingId: true, chatId: true, status: true, providerMessageId: true, sentAt: true } });
      if (receipt?.status !== 'SENT' || !receipt.providerMessageId || !receipt.sentAt
        || receipt.runtimeBindingId !== this.binding || receipt.chatId !== chatId
        || !(receivedAt >= receipt.sentAt && receivedAt < offer.expiresAt)
        || !(messageAt.getTime() >= Math.floor(receipt.sentAt.getTime() / 1000) * 1000)) return { handled: true };

      const accept = match[1]!.toLowerCase() === 'continue';
      const peer = accept ? await this.current(tx, offer, offer.session) : undefined;
      // The claimed offer serializes consent and decline. The recipient lock also covers ordinary private flow starts.
      const claimed = await tx.flowContinuation.updateMany({ where: { id: offer.id, status: 'OFFERED' },
        data: { status: accept ? 'CANCELLED' : 'DECLINED', decidedAt: new Date() } });
      const previous = offer.session;
      if (!claimed.count || !peer || !previous) return { handled: true };
      await lockPrivateFlowRecipient(tx, peer.id, identityId);
      const now = new Date();
      const busy = await tx.flowSession.findFirst({ where: { runtimeBindingId: peer.id, status: 'ACTIVE', identityId,
        conversationContext: 'PRIVATE', expiresAt: { gt: now } }, select: { id: true } });
      const hasPrompt = await tx.flowPrompt.findFirst({ where: { flowSessionId: previous.id, OR: [
        { deliveryKey: offer.deliveryKey }, { status: { in: ['OPEN', 'LOCKED', 'PENDING_DELIVERY'] } }
      ] }, select: { id: true } });
      if (busy || hasPrompt) return { handled: true };

      const closed = await tx.flowSession.updateMany({ where: { id: previous.id, runtimeBindingId: offer.sourceBindingId, status: 'ACTIVE',
        updatedAt: previous.updatedAt, expiresAt: { gt: now }, stateJson: { equals: previous.stateJson as Prisma.InputJsonValue } },
        data: { status: 'CANCELLED', continuationMinutes: null } });
      if (!closed.count) return { handled: true };

      const resumedSessionId = randomUUID();
      const saved = structuredClone(record(previous.stateJson)!);
      const data = record(saved.data);
      if (data) {
        delete data.__commandConversationId;
        delete data[FLOW_PRIVATE_DELIVERY_FALLBACK_KEY];
      }
      const prompt = record(saved.promptDelivery)!;
      prompt.deliveryKey = 'continued/' + resumedSessionId + '/' + prompt.stepId;
      prompt.updatedAt = now.toISOString();
      delete prompt.confirmationMode;
      const form = record(saved.formDraft);
      if (form && form.stepId === prompt.stepId) delete form.mode;
      const initial = record(saved.initialPromptDelivery);
      if (initial?.deliveryKey === offer.deliveryKey) initial.deliveryKey = prompt.deliveryKey;
      await tx.flowSession.create({ data: { id: resumedSessionId, ownerPluginId: previous.ownerPluginId, flowType: previous.flowType,
        runtimeBindingId: peer.id, chatId: peer.chatId, conversationChatId: peer.chatId, conversationContext: 'PRIVATE',
        originChatId: previous.originChatId, originContext: previous.originContext, identityId, unitId: previous.unitId,
        stateJson: saved as Prisma.InputJsonObject, expiresAt: previous.expiresAt } });
      await tx.flowContinuation.update({ where: { id: offer.id }, data: { resumedSessionId, status: 'ACCEPTED' } });
      return { handled: true, resumedSessionId, binding: peer.id };
    });
    if (result.binding === this.binding && result.resumedSessionId) await this.options.resume(result.resumedSessionId);
    return result.handled;
  }
}
