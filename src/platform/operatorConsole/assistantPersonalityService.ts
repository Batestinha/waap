import { selectedVoice, voiceAssignment, voiceLibrary, voiceSource } from '../nlAssistant/namedVoices';
import { assistantReplyStyleFields, assistantReplyStyleSchema } from '../nlAssistant/replyStyle';
import { operatorAuditSubject } from './authProvider';
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { established, isMove, learningModes } from '../nlAssistant/personality';
import { personalityEvidenceKeys, practiceSummary, refreshPersonalitySummary, setPersonalityMode } from '../nlAssistant/personalityStore';
import { humourCard, humourEstablished } from '../nlAssistant/palhacoteCore';
import { conversationPracticeEstablished, conversationPracticeLabel, conversationStickerPractice } from '../nlAssistant/personalityConversation';
import { conversationSetting, newConversationLearning, readConversationSetting } from '../nlAssistant/personalityArchiveLearning';
import { historyGroupIds, historySetting, personalitySources, selectedPersonalitySources } from '../nlAssistant/personalitySources';
import { exampleIds, historyFilter, historyGroupsFor, historyPreview, practiceLabel } from './assistantPersonalityHistory';
import { defaultSemanticHumour, readSemanticHumourPolicy, semanticHumourConfig, semanticHumourPatch, semanticHumourSetting } from '../nlAssistant/palhacoteCoreSemanticConfig';
import { humourAccountOptions } from '../nlAssistant/palhacoteCoreSemanticProvider';
import { purgeSemanticHumour } from '../nlAssistant/palhacoteCoreSemanticStore';
import { semanticHumourState } from './assistantSemanticHumourState';
import { evidenceQuery, humourLabels, personalityEvidencePage } from './assistantPersonalityEvidence';
import { readProfilesMode } from '../governance/units/unitResolver';
import { usableProfileWhere } from '../governance/units/sharedProfiles';
import type { ConsolePersonalityPractice, ConsolePersonalityState } from './types';

interface ConsoleScope { runtimeBindingId: string; scopeId: string }
const target = z.object({
  scopeId: z.string().min(1), botIdentityId: z.string().min(1),
  expected: z.object({ id: z.string().min(1), generation: z.number().int().positive() }).strict().nullable()
});
const previewRequest = target.extend({ filter: historyFilter }).strict();
const voiceName = z.string().trim().min(1).max(100);
const changeSchema = z.discriminatedUnion('mode', [
  target.extend({ mode: z.literal('CREATE_VOICE'), name: voiceName }).strict(),
  target.extend({ mode: z.literal('ASSIGN_VOICE'), voiceId: z.string().min(1).nullable() }).strict(),
  target.extend({ mode: z.literal('RENAME_VOICE'), name: voiceName }).strict(),
  target.extend({ mode: z.literal('VOICE_STYLE'), style: assistantReplyStyleSchema }).strict(),
  target.extend({ mode: z.enum(learningModes) }).strict(),
  target.extend({ mode: z.literal('FORGET'), confirm: z.literal(true) }).strict(),
  target.extend({ mode: z.literal('START_FRESH'), confirm: z.literal(true) }).strict(),
  target.extend({ mode: z.literal('SAVE_HISTORY_GROUPS'), groupIds: historyGroupIds }).strict(),
  target.extend({ mode: z.literal('LEARN_FROM_CONVERSATIONS'), enabled: z.boolean() }).strict(),
  target.extend({ mode: z.literal('SEMANTIC_HUMOUR'), config: semanticHumourPatch, confirmCloud: z.literal(true).optional() }).strict(),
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

/**
 * The Bot Profile and the selected bot. Until Bot Profiles v2 the profile is the bot's own, so its account is the bot;
 * with v2 any bot may use a profile of the shared library, and the bot is the selected one.
 */
async function consoleProfile(db: Prisma.TransactionClient, runtimeBindingId: string, scopeId: string) {
  if (!(await readProfilesMode(db)).v2) {
    return db.botProfile.findFirst({
      where: { id: scopeId, account: { runtimeBinding: { id: runtimeBindingId } } },
      select: { id: true, name: true, whatsAppAccountId: true, account: { select: { identityId: true, displayName: true,
        runtimeBinding: { select: { displayName: true } } } } }
    });
  }
  const bot = await db.runtimeBinding.findUnique({ where: { id: runtimeBindingId },
    select: { whatsAppAccountId: true, displayName: true, account: { select: { identityId: true, displayName: true } } } });
  const profile = bot && await db.botProfile.findFirst({
    where: { id: scopeId, ...usableProfileWhere(bot.whatsAppAccountId, true) }, select: { id: true, name: true } });
  return bot && profile ? { ...profile, whatsAppAccountId: bot.whatsAppAccountId,
    account: { ...bot.account, runtimeBinding: { displayName: bot.displayName } } } : null;
}

async function readState(db: Prisma.TransactionClient, { runtimeBindingId, scopeId }: ConsoleScope, includeLabels = true): Promise<ConsolePersonalityState> {
  const scope = await consoleProfile(db, runtimeBindingId, scopeId);
  if (!scope) throw Object.assign(new Error('This Bot Profile is unavailable for the selected bot.'), { statusCode: 404 });
  const { identityId, displayName, runtimeBinding } = scope.account;
  const key = identityId ? { botIdentityId: identityId, scopeId } : undefined;
  const profile = key ? await selectedVoice(db, key) : null;
  const practices = practiceSummary(profile ? profile.summary : []).flatMap<ConsolePersonalityPractice>(practice => {
    const key = practice.practice;
    const humour = humourCard(key);
    if (humour) return [{ key, kind: 'humour', ...humour, established: humourEstablished(practice),
      people: practice.people, days: practice.days, score: practice.score }];
    const conversation = conversationPracticeLabel(key);
    const label = conversation ?? practiceLabel(key);
    if (!label) return [];
    const sticker = key === conversationStickerPractice(true) || key === conversationStickerPractice(false);
    const kind = conversation ? (sticker ? 'sticker' : 'style') : (isMove(key) ? 'reply' : 'term');
    return [{ key, kind, label, established: conversation ? conversationPracticeEstablished(practice) : established(practice),
      people: practice.people, days: practice.days, score: practice.score }];
  });
  const groups = await personalitySources(db, scopeId, runtimeBindingId);
  const historyGroupIdsForScope = await selectedPersonalitySources(db, identityId ? { botIdentityId: identityId, scopeId } : undefined,
    scope.whatsAppAccountId, groups);
  const setting = profile && identityId && await db.runtimeSetting.findUnique({
    where: { whatsAppAccountId_key: conversationSetting(scope.whatsAppAccountId, scopeId, identityId) }, select: { valueJson: true }
  });
  const learning = readConversationSetting(setting ? setting.valueJson : undefined);
  const conversationLearning = learning?.profileId === (profile || undefined)?.id ? learning : undefined;
  if (includeLabels && profile && key) {
    const keys = practices.filter(p => p.key.startsWith('humour|reference|') || p.key.startsWith('humour|subject|')).map(p => p.key);
    const labels = await humourLabels(db, runtimeBindingId, key, profile.id, keys, historyGroupIdsForScope, new Date(conversationLearning?.since ?? 0));
    for (const practice of practices) {
      const phrase = labels.get(practice.key);
      if (phrase) practice.label = humourCard(practice.key, phrase)!.label;
    }
  }
  const batches = profile && key ? await db.assistantScopeEvidence.groupBy({
    by: ['seedBatchId', 'seededAt'], where: { profileId: profile.id, ...voiceSource(key), seedBatchId: { not: null } },
    _count: { _all: true }, orderBy: { seededAt: 'desc' }
  }) : [];
  const library = includeLabels && db.assistantVoiceAssignment ? await voiceLibrary(db, key) : null;
  return { ...(library ? { library: { ...library, fields: Object.entries(assistantReplyStyleFields).map(([key, field]) => ({
    key, label: field.label, options: field.options.map(([value, label]) => ({ value, label })) })) } } : {}),
    bot: { identityId, label: displayName || runtimeBinding?.displayName || runtimeBindingId },
    scope: { id: scope.id, name: scope.name }, mode: profile ? profile.mode : 'OFF',
    expected: profile ? { id: profile.id, generation: profile.generation } : null, practices, groups, historyGroupIds: historyGroupIdsForScope,
    ...(includeLabels && identityId && { semanticHumour: await semanticHumourState(db, runtimeBindingId, scope.whatsAppAccountId, scopeId,
      identityId, profile ? profile.id : undefined, Boolean(conversationLearning && profile && profile.mode !== 'PAUSED')) }),
    conversationLearning: conversationLearning ? { scanned: conversationLearning.scanned, since: conversationLearning.since } : null,
    imports: batches.flatMap(batch => batch.seedBatchId && batch.seededAt
      ? [{ id: batch.seedBatchId, date: batch.seededAt.toISOString(), count: batch._count._all }] : []) };
}

type ImportChange = Extract<z.infer<typeof changeSchema>, { mode: 'IMPORT' | 'UNDO_IMPORT' }>;
async function changeImport(tx: Prisma.TransactionClient, context: ConsoleScope, state: ConsolePersonalityState, change: ImportChange) {
  const key = { botIdentityId: change.botIdentityId, scopeId: context.scopeId };
  const profile = async () => { const voice = await selectedVoice(tx, key); if (!voice) throw conflict(); return voice; };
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
      practice: vote.practice.toLowerCase(), weight: vote.weight, occurredAt: vote.occurredAt, seedBatchId: batchId, seededAt,
      ...voiceSource(key), sourceChatId: vote.groupWid, sourceMessageId: vote.sourceMessageId }));
    count = (await tx.assistantScopeEvidence.createMany({ data, skipDuplicates: true })).count;
    if (!count) return;
    affected = fresh.map(vote => vote.practice);
  } else {
    if (!state.expected) return;
    batchId = change.batchId;
    const where = { profileId: state.expected.id, ...voiceSource(key), seedBatchId: batchId };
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
  async evidence(context: ConsoleScope, input: unknown) {
    const query = evidenceQuery.parse(input);
    return this.db.$transaction(async tx => personalityEvidencePage(tx, context.runtimeBindingId, await readState(tx, context, false), query),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10000 });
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
        const key = { botIdentityId: change.botIdentityId, scopeId: context.scopeId };
        // Bot Profiles v2: the bot's settings belong to the selected bot, whoever owns the shared profile.
        const scope = (await readProfilesMode(tx)).v2
          ? { whatsAppAccountId: (await consoleProfile(tx, context.runtimeBindingId, context.scopeId))!.whatsAppAccountId }
          : await tx.botProfile.findUniqueOrThrow({ where: { id: context.scopeId }, select: { whatsAppAccountId: true } });
        const conversation = conversationSetting(scope.whatsAppAccountId, key.scopeId, key.botIdentityId);
        const conversationWhere = { whatsAppAccountId_key: conversation };
        const setConversation = async (profileId: string, fromHistory: boolean) => {
          const valueJson = newConversationLearning(key.scopeId, profileId, new Date(), fromHistory);
          await tx.runtimeSetting.upsert({ where: conversationWhere, create: { ...conversation, valueJson }, update: { valueJson } });
        };
        const semanticSetting = semanticHumourSetting(scope.whatsAppAccountId, key.scopeId, key.botIdentityId);
        let batch;
        let semanticMode;
        if (change.mode === 'CREATE_VOICE' || change.mode === 'ASSIGN_VOICE') {
          const current = await voiceAssignment(tx, key);
          if (current && change.mode === 'ASSIGN_VOICE' && current.voiceId === change.voiceId) return state;
          const selected = change.mode === 'CREATE_VOICE'
            ? await tx.assistantScopePersonality.create({ data: { name: change.name, mode: 'REVIEW', replyStyle: {} }, select: { id: true } })
            : change.voiceId ? await tx.assistantScopePersonality.findUnique({ where: { id: change.voiceId }, select: { id: true } }) : null;
          if (change.mode === 'ASSIGN_VOICE' && change.voiceId && !selected) throw conflict();
          if (state.expected && state.expected.id !== selected?.id) {
            // Work that started under the previous assignment must not survive a switch away and back.
            await tx.assistantScopePersonality.update({ where: { id: state.expected.id }, data: { generation: { increment: 1 } } });
            await tx.runtimeSetting.deleteMany({ where: conversation });
          }
          await tx.assistantVoiceAssignment.upsert({ where: { botIdentityId_scopeId: key },
            create: { ...key, voiceId: selected?.id ?? null }, update: { voiceId: selected?.id ?? null, assignedAt: new Date() } });
        } else if (change.mode === 'RENAME_VOICE' || change.mode === 'VOICE_STYLE') {
          if (!state.expected || !await tx.assistantScopePersonality.updateMany({ where: { id: state.expected.id, generation: state.expected.generation },
            data: { generation: { increment: 1 }, ...(change.mode === 'RENAME_VOICE' ? { name: change.name } : { replyStyle: change.style }) } }).then(row => row.count)) throw conflict();
        } else if (change.mode === 'SEMANTIC_HUMOUR') {
          const current = await readSemanticHumourPolicy(tx, scope.whatsAppAccountId, key.scopeId, key.botIdentityId);
          const config = semanticHumourConfig.parse({ ...(current?.config ?? defaultSemanticHumour), ...change.config });
          const routeChanged = config.mode !== current?.config.mode || config.localAccountId !== current?.config.localAccountId ||
            config.cloudAccountId !== current?.config.cloudAccountId;
          if (config.mode === 'hybrid' && routeChanged && !change.confirmCloud) {
            throw Object.assign(new Error('Confirm external processing for this Bot Profile.'), { statusCode: 400 });
          }
          if (config.mode !== 'deterministic' && routeChanged) {
            const accounts = await humourAccountOptions(tx);
            const requiresLocal = config.mode === 'local' || Boolean(change.config.localAccountId);
            if ((requiresLocal && !accounts.some(account => account.id === config.localAccountId && account.provider === 'ollama')) ||
                (config.mode === 'hybrid' && !accounts.some(account => account.id === config.cloudAccountId && account.provider === 'openai'))) {
              throw Object.assign(new Error('Choose an available classification account for each enabled provider.'), { statusCode: 400 });
            }
          }
          if (JSON.stringify(current?.config) === JSON.stringify(config)) return state;
          const enabledAt = routeChanged ? new Date().toISOString() : current?.enabledAt ?? new Date().toISOString();
          const valueJson = { enabledAt, config };
          await tx.runtimeSetting.upsert({ where: { whatsAppAccountId_key: semanticSetting },
            create: { ...semanticSetting, valueJson }, update: { valueJson } });
          if (routeChanged && state.expected) await purgeSemanticHumour(tx, state.expected.id, voiceSource(key));
          semanticMode = config.mode;
        } else if (change.mode === 'SAVE_HISTORY_GROUPS') {
          historyGroupsFor(state, change.groupIds);
          const setting = historySetting(key, scope.whatsAppAccountId);
          const where = { whatsAppAccountId_key: setting };
          const current = await tx.runtimeSetting.findUnique({ where, select: { valueJson: true } });
          if (JSON.stringify(current?.valueJson) === JSON.stringify(change.groupIds)) return state;
          await tx.runtimeSetting.upsert({ where, create: { ...setting, valueJson: change.groupIds },
            update: { valueJson: change.groupIds } });
          if (state.expected) await purgeSemanticHumour(tx, state.expected.id, { ...voiceSource(key), chatId: { notIn: change.groupIds } });
        } else if (change.mode === 'LEARN_FROM_CONVERSATIONS') {
          if (change.enabled === Boolean(state.conversationLearning)) return state;
          if (change.enabled) {
            if (!state.expected) await setPersonalityMode(tx, key, 'ACTIVE');
            const profile = await selectedVoice(tx, key);
            if (!profile) throw conflict();
            await setConversation(profile.id, true);
          } else {
            await tx.runtimeSetting.deleteMany({ where: conversation });
            if (state.expected) await purgeSemanticHumour(tx, state.expected.id, voiceSource(key));
          }
        } else if (change.mode === 'IMPORT' || change.mode === 'UNDO_IMPORT') {
          batch = await changeImport(tx, context, state, change);
          if (!batch) return state;
        } else {
          if (change.mode === state.mode || (!state.expected && (change.mode === 'PAUSED' || change.mode === 'FORGET'))) return state;
          const previousVoice = change.mode === 'START_FRESH' ? await selectedVoice(tx, key) : null;
          if (change.mode === 'START_FRESH') await setPersonalityMode(tx, key, 'FORGET');
          await setPersonalityMode(tx, key, change.mode === 'START_FRESH' ? 'ACTIVE' : change.mode);
          if (change.mode === 'FORGET') await tx.runtimeSetting.deleteMany({ where: { OR: [conversation, semanticSetting] } });
          if (change.mode === 'START_FRESH') {
            const profile = await selectedVoice(tx, key);
            if (!profile) throw conflict();
            if (previousVoice?.replyStyle !== null && previousVoice?.replyStyle !== undefined) {
              await tx.assistantScopePersonality.update({ where: { id: profile.id }, data: { replyStyle: previousVoice.replyStyle } });
            }
            if (state.conversationLearning) await setConversation(profile.id, false);
          }
          if (state.mode === 'PAUSED' && (change.mode === 'REVIEW' || change.mode === 'ACTIVE') && state.conversationLearning && state.expected) {
            await setConversation(state.expected.id, false);
          }
        }
        await tx.auditLog.create({ data: {
          action: 'operator_console.assistant.personality', scopeId: context.scopeId,
          targetJson: { runtimeBindingId: context.runtimeBindingId, botIdentityId: change.botIdentityId, scopeId: context.scopeId },
          metadataJson: { source: 'operator-console', ...operatorAuditSubject(operatorPrincipalId), previousMode: state.mode, operation: change.mode, ...(semanticMode && { semanticMode }), ...batch }
        } });
        return readState(tx, context);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2034' || (change.mode === 'ASSIGN_VOICE' && error.code === 'P2003'))) throw conflict();
      throw error;
    }
  }
}
