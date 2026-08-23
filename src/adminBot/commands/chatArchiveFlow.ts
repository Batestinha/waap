import { FlowSessionStatus } from '@prisma/client';
import { z } from 'zod';
import type { AuditLogger } from '../../platform/audit/auditLog';
import type { ChatArchiveExportFormat, ChatArchiveExportService, ChatArchiveService } from '../../platform/chatArchive';
import type { AppConfig } from '../../platform/config/runtimeConfig';
import type { RuntimeConfigService } from '../../platform/config/configModel';
import { CORE_EN_MESSAGES } from '../../platform/i18n/defaultCatalog';
import type { MessageParams, TranslateFn } from '../../platform/i18n';
import { requireStableIdentityAddress } from '../../platform/identity/messageActor';
import { logger } from '../../platform/logging/logger';
import type { TransportAdapter } from '../../platform/transport/transportTypes';
import type { CommandContext, CommandResult } from '../router/commandRouter';
import type { FlowDefinition, FlowState } from '../flows/flowTypes';
import type { FlowEngine, FlowPromptLock } from '../flows/flowEngine';
import { flowScopeSelection, withFlowScopeDisambiguation } from '../flows/scopeDisambiguation';

export const CHAT_ARCHIVE_FLOW_TYPE = 'core.chatarchive.v2';
const SCOPE_STEP_ID = 'scope';
const CHATS_STEP_ID = 'chats';
const ACTION_STEP_ID = 'action';
const QUERY_STEP_ID = 'query';
const MATCHES_STEP_ID = 'matches';
const FORMAT_STEP_ID = 'format';
const FORMAT_PROMPT_PURPOSE = `flow.${CHAT_ARCHIVE_FLOW_TYPE}.${FORMAT_STEP_ID}`;
const ALL_SCOPES_ID = 'core.chatarchive.scope.all';
const ALL_CHATS_ID = 'core.chatarchive.chat.all';
const ALL_MATCHES_ID = 'core.chatarchive.match.all';
export const CHAT_ARCHIVE_OTHER_SCOPE_ID = 'core.chatarchive.scope.other';

const archiveCandidateSchema = z.object({
  chatId: z.string().trim().min(1),
  title: z.string().trim().min(1),
  label: z.string().trim().min(1)
}).strict();
const scopeChoiceSchema = z.object({
  scopeId: z.string().trim().min(1),
  label: z.string().trim().min(1),
  chatIds: z.array(z.string().trim().min(1)).min(1)
}).strict();
const searchValueSchema = z.object({
  query: z.string().trim().min(1),
  matches: z.array(z.object({
    chatId: z.string().trim().min(1),
    count: z.number().int().positive()
  }).strict()).min(1)
}).strict();
const flowCopySchema = z.object({
  scopePrompt: z.string().trim().min(1),
  chatsPrompt: z.string().trim().min(1),
  actionPrompt: z.string().trim().min(1),
  downloadLabel: z.string().trim().min(1),
  searchLabel: z.string().trim().min(1),
  queryPrompt: z.string().trim().min(1),
  matchesPrompt: z.string().trim().min(1),
  matchOption: z.string().trim().min(1),
  formatPrompt: z.string().trim().min(1),
  htmlLabel: z.string().trim().min(1),
  pdfLabel: z.string().trim().min(1),
  bothLabel: z.string().trim().min(1),
  allLabel: z.string().trim().min(1),
  noMatches: z.string().trim().min(1),
  invalidSelection: z.string().trim().min(1),
  sent: z.string().trim().min(1),
  partial: z.string().trim().min(1),
  failed: z.string().trim().min(1)
}).strict();
const pendingArchiveFlowSchema = z.object({
  version: z.literal(2),
  actorWid: z.string().trim().min(1),
  candidates: z.array(archiveCandidateSchema).min(1),
  scopeChoices: z.array(scopeChoiceSchema).min(1),
  copy: flowCopySchema
}).strict();

type PendingArchiveFlow = z.infer<typeof pendingArchiveFlowSchema>;

export interface ChatArchiveFlowCandidate {
  chatId: string;
  title: string;
  label: string;
}
export interface ChatArchiveFlowScopeChoice {
  scopeId: string;
  label: string;
  chatIds: string[];
}
export interface ChatArchiveFlowServices {
  flowEngine: FlowEngine;
  archive: Pick<ChatArchiveService, 'searchHitCounts'>;
  exporter: ChatArchiveExportService;
  runtimeConfig: RuntimeConfigService;
  config: AppConfig;
  audit?: AuditLogger | undefined;
}
export interface StartChatArchiveFlowInput {
  context: CommandContext;
  candidates: ChatArchiveFlowCandidate[];
  scopeChoices: ChatArchiveFlowScopeChoice[];
}

const registeredCompletionHandlers = new WeakSet<FlowEngine>();

export function registerChatArchiveFlow(services: ChatArchiveFlowServices): void {
  services.flowEngine.register(chatArchiveFlowDefinition(defaultCoreT, services.archive));
  if (registeredCompletionHandlers.has(services.flowEngine)) {
    return;
  }
  services.flowEngine.registerPromptHandler(
    FORMAT_PROMPT_PURPOSE,
    (lock, transport) => completeChatArchiveFlow(lock, transport, services),
    { recoverLocked: true }
  );
  registeredCompletionHandlers.add(services.flowEngine);
}

export async function startChatArchiveFlow(
  services: ChatArchiveFlowServices,
  input: StartChatArchiveFlowInput
): Promise<CommandResult> {
  const actor = input.context.actor;
  if (!actor) {
    throw new Error('Chat archive flow requires an authoritative message actor.');
  }
  const pending = pendingArchiveFlowSchema.parse({
    version: 2,
    actorWid: actor.wid,
    candidates: input.candidates,
    scopeChoices: input.scopeChoices,
    copy: archiveFlowCopy(input.context.t)
  });
  const startOptions = {
    definition: chatArchiveFlowDefinition(defaultCoreT, services.archive),
    initialPromptTranslator: input.context.t,
    initialData: { pending }
  };
  if (input.context.message.context === 'group') {
    await services.flowEngine.startPrivateContinuation({
      ...startOptions,
      originMessage: input.context.message,
      recipientWid: requireStableIdentityAddress(actor).deliveryChatId
    });
    return { handled: true, text: input.context.t('core.archive.flow.startedPrivate') };
  }
  await services.flowEngine.startFlowForIdentity({
    ...startOptions,
    actorIdentityId: actor.identityAddress.identityId,
    externalIdempotencyKey: `chatarchive:${actor.identityAddress.identityId}:${input.context.message.id}`,
    origin: { chatId: input.context.message.chatId, context: input.context.message.context }
  });
  return { handled: true, response: { kind: 'none' } };
}

export function chatArchiveFlowDefinition(
  t: TranslateFn,
  archive: Pick<ChatArchiveService, 'searchHitCounts'>
): FlowDefinition {
  const fallback = archiveFlowCopy(t);
  const definition: FlowDefinition = {
    flowType: CHAT_ARCHIVE_FLOW_TYPE,
    t,
    initialStepId: CHATS_STEP_ID,
    context: 'private',
    timeoutMinutes: 15,
    completionReply: false,
    steps: {
      [CHATS_STEP_ID]: {
        id: CHATS_STEP_ID,
        kind: 'choice',
        prompt: fallback.chatsPrompt,
        promptForState: (state) => copyForState(state, fallback).chatsPrompt,
        optionsForState: (state) => [{
          label: copyForState(state, fallback).allLabel,
          value: ALL_CHATS_ID,
          exclusive: true as const
        }, ...archiveCandidatesForState(state).map((candidate) => ({
          label: candidate.label,
          value: candidate.chatId
        }))],
        minSelections: 1,
        maxSelectionsForState: (state) => archiveCandidatesForState(state).length + 1,
        nextStepId: ACTION_STEP_ID,
        privateOnly: true
      },
      [ACTION_STEP_ID]: {
        id: ACTION_STEP_ID,
        kind: 'choice',
        prompt: fallback.actionPrompt,
        promptForState: (state) => copyForState(state, fallback).actionPrompt,
        optionsForState: (state) => {
          const copy = copyForState(state, fallback);
          return [
            { label: copy.downloadLabel, value: 'download' },
            { label: copy.searchLabel, value: 'search' }
          ];
        },
        minSelections: 1,
        maxSelections: 1,
        nextStepIdByValue: { download: FORMAT_STEP_ID, search: QUERY_STEP_ID },
        privateOnly: true
      },
      [QUERY_STEP_ID]: {
        id: QUERY_STEP_ID,
        kind: 'text',
        prompt: fallback.queryPrompt,
        promptForState: (state) => copyForState(state, fallback).queryPrompt,
        resolveInputAsync: async ({ state, input }) => {
          const pending = pendingArchiveFlow(state);
          const chatIds = selectedArchiveChatIds(state);
          if (!pending || chatIds.length === 0) {
            return { status: 'error', reply: pending?.copy.invalidSelection ?? fallback.invalidSelection };
          }
          const allowed = new Set(chatIds);
          const matches = (await archive.searchHitCounts({ query: input, chatIds }))
            .filter((match) => allowed.has(match.chatId) && match.count > 0)
            .map((match) => ({ chatId: match.chatId, count: match.count }));
          return matches.length > 0
            ? { status: 'use-value', value: { query: input, matches } }
            : { status: 'error', reply: pending.copy.noMatches };
        },
        nextStepId: MATCHES_STEP_ID,
        privateOnly: true
      },
      [MATCHES_STEP_ID]: {
        id: MATCHES_STEP_ID,
        kind: 'choice',
        prompt: fallback.matchesPrompt,
        promptForState: (state) => copyForState(state, fallback).matchesPrompt,
        optionsForState: (state) => {
          const pending = pendingArchiveFlow(state);
          const copy = copyForState(state, fallback);
          return [{
            label: copy.allLabel,
            value: ALL_MATCHES_ID,
            exclusive: true as const
          }, ...(searchValue(state)?.matches ?? []).map((match) => ({
            label: renderTemplate(copy.matchOption, {
              label: pending?.candidates.find((candidate) => candidate.chatId === match.chatId)?.title ?? match.chatId,
              count: match.count
            }),
            value: match.chatId
          }))];
        },
        minSelections: 1,
        maxSelectionsForState: (state) => (searchValue(state)?.matches.length ?? 0) + 1,
        nextStepId: FORMAT_STEP_ID,
        privateOnly: true
      },
      [FORMAT_STEP_ID]: {
        id: FORMAT_STEP_ID,
        kind: 'choice',
        prompt: fallback.formatPrompt,
        promptForState: (state) => copyForState(state, fallback).formatPrompt,
        optionsForState: (state) => {
          const copy = copyForState(state, fallback);
          return [
            { label: copy.pdfLabel, value: 'pdf' },
            { label: copy.htmlLabel, value: 'html' },
            { label: copy.bothLabel, value: 'both' }
          ];
        },
        minSelections: 1,
        maxSelections: 1,
        privateOnly: true
      }
    }
  };
  return withFlowScopeDisambiguation(definition, {
    stepId: SCOPE_STEP_ID,
    prompt: fallback.scopePrompt,
    promptForState: (state) => copyForState(state, fallback).scopePrompt,
    choicesForState: (state) => (pendingArchiveFlow(state)?.scopeChoices ?? []).map((scope) => ({
      id: scope.scopeId,
      label: scope.label,
      scopeIds: scope.scopeId === CHAT_ARCHIVE_OTHER_SCOPE_ID ? [] : [scope.scopeId],
      ...(scope.scopeId === CHAT_ARCHIVE_OTHER_SCOPE_ID ? { includesUnscoped: true } : {})
    })),
    selection: 'multiple',
    allOption: { id: ALL_SCOPES_ID, label: fallback.allLabel },
    allOptionLabelForState: (state) => copyForState(state, fallback).allLabel,
    privateOnly: true
  });
}

async function completeChatArchiveFlow(
  lock: FlowPromptLock,
  transport: TransportAdapter,
  services: ChatArchiveFlowServices
): Promise<boolean> {
  if (!await services.flowEngine.getLockedPromptLock(lock.flowPromptId) || !lock.flowSessionId) {
    return false;
  }
  const snapshot = await services.flowEngine.getSessionSnapshot(lock.flowSessionId);
  if (!snapshot || snapshot.flowType !== CHAT_ARCHIVE_FLOW_TYPE) {
    return false;
  }
  if (snapshot.status === FlowSessionStatus.ACTIVE) {
    return false;
  }
  if (snapshot.status !== FlowSessionStatus.COMPLETED) {
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  const pending = pendingArchiveFlow(snapshot.state);
  const definition = chatArchiveFlowDefinition(defaultCoreT, services.archive);
  const allowed = new Map(archiveCandidatesForState(snapshot.state)
    .map((candidate) => [candidate.chatId, candidate]));
  const selectedCandidates = pending
    ? uniqueStrings(selectedOutputChatIds(snapshot.state))
      .map((chatId) => allowed.get(chatId))
      .filter((candidate): candidate is PendingArchiveFlow['candidates'][number] => Boolean(candidate))
    : [];
  const selected = selectedFormat(snapshot.state);
  const formats = exportFormats(selected);
  const responseChatId = snapshot.conversationChatId ?? snapshot.chatId;
  if (!pending || selectedCandidates.length === 0 || formats.length === 0) {
    await transport.sendText(responseChatId, pending?.copy.invalidSelection ?? defaultCoreT('core.archive.flow.invalidSelection'), {
      idempotencyKey: `chatarchive:${snapshot.id}:invalid`
    });
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }

  const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
  const failures: string[] = [];
  let sent = 0;
  for (const candidate of selectedCandidates) {
    for (const format of formats) {
      try {
        const document = await services.exporter.exportChat({
          actorWid: pending.actorWid,
          chatId: candidate.chatId,
          policy,
          format,
          fullTranscript: true
        });
        await transport.sendDocument(responseChatId, {
          filename: document.filename,
          mimeType: document.mimeType,
          buffer: document.buffer
        }, { idempotencyKey: `chatarchive:${snapshot.id}:${format}:${candidate.chatId}` });
        sent += 1;
      } catch (error) {
        failures.push(`${candidate.title} (${format.toUpperCase()})`);
        logger.warn({ error, flowSessionId: snapshot.id, chatId: candidate.chatId, format },
          'Chat archive flow could not export or send a selected archive');
      }
    }
  }
  const summary = failures.length === 0
    ? renderTemplate(pending.copy.sent, { count: sent, format: selected?.toUpperCase() ?? '' })
    : sent > 0
      ? renderTemplate(pending.copy.partial, { sent, failed: failures.length, archives: failures.join(', ') })
      : renderTemplate(pending.copy.failed, { archives: failures.join(', ') });
  await transport.sendText(responseChatId, summary, { idempotencyKey: `chatarchive:${snapshot.id}:summary` });
  const scopeSelection = flowScopeSelection(definition, snapshot.state);
  await services.audit?.record({
    actorIdentityId: snapshot.identityId,
    ...(scopeSelection && !scopeSelection.includesUnscoped && scopeSelection.scopeIds.length === 1
      ? { scopeId: scopeSelection.scopeIds[0] }
      : {}),
    action: 'chat.archive.download.complete',
    targetJson: { chatIds: selectedCandidates.map((candidate) => candidate.chatId), format: selected },
    metadataJson: {
      action: selectedAction(snapshot.state),
      scopeIds: scopeSelection?.scopeIds ?? [],
      includesUnscoped: scopeSelection?.includesUnscoped ?? false,
      sent,
      failed: failures.length,
      flowSessionId: snapshot.id
    }
  });
  await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
  return true;
}

function pendingArchiveFlow(state: FlowState): PendingArchiveFlow | undefined {
  const parsed = pendingArchiveFlowSchema.safeParse(state.data.pending);
  return parsed.success ? parsed.data : undefined;
}
function copyForState(state: FlowState, fallback: PendingArchiveFlow['copy']): PendingArchiveFlow['copy'] {
  return pendingArchiveFlow(state)?.copy ?? fallback;
}
function searchValue(state: FlowState): z.infer<typeof searchValueSchema> | undefined {
  const parsed = searchValueSchema.safeParse(state.data[QUERY_STEP_ID]);
  return parsed.success ? parsed.data : undefined;
}
function archiveCandidatesForState(state: FlowState): PendingArchiveFlow['candidates'] {
  const pending = pendingArchiveFlow(state);
  const selected = selectedStrings(state.data[SCOPE_STEP_ID]);
  if (!pending || selected.length === 0) {
    return [];
  }
  const selectedScopes = new Set(selected.includes(ALL_SCOPES_ID)
    ? pending.scopeChoices.map((scope) => scope.scopeId)
    : selected);
  const chatIds = new Set(pending.scopeChoices
    .filter((scope) => selectedScopes.has(scope.scopeId))
    .flatMap((scope) => scope.chatIds));
  return pending.candidates.filter((candidate) => chatIds.has(candidate.chatId));
}
function selectedArchiveChatIds(state: FlowState): string[] {
  const selected = selectedStrings(state.data[CHATS_STEP_ID]);
  const allowed = archiveCandidatesForState(state);
  return selected.includes(ALL_CHATS_ID)
    ? allowed.map((candidate) => candidate.chatId)
    : selected.filter((chatId) => allowed.some((candidate) => candidate.chatId === chatId));
}
function selectedOutputChatIds(state: FlowState): string[] {
  if (selectedAction(state) !== 'search') {
    return selectedArchiveChatIds(state);
  }
  const selected = selectedStrings(state.data[MATCHES_STEP_ID]);
  const matches = searchValue(state)?.matches ?? [];
  return selected.includes(ALL_MATCHES_ID)
    ? matches.map((match) => match.chatId)
    : selected.filter((chatId) => matches.some((match) => match.chatId === chatId));
}
function selectedAction(state: FlowState): 'download' | 'search' | undefined {
  const [value] = selectedStrings(state.data[ACTION_STEP_ID]);
  return value === 'download' || value === 'search' ? value : undefined;
}
function selectedFormat(state: FlowState): 'pdf' | 'html' | 'both' | undefined {
  const [value] = selectedStrings(state.data[FORMAT_STEP_ID]);
  return value === 'pdf' || value === 'html' || value === 'both' ? value : undefined;
}
function exportFormats(value: 'pdf' | 'html' | 'both' | undefined): Array<Extract<ChatArchiveExportFormat, 'pdf' | 'html'>> {
  return value === 'both' ? ['pdf', 'html'] : value ? [value] : [];
}
function selectedStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((candidate): candidate is string => typeof candidate === 'string' && Boolean(candidate.trim()))
    : [];
}
function archiveFlowCopy(t: TranslateFn): PendingArchiveFlow['copy'] {
  return {
    scopePrompt: t('core.archive.flow.scopePrompt'),
    chatsPrompt: t('core.archive.flow.chatsPrompt'),
    actionPrompt: t('core.archive.flow.actionPrompt'),
    downloadLabel: t('core.archive.flow.actionDownload'),
    searchLabel: t('core.archive.flow.actionSearch'),
    queryPrompt: t('core.archive.flow.queryPrompt'),
    matchesPrompt: t('core.archive.flow.matchesPrompt'),
    matchOption: t('core.archive.flow.matchOption'),
    formatPrompt: t('core.archive.flow.formatPrompt'),
    htmlLabel: t('core.archive.flow.formatHtml'),
    pdfLabel: t('core.archive.flow.formatPdf'),
    bothLabel: t('core.archive.flow.formatBoth'),
    allLabel: t('core.archive.flow.all'),
    noMatches: t('core.archive.search.noMatches'),
    invalidSelection: t('core.archive.flow.invalidSelection'),
    sent: t('core.archive.flow.sent'),
    partial: t('core.archive.flow.partial'),
    failed: t('core.archive.flow.failed')
  };
}
function defaultCoreT(key: string, params: MessageParams = {}): string {
  return renderTemplate(CORE_EN_MESSAGES[key.replace(/^core\./, '')] ?? key, params);
}
function renderTemplate(template: string, params: MessageParams): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    if (!(key in params)) {
      return match;
    }
    const value = params[key];
    return value instanceof Date ? value.toISOString() : value === null || value === undefined ? '' : String(value);
  });
}
function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
