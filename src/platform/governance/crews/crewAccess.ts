import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { activeUnit, serving } from '../units/authority';
import { blockingRestriction } from '../../transport/accountRestrictions';
import { departureReason } from '../units/chatDepartures';
const id = z.string().min(1).max(256);
const base = { unitId: id, revision: z.number().int().positive() };

const liveDetail = z.object({
  observedAt: z.string(), capabilities: z.object({ canAddMembers: z.boolean(), canPromoteDemote: z.boolean() }),
  participants: z.array(z.object({ identityId: id, wid: id, isAdmin: z.boolean(), isSuperAdmin: z.boolean().optional() })),
  liveError: z.undefined().optional()
});
export async function repairCoverage(db: PrismaClient, raw: unknown, operations: {
  groupLiveDetail(input: unknown): Promise<unknown>;
  addWhatsappGroupParticipants(input: unknown): Promise<unknown>;
  setWhatsappGroupParticipantAdmin(input: unknown): Promise<unknown>;
}, beforeMutation?: () => Promise<void>) {
  const request = z.object({ ...base, chatId: id, botId: id, via: id, confirm: z.literal(true),
    action: z.literal('repair'), operation: z.enum(['add','promote','refresh']) }).strict().parse(raw);
  const check = async () => {
    const pool = await serving(db, request.unitId);
    const via = pool?.members.find(m => m.botId === request.via);
    const target = pool?.members.find(m => m.botId === request.botId);
    if (!pool || !activeUnit(pool.owner) || via?.botId === target?.botId || pool.owner.revision !== request.revision || !via?.bindingId || !target?.bindingId ||
        !await db.unitChat.count({ where: { unitId: request.unitId, chatId: request.chatId } }) ||
        await db.dismantledChat.count({ where: { chatId: request.chatId } })) throw new Error('Review current responsibility and coverage.');
    const row = await db.groupRegistry.findUnique({ where: { runtimeBindingId_chatId: {
      runtimeBindingId: target.bindingId, chatId: request.chatId } } });
    const departure = departureReason(row ?? undefined);
    if (row?.standsAside || row?.enrollmentStatus === 'IGNORED' || departure === 'unknown' || departure === 'removed')
      throw new Error('Review exclusions and departures before restoring this bot.');
    const account = await db.whatsAppAccount.findFirstOrThrow({ where: { bot: { id: target.botId }, retiredAt: null } });
    if (!account.wid || !account.identityId) throw new Error('Verify the linked account first.');
    const sender = await db.groupRegistry.findFirstOrThrow({ where: { runtimeBindingId: via.bindingId, chatId: request.chatId,
      enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null, binding: { desiredRunning: true, whatsAppSession: { state: 'READY' } } },
      select: { binding: { select: { account: { select: { restrictions: true } } } } } });
    if (blockingRestriction(sender.binding.account.restrictions)) throw new Error('The selected sender is restricted.');
    return { runtimeBindingId: via.bindingId, chatId: request.chatId, identityId: account.identityId, wid: account.wid };
  };
  const { identityId, wid, ...route } = await check();
  const inspect = async () => {
    const live = liveDetail.parse(await operations.groupLiveDetail(route));
    const member = live.participants.find(p => p.identityId === identityId);
    return { member, admin: !!(member?.isAdmin || member?.isSuperAdmin), capabilities: live.capabilities };
  };
  const before = await inspect();
  if (request.operation !== 'refresh') {
    const current = await check();
    if (current.identityId !== identityId || current.runtimeBindingId !== route.runtimeBindingId || current.wid !== wid)
      throw new Error('Linked accounts changed. Review the repair.');
    if (request.operation === 'add' && !before.member && before.capabilities.canAddMembers) {
      await beforeMutation?.();
      await operations.addWhatsappGroupParticipants({ ...route, participantWids: [wid] });
    } else if (request.operation === 'promote' && before.member && !before.admin && before.capabilities.canPromoteDemote) {
      await beforeMutation?.();
      await operations.setWhatsappGroupParticipantAdmin({ ...route, participantWid: before.member.wid, admin: true });
    } else if (!before.member || (request.operation === 'promote' && !before.admin))
      throw new Error('Membership or privileges changed. Review in WhatsApp.');
  }
  const after = request.operation === 'refresh' ? before : await inspect();
  if ((request.operation === 'add' && !after.member) || (request.operation === 'promote' && !after.admin))
    throw new Error('WhatsApp has not confirmed the change. Check pending invitations before retrying.');
  return { member: !!after.member, admin: after.admin };
}
