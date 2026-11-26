import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { established, learningModes } from '../nlAssistant/personality';
import { personalityEvidenceKeys, practiceSummary, refreshPersonalitySummary, setPersonalityMode } from '../nlAssistant/personalityStore';
import { exampleIds, historyFilter, historyGroupIds, historyGroupsFor, historyPreview, practiceLabel } from './assistantPersonalityHistory';
import { PERSONALITY_HISTORY_GROUP_LIMIT, type ConsolePersonalityState } from './types';

interface ConsoleScope { runtimeBindingId: string; scopeId: string }
const target = z.object({
  scopeId: z.string().min(1), botIdentityId: z.string().min(1),
  expected: z.object({ id: z.string().min(1), generation: z.number().int().positive() }).strict().nullable()
});
const previewRequest = target.extend({ filter: historyFilter }).strict();
const changeSchema = z.discriminatedUnion('mode', [
  target.extend({ mode: z.enum(learningModes) }).strict(),
  target.extend({ mode: z.literal('FORGET'), confirm: z.literal(true) }).strict(),
  target.extend({ mode: z.literal('START_FRESH'), confirm: z.literal(true) }).strict(),
  target.extend({ mode: z.literal('SAVE_HISTORY_GROUPS'), groupIds: historyGroupIds }).strict(),
  previewRequest.extend({ mode: z.literal('IMPORT'), selected: exampleIds, confirm: z.literal(true) }).strict(),
  target.extend({ mode: z.literal('UNDO_IMPORT'), batchId: z.string().uuid(), confirm: z.literal(true) }).strict()
]);

function conflict() {
  return Object.assign(new Error('The personality or historical evidence has changed. Refresh and preview again.'), { statusCode: 409 });
}
function checkTarget(state: ConsolePersonalityState, change: z.infer<typeof target>) {
  if (state.bot.identityId !== change.botIdentityId || state.scope.id !== change.scopeId ||
    state.expected?.id !== change.expected?.id || state.expected?.generation !== change.expected?.generation) throw conflict();
}

function historySetting(scopeId: string, identityId: string, accountId: string) {
  return { whatsAppAccountId: accountId, key: `assistant.personality.historyGroups.${scopeId}.${identityId}` };
}

async function readState(db: Prisma.TransactionClient, { runtimeBindingId, scopeId }: ConsoleScope): Promise<ConsolePersonalityState> {
  const scope = await db.scope.findFirst({
    where: { id: scopeId, account: { runtimeBinding: { id: runtimeBindingId } } },
    select: { id: true, name: true, whatsAppAccountId: true, account: { select: { identityId: true, displayName: true,
      runtimeBinding: { select: { displayName: true } } } }, groups: {
      where: { group: { runtimeBindingId, enrollmentStatus: { in: ['ENROLLED', 'LEFT'] } } },
      select: { group: { select: { chatId: true, displayName: true, enrollmentStatus: true,
        communityMetadata: { select: { isCommunity: true } } } } }
    } }
  });
  if (!scope) throw Object.assign(new Error('This scope is unavailable for the selected bot.'), { statusCode: 404 });
  const { identityId, displayName, runtimeBinding } = scope.account;
  const profile = identityId && await db.assistantScopePersonality.findUnique({
    where: { botIdentityId_scopeId: { botIdentityId: identityId, scopeId } },
    select: { id: true, generation: true, mode: true, summary: true }
  });
  const practices = practiceSummary(profile ? profile.summary : []).flatMap(practice => {
    const label = practiceLabel(practice.practice);
    return label ? [{ label, established: established(practice), people: practice.people, days: practice.days, score: practice.score }] : [];
  });
  const parents = await db.groupCommunityMetadata.findMany({ where: {
    linkedParentChatId: { in: scope.groups.map(({ group }) => group.chatId) }, group: { runtimeBindingId }
  }, select: { linkedParentChatId: true } });
  const roots = new Set(parents.map(parent => parent.linkedParentChatId));
  const groups = scope.groups.map(({ group }) => group).filter(group => group.chatId.endsWith('@g.us') &&
    !group.communityMetadata?.isCommunity && !roots.has(group.chatId))
    .map(group => ({ id: group.chatId, label: group.displayName || group.chatId, retired: group.enrollmentStatus === 'LEFT' }))
    .sort((a, b) => Number(a.retired) - Number(b.retired) || a.label.localeCompare(b.label));
  const saved = identityId && await db.runtimeSetting.findUnique({
    where: { whatsAppAccountId_key: historySetting(scopeId, identityId, scope.whatsAppAccountId) },
    select: { valueJson: true }
  });
  const selection = historyGroupIds.safeParse(saved ? saved.valueJson : undefined);
  const historyGroupIdsForScope = selection.success
    ? selection.data.filter(id => groups.some(group => group.id === id))
    : groups.filter(group => !group.retired).slice(0, PERSONALITY_HISTORY_GROUP_LIMIT).map(group => group.id);
  const batches = profile ? await db.assistantScopeEvidence.groupBy({
    by: ['seedBatchId', 'seededAt'], where: { profileId: profile.id, seedBatchId: { not: null } },
    _count: { _all: true }, orderBy: { seededAt: 'desc' }
  }) : [];
  return { bot: { identityId, label: displayName || runtimeBinding?.displayName || runtimeBindingId },
    scope: { id: scope.id, name: scope.name }, mode: profile ? profile.mode : 'OFF',
    expected: profile ? { id: profile.id, generation: profile.generation } : null, practices, groups, historyGroupIds: historyGroupIdsForScope,
    imports: batches.flatMap(batch => batch.seedBatchId && batch.seededAt
      ? [{ id: batch.seedBatchId, date: batch.seededAt.toISOString(), count: batch._count._all }] : []) };
}

type ImportChange = Extract<z.infer<typeof changeSchema>, { mode: 'IMPORT' | 'UNDO_IMPORT' }>;
async function changeImport(tx: Prisma.TransactionClient, context: ConsoleScope, state: ConsolePersonalityState, change: ImportChange) {
  const key = { botIdentityId: change.botIdentityId, scopeId: context.scopeId };
  const profile = () => tx.assistantScopePersonality.findUniqueOrThrow({ where: { botIdentityId_scopeId: key },
    select: { id: true, summary: true } });
  let affected: string[], count: number, batchId: string;
  if (change.mode === 'IMPORT') {
    const { votes } = await historyPreview(tx, context.runtimeBindingId, state, change.filter);
    const selected = new Set(change.selected);
    const reviewed = votes.filter(vote => selected.has(vote.example.id));
    if (reviewed.length !== selected.size) throw conflict();
    const fresh = reviewed.filter(vote => !vote.example.alreadyCounted);
    if (!fresh.length) return;
    // An operator can seed an unused scope in review mode before enabling it for replies.
    if (!state.expected) await setPersonalityMode(tx, key, 'REVIEW');
    const row = await profile();
    batchId = randomUUID();
    const seededAt = new Date();
    const data = fresh.map(vote => ({ profileId: row.id, ...personalityEvidenceKeys(row.id, vote.groupWid, vote.actor, vote.reaction, vote.stanza),
      practice: vote.practice.toLowerCase(), weight: vote.weight, occurredAt: vote.occurredAt, seedBatchId: batchId, seededAt }));
    count = (await tx.assistantScopeEvidence.createMany({ data, skipDuplicates: true })).count;
    if (!count) return;
    affected = fresh.map(vote => vote.practice);
  } else {
    if (!state.expected) return;
    batchId = change.batchId;
    const where = { profileId: state.expected.id, seedBatchId: batchId };
    const rows = await tx.assistantScopeEvidence.findMany({ where, select: { practice: true }, distinct: ['practice'] });
    if (!rows.length) return;
    count = (await tx.assistantScopeEvidence.deleteMany({ where })).count;
    affected = rows.map(row => row.practice);
  }
  const row = await profile();
  await refreshPersonalitySummary(tx, row.id, practiceSummary(row.summary), undefined, affected);
  return { count, batchId };
}

export class AssistantPersonalityService {
  constructor(private readonly db: PrismaClient) {}

  async state(context: ConsoleScope): Promise<ConsolePersonalityState> {
    return readState(this.db, context);
  }
  async preview(context: ConsoleScope, input: unknown) {
    const change = previewRequest.parse(input);
    return this.db.$transaction(async tx => {
      const state = await readState(tx, context);
      checkTarget(state, change);
      return (await historyPreview(tx, context.runtimeBindingId, state, change.filter)).preview;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15000 });
  }
  async update(context: ConsoleScope, input: unknown, operatorPrincipalId: string) {
    const change = changeSchema.parse(input);
    try {
      return await this.db.$transaction(async tx => {
        const state = await readState(tx, context);
        checkTarget(state, change);
        let batch;
        if (change.mode === 'SAVE_HISTORY_GROUPS') {
          historyGroupsFor(state, change.groupIds);
          const scope = await tx.scope.findUniqueOrThrow({ where: { id: context.scopeId }, select: { whatsAppAccountId: true } });
          const setting = historySetting(context.scopeId, change.botIdentityId, scope.whatsAppAccountId);
          const where = { whatsAppAccountId_key: setting };
          const current = await tx.runtimeSetting.findUnique({ where, select: { valueJson: true } });
          if (JSON.stringify(current?.valueJson) === JSON.stringify(change.groupIds)) return state;
          await tx.runtimeSetting.upsert({ where, create: { ...setting, valueJson: change.groupIds },
            update: { valueJson: change.groupIds } });
        } else if (change.mode === 'IMPORT' || change.mode === 'UNDO_IMPORT') {
          batch = await changeImport(tx, context, state, change);
          if (!batch) return state;
        } else {
          if (change.mode === state.mode || (!state.expected && (change.mode === 'PAUSED' || change.mode === 'FORGET'))) return state;
          const key = { botIdentityId: change.botIdentityId, scopeId: context.scopeId };
          if (change.mode === 'START_FRESH') await setPersonalityMode(tx, key, 'FORGET');
          await setPersonalityMode(tx, key, change.mode === 'START_FRESH' ? 'ACTIVE' : change.mode);
        }
        await tx.auditLog.create({ data: {
          action: 'operator_console.assistant.personality', scopeId: context.scopeId,
          targetJson: { runtimeBindingId: context.runtimeBindingId, botIdentityId: change.botIdentityId, scopeId: context.scopeId },
          metadataJson: { source: 'operator-console', topomareUserId: operatorPrincipalId, previousMode: state.mode, operation: change.mode, ...batch }
        } });
        return readState(tx, context);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') throw conflict();
      throw error;
    }
  }
}
