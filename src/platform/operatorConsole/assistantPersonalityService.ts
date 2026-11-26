import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { assistantMessages } from '../../plugins/official/nl-assistant/messages';
import { established, isMove, learningModes, localTerm } from '../nlAssistant/personality';
import { practiceSummary, setPersonalityMode } from '../nlAssistant/personalityStore';

import type { ConsolePersonalityState } from './types';

interface ConsoleScope { runtimeBindingId: string; scopeId: string }
const target = z.object({
  scopeId: z.string().min(1), botIdentityId: z.string().min(1),
  expected: z.object({ id: z.string().min(1), generation: z.number().int().positive() }).strict().nullable()
});
const changeSchema = z.union([
  target.extend({ mode: z.enum(learningModes) }).strict(),
  target.extend({ mode: z.literal('FORGET'), confirm: z.literal(true) }).strict()
]);

function unavailable() {
  return Object.assign(new Error('This scope is unavailable for the selected bot.'), { statusCode: 404 });
}
function conflict() {
  return Object.assign(new Error('The personality settings have changed. Refresh before trying again.'), { statusCode: 409 });
}

async function readState(db: Prisma.TransactionClient, { runtimeBindingId, scopeId }: ConsoleScope): Promise<ConsolePersonalityState> {
  const scope = await db.scope.findFirst({
    where: { id: scopeId, account: { runtimeBinding: { id: runtimeBindingId } } },
    select: { id: true, name: true, account: { select: { identityId: true, displayName: true,
      runtimeBinding: { select: { displayName: true } } } } }
  });
  if (!scope) throw unavailable();
  const { identityId, displayName, runtimeBinding } = scope.account;
  const profile = identityId && await db.assistantScopePersonality.findUnique({
    where: { botIdentityId_scopeId: { botIdentityId: identityId, scopeId } },
    select: { id: true, generation: true, mode: true, summary: true }
  });
  const practices = practiceSummary(profile ? profile.summary : []).flatMap(practice => {
    const term = localTerm(practice.practice);
    const label = isMove(practice.practice) ? assistantMessages['official.nl-assistant.personality.move.' + practice.practice]
      : term && `“${term.term}” for “${term.meaning}”`;
    return label ? [{ label, established: established(practice), people: practice.people, days: practice.days, score: practice.score }] : [];
  });
  return { bot: { identityId, label: displayName || runtimeBinding?.displayName || runtimeBindingId },
    scope: { id: scope.id, name: scope.name }, mode: profile ? profile.mode : 'OFF',
    expected: profile ? { id: profile.id, generation: profile.generation } : null, practices };
}

export class AssistantPersonalityService {
  constructor(private readonly db: PrismaClient) {}

  async state(context: ConsoleScope): Promise<ConsolePersonalityState> {
    return readState(this.db, context);
  }

  async update(context: ConsoleScope, input: unknown, operatorPrincipalId: string) {
    const change = changeSchema.parse(input);
    try {
      return await this.db.$transaction(async tx => {
        const state = await readState(tx, context);
        const { bot, expected, mode } = state;
        if (bot.identityId !== change.botIdentityId || context.scopeId !== change.scopeId ||
          expected?.id !== change.expected?.id || expected?.generation !== change.expected?.generation) throw conflict();
        if (change.mode === mode || (!expected && (change.mode === 'PAUSED' || change.mode === 'FORGET'))) return state;
        await setPersonalityMode(tx, { botIdentityId: bot.identityId, scopeId: context.scopeId }, change.mode);
        const updated = await readState(tx, context);
        if (updated.mode !== (change.mode === 'FORGET' ? 'OFF' : change.mode)) throw conflict();
        await tx.auditLog.create({ data: {
          action: 'operator_console.assistant.personality', scopeId: context.scopeId,
          targetJson: { runtimeBindingId: context.runtimeBindingId, botIdentityId: bot.identityId, scopeId: context.scopeId },
          metadataJson: { source: 'operator-console', topomareUserId: operatorPrincipalId, previousMode: mode, operation: change.mode }
        } });
        return updated;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') throw conflict();
      throw error;
    }
  }
}
