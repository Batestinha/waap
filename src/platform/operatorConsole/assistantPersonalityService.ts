import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { assistantMessages } from '../../plugins/official/nl-assistant/messages';
import { established, isMove, learningModes, localTerm } from '../nlAssistant/personality';
import { practiceSummary, setPersonalityMode } from '../nlAssistant/personalityStore';

import type { ConsolePersonalityGroup, ConsolePersonalityState } from './types';

interface ConsoleScope { runtimeBindingId: string; scopeId: string }
const target = z.object({
  linkId: z.string().min(1), botIdentityId: z.string().min(1),
  expected: z.object({ id: z.string().min(1), generation: z.number().int().positive() }).strict().nullable()
});
const changeSchema = z.union([
  target.extend({ mode: z.enum(learningModes) }).strict(),
  target.extend({ mode: z.literal('FORGET'), confirm: z.literal(true) }).strict()
]);

function unavailable() {
  return Object.assign(new Error('This group is no longer available for the selected bot and scope.'), { statusCode: 404 });
}
function conflict() {
  return Object.assign(new Error('The personality settings have changed. Refresh before trying again.'), { statusCode: 409 });
}

async function scopeBot(db: Prisma.TransactionClient, { runtimeBindingId, scopeId }: ConsoleScope) {
  const scope = await db.scope.findFirst({
    where: { id: scopeId, account: { runtimeBinding: { id: runtimeBindingId } } },
    select: { account: { select: { identityId: true, displayName: true, runtimeBinding: { select: { displayName: true } } } } }
  });
  if (!scope) throw unavailable();
  const { identityId, displayName, runtimeBinding } = scope.account;
  return { identityId, label: displayName || runtimeBinding?.displayName || runtimeBindingId };
}

async function groupStates(db: Prisma.TransactionClient, context: ConsoleScope, botIdentityId: string, linkId?: string): Promise<ConsolePersonalityGroup[]> {
  const links = await db.scopeGroup.findMany({
    where: { scopeId: context.scopeId, ...(linkId ? { id: linkId } : {}),
      scope: { account: { identityId: botIdentityId } },
      group: { runtimeBindingId: context.runtimeBindingId, enrollmentStatus: 'ENROLLED', chatId: { endsWith: '@g.us' } } },
    select: { id: true, group: { select: { id: true, chatId: true, displayName: true } },
      assistantPersonalityRooms: { where: { botIdentityId, scopeId: context.scopeId },
        select: { id: true, groupWid: true, generation: true, mode: true, summary: true } } },
    orderBy: [{ group: { displayName: 'asc' } }, { id: 'asc' }]
  });
  return links.map(({ id, group, assistantPersonalityRooms }) => {
    const room = assistantPersonalityRooms.find(row => row.groupWid === group.chatId);
    const practices = practiceSummary(room?.summary ?? []).flatMap(practice => {
      const term = localTerm(practice.practice);
      const label = isMove(practice.practice) ? assistantMessages['official.nl-assistant.personality.move.' + practice.practice]
        : term && `“${term.term}” for “${term.meaning}”`;
      return label ? [{ label, established: established(practice), people: practice.people, days: practice.days, score: practice.score }] : [];
    });
    return { linkId: id, groupId: group.id, chatId: group.chatId, label: group.displayName || group.chatId,
      mode: room?.mode ?? 'OFF', expected: room ? { id: room.id, generation: room.generation } : null, practices };
  });
}

export class AssistantPersonalityService {
  constructor(private readonly db: PrismaClient) {}

  async state(context: ConsoleScope): Promise<ConsolePersonalityState> {
    const bot = await scopeBot(this.db, context);
    return { bot, groups: bot.identityId ? await groupStates(this.db, context, bot.identityId) : [] };
  }

  async update(context: ConsoleScope, input: unknown, operatorPrincipalId: string) {
    const change = changeSchema.parse(input);
    try {
      return await this.db.$transaction(async tx => {
        const bot = await scopeBot(tx, context);
        if (bot.identityId !== change.botIdentityId) throw conflict();
        const [group] = await groupStates(tx, context, bot.identityId, change.linkId);
        if (!group) throw unavailable();
        if (group.expected?.id !== change.expected?.id || group.expected?.generation !== change.expected?.generation) throw conflict();
        if (change.mode === group.mode || (!group.expected && (change.mode === 'PAUSED' || change.mode === 'FORGET'))) return group;
        await setPersonalityMode(tx, { botIdentityId: bot.identityId, scopeId: context.scopeId, groupWid: group.chatId }, group.linkId, change.mode);
        const [updated] = await groupStates(tx, context, bot.identityId, group.linkId);
        if (!updated || updated.mode !== (change.mode === 'FORGET' ? 'OFF' : change.mode)) throw conflict();
        await tx.auditLog.create({ data: {
          action: 'operator_console.assistant.personality', scopeId: context.scopeId, groupId: group.groupId,
          targetJson: { runtimeBindingId: context.runtimeBindingId, botIdentityId: bot.identityId, scopeGroupId: group.linkId },
          metadataJson: { source: 'operator-console', topomareUserId: operatorPrincipalId, previousMode: group.mode, operation: change.mode }
        } });
        return updated;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') throw conflict();
      throw error;
    }
  }
}
