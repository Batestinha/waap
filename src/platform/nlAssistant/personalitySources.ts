import { activeUnit, serving } from '../governance/units/authority';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { IdentityAddressService } from '../identity/identityAddressService';
import type { PersonalityKey } from './personality';
import { personalityHistoryGroupLimit } from './personalityConversation';

export const historyGroupIds = z.array(z.string().min(1).max(200)).max(personalityHistoryGroupLimit)
  .refine(ids => new Set(ids).size === ids.length, 'Choose each group once.');
export const personalityArchiveTextTypes = ['chat', 'text', 'conversation', 'extended_text', 'extended_text_message', 'extendedtextmessage'];

export async function personalityHumanAuthors(tx: Prisma.TransactionClient, wids: string[]) {
  const matches = await new IdentityAddressService().resolvePersistedStableIdentities(wids, 'whatsmeow', { db: tx, skipConflicts: true });
  const accounts = await tx.whatsAppAccount.findMany({ where: { identityId: { in: matches.map(match => match.resolution.identityId) } },
    select: { identityId: true } });
  const bots = new Set(accounts.map(account => account.identityId));
  return new Map(matches.filter(match => !bots.has(match.resolution.identityId)).map(match => [match.wid, match.resolution.identityId]));
}

export function historySetting({ unitId, botIdentityId }: PersonalityKey, accountId: string) {
  return { whatsAppAccountId: accountId, key: `assistant.personality.historyGroups.${unitId}.${botIdentityId}` };
}

export async function personalitySources(db: Prisma.TransactionClient, unitId: string, binding: string) {
  const pool = await serving(db, unitId);
  if (!pool || !activeUnit(pool.owner) || !pool.members.some(m => m.bindingId === binding)) return [];
  const chats = await db.unitChat.findMany({ where: { unitId }, select: { chatId: true } });
  // A retired group can supply history but cannot dispatch new work.
  const groups = await db.groupRegistry.findMany({
    where: { chatId: { in: chats.map(c => c.chatId) }, runtimeBindingId: binding, standsAside: false,
      OR: [{ enrollmentStatus: 'LEFT' }, { coverage: { some: { unitId } } }] },
    select: { chatId: true, displayName: true, enrollmentStatus: true, communityMetadata: { select: { isCommunity: true } } }
  });
  const parents = await db.groupCommunityMetadata.findMany({ where: {
    linkedParentChatId: { in: groups.map(group => group.chatId) }, group: { runtimeBindingId: binding }
  }, select: { linkedParentChatId: true } });
  const roots = new Set(parents.map(parent => parent.linkedParentChatId));
  return groups.filter(group => group.chatId.endsWith('@g.us') &&
    !group.communityMetadata?.isCommunity && !roots.has(group.chatId))
    .map(group => ({ id: group.chatId, label: group.displayName || group.chatId, retired: group.enrollmentStatus === 'LEFT' }))
    .sort((a, b) => Number(a.retired) - Number(b.retired) || a.label.localeCompare(b.label));
}

export async function selectedPersonalitySources(db: Prisma.TransactionClient, key: PersonalityKey | undefined,
  accountId: string, groups: Awaited<ReturnType<typeof personalitySources>>) {
  const saved = key && await db.runtimeSetting.findUnique({
    where: { whatsAppAccountId_key: historySetting(key, accountId) }, select: { valueJson: true }
  });
  const selection = historyGroupIds.safeParse(saved?.valueJson);
  const eligible = new Set(groups.map(group => group.id));
  return selection.success ? selection.data.filter(id => eligible.has(id))
    : groups.filter(group => !group.retired).slice(0, personalityHistoryGroupLimit).map(group => group.id);
}
