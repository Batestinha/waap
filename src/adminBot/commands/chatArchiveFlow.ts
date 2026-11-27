import type { ArchiveOptions } from './chatArchiveOptions';
import type { ChatArchiveNoticeService } from '../../platform/chatArchive/chatArchiveNotice';
import { FlowSessionStatus } from '@prisma/client';
import { z } from 'zod';
import type { AuditLogger } from '../../platform/audit/auditLog';
import type { ChatArchiveAccessService, ChatArchiveExportFormat, ChatArchiveExportService, ChatArchiveService } from '../../platform/chatArchive';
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
import { assistantFlowExecution } from '../flows/assistantFlow';
import { flowScopeSelection, withFlowScopeDisambiguation } from '../flows/scopeDisambiguation';

export const CHAT_ARCHIVE_FLOW_TYPE = 'core.chatarchive.v2';
const SCOPE_STEP_ID = 'scope';
const CHATS_STEP_ID = 'chats';
const ACTION_STEP_ID = 'action';
const QUERY_STEP_ID = 'query';
const MATCHES_STEP_ID = 'matches';
const CONTENT_STEP_ID = 'content';
const FORMAT_STEP_ID = 'format';
const DELIVERY_CONFIRM_STEP_ID = 'delivery-confirm';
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
  snapshotAt: z.string().datetime().optional(),
  matches: z.array(z.object({
    chatId: z.string().trim().min(1),
    count: z.number().int().positive(),
    coversFullConversation: z.boolean().optional()
  }).strict())
}).strict();
const contentValueSchema = z.object({
  search: searchValueSchema,
  chatIds: z.array(z.string().min(1)).min(1),
  content: z.enum(['full', 'snippet', 'both']).optional()
}).strict();
const flowCopySchema = z.object({
  webLabel: z.string().optional(),
  deliveryLabel: z.string().optional(),
  sendLabel: z.string().optional(),
  onLabel: z.string().optional(),
  offLabel: z.string().optional(),
  recipientPrompt: z.string().optional(),
  unavailable: z.string().optional(),
  sendDone: z.string().optional(),
  prefOn: z.string().optional(),
  prefOff: z.string().optional(),
  chooseGroupPrompt: z.string().optional(),
  contentPrompt: z.string().optional(),
  multipleMatches: z.string().optional(),
  fullCoverage: z.string().optional(),
  fullOption: z.string().optional(),
  snippetOptions: z.string().optional(),
  refineHelp: z.string().optional(),
  scopePrompt: z.string().trim().min(1),
  chatsPrompt: z.string().trim().min(1),
  actionPrompt: z.string().trim().min(1),
  downloadLabel: z.string().trim().min(1),
  searchLabel: z.string().trim().min(1),
  queryPrompt: z.string().trim().min(1),
  matchesPrompt: z.string().trim().min(1),
  matchOption: z.string().trim().min(1),
  formatPrompt: z.string().trim().min(1),
  privateDeliveryPrompt: z.string().optional(),
  privateDeliveryChoiceConfirm: z.string().optional(),
  privateDeliveryConfirm: z.string().optional(),
  privateDeliveryYes: z.string().optional(),
  privateDeliveryNo: z.string().optional(),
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
  actorId: z.string().optional(),
  memberScopeIds: z.array(z.string()).optional(),
  memberScopeOwners: z.record(z.string()).optional(),
  webChats: z.record(z.array(z.string())).optional(),
  operatorSend: z.boolean().optional(),
  operatorSendScopes: z.array(z.string()).optional(),
  selfService: z.boolean().optional(),
  formatAuthorizesDelivery: z.boolean().optional(),
  invocationId: z.string().optional(),
  displayName: z.string().optional(),
  candidates: z.array(archiveCandidateSchema).min(1),
  scopeChoices: z.array(scopeChoiceSchema).min(1),
  locale: z.enum(['en', 'pt-PT']).optional(),
  searchShortcut: z.boolean().optional(),
  selectOneChat: z.boolean().optional(),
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
  options?: ArchiveOptions | undefined;
  notice?: Partial<Pick<ChatArchiveNoticeService, 'sendForSelection'>> | undefined;
  flowEngine: FlowEngine;
  archive: Pick<ChatArchiveService, 'messageCountsByChat' | 'searchSnippetSelection'>;
  access: Pick<ChatArchiveAccessService, 'readableChatsForActor'>;
  exporter: ChatArchiveExportService;
  runtimeConfig: RuntimeConfigService;
  config: AppConfig;
  audit?: AuditLogger | undefined;
}
export interface StartChatArchiveFlowInput {
  context: CommandContext;
  candidates: ChatArchiveFlowCandidate[];
  scopeChoices: ChatArchiveFlowScopeChoice[];
  searchQuery?: string | undefined;
  selectOneChat?: boolean | undefined;
  chooseScope?: boolean | undefined;
  selfService?: boolean | undefined;
}

const registeredCompletionHandlers = new WeakSet<FlowEngine>();

export function registerChatArchiveFlow(services: ChatArchiveFlowServices): void {
  services.flowEngine.register(chatArchiveFlowDefinition(defaultCoreT, services));
  if (registeredCompletionHandlers.has(services.flowEngine)) {
    return;
  }
  services.flowEngine.registerPromptHandler(
    FORMAT_PROMPT_PURPOSE,
    (lock, transport) => completeChatArchiveFlow(lock, transport, services),
    { recoverLocked: true }
  );
  for (const step of ['chats', 'matches', 'action', 'delivery', 'send-confirm', DELIVERY_CONFIRM_STEP_ID]) {
    services.flowEngine.registerPromptHandler(`flow.${CHAT_ARCHIVE_FLOW_TYPE}.${step}`, (lock, transport) =>
      completeChatArchiveFlow(lock, transport, services), { recoverLocked: true });
  }
  services.flowEngine.registerAssistantCommandVerification?.('chatarchive.--get', async (owner, sessions) => {
    const session = sessions.length === 1 ? sessions[0] : undefined;
    if (session?.flowType !== CHAT_ARCHIVE_FLOW_TYPE || session.status !== FlowSessionStatus.COMPLETED) return;
    const snapshot = await services.flowEngine.getSessionSnapshot(session.id);
    if (!snapshot || snapshot.identityId !== owner.actorIdentityId) return;
    const { state } = snapshot;
    const pending = pendingArchiveFlow(state);
    if (!pending?.selfService || selectedStrings(state.data[DELIVERY_CONFIRM_STEP_ID])[0] !== 'confirm') return;
    const chats = selectedOutputChatIds(state);
    const outputs = selectedStrings(state.data[FORMAT_STEP_ID]);
    const receipts = z.record(z.string()).safeParse(state.data.deliveryReceipts);
    if (chats.length !== 1 || !outputs.length || !receipts.success
      || !outputs.every(output => receipts.data[archiveDeliveryKey(session.id, chats[0]!, output, 'full', pending.searchShortcut === undefined)])) return;
    return {
      status: 'completed',
      output: { assistantResponseDispatched: true },
      summary: archiveSentSummary(pending, outputs, outputs.length)
    };
  });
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
  const memberScopes = await services.options?.memberScopes(actor.identityAddress.identityId).catch(() => []) ?? [];
  const pending = pendingArchiveFlowSchema.parse({
    version: 2,
    actorWid: actor.wid,
    ...(services.options ? {
      actorId: actor.identityAddress.identityId, invocationId: input.context.message.id,
      displayName: actor.identityAddress.displayName ?? undefined,
      memberScopeOwners: Object.fromEntries(memberScopes.flatMap(scope => [scope.id, ...(scope.sourceScopeIds ?? [])].map(id => [id, scope.id]))),
      operatorSendScopes: (await Promise.all(input.scopeChoices.map(async ({ scopeId }) =>
        scopeId !== CHAT_ARCHIVE_OTHER_SCOPE_ID && await services.options!.canSend(actor.identityAddress.identityId, scopeId).catch(() => false)
          ? scopeId : undefined))).filter((scopeId): scopeId is string => Boolean(scopeId)),
      webChats: await services.options.webChats(actor.identityAddress.identityId, input.scopeChoices).catch(() => ({}))
    } : {}),
    candidates: input.candidates,
    scopeChoices: input.scopeChoices,
    copy: archiveFlowCopy(input.context.t),
    locale: input.context.locale === 'pt-PT' ? 'pt-PT' : 'en',
    searchShortcut: Boolean(input.searchQuery),
    selectOneChat: input.selectOneChat ?? false,
    ...(input.selfService ? {
      selfService: true,
      formatAuthorizesDelivery: input.context.message.context === 'private' && !assistantFlowExecution.getStore()
    } : {})
  });
  const initialData: Record<string, unknown> = { pending };
  let startStepId: string | undefined;
  if (input.selfService && input.scopeChoices.length === 1) {
    initialData.scope = [input.scopeChoices[0]!.scopeId];
    if (input.candidates.length === 1) {
      initialData.chats = [input.candidates[0]!.chatId];
      startStepId = FORMAT_STEP_ID;
    } else {
      startStepId = CHATS_STEP_ID;
    }
  }
  if (input.searchQuery) {
    initialData.action = ['search'];
    initialData.chats = [ALL_CHATS_ID];
    initialData.scope = [ALL_SCOPES_ID];
    initialData.query = await searchArchives(services, pending, input.candidates.map(c => c.chatId), input.searchQuery);
    const state: FlowState = { currentStepId: SCOPE_STEP_ID, history: [], data: initialData };
    if (input.chooseScope) {
      delete initialData.scope;
      startStepId = SCOPE_STEP_ID;
    } else if (input.selectOneChat && input.candidates.length > 1) {
      startStepId = CHATS_STEP_ID;
    } else if (input.selectOneChat && availableMatches(state).length === 1) {
      initialData.matches = [input.candidates[0]!.chatId];
      startStepId = CONTENT_STEP_ID;
    } else {
      startStepId = availableMatches(state).length ? MATCHES_STEP_ID : QUERY_STEP_ID;
    }
  }
  const startOptions = {
    definition: chatArchiveFlowDefinition(defaultCoreT, services),
    initialPromptTranslator: input.context.t,
    initialData,
    ...(startStepId ? { startStepId } : {}),
    ...(startStepId && startStepId !== SCOPE_STEP_ID && input.scopeChoices.length === 1
      && input.scopeChoices[0]!.scopeId !== CHAT_ARCHIVE_OTHER_SCOPE_ID
      ? { scopeId: input.scopeChoices[0]!.scopeId } : {})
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
  services: ChatArchiveFlowServices
): FlowDefinition {
  const fallback = archiveFlowCopy(t);
  const definition: FlowDefinition = {
    flowType: CHAT_ARCHIVE_FLOW_TYPE,
    t,
    initialStepId: CHATS_STEP_ID,
    context: 'private',
    timeoutMinutes: 15,
    completionReply: false,
    navigationControls: true,
    steps: {
      [CHATS_STEP_ID]: {
        id: CHATS_STEP_ID,
        kind: 'choice',
        prompt: fallback.chatsPrompt,
        promptForState: (state) => pendingArchiveFlow(state)?.selectOneChat
          ? copyForState(state, fallback).chooseGroupPrompt : copyForState(state, fallback).chatsPrompt,
        optionsForState: (state) => [...(pendingArchiveFlow(state)?.selectOneChat ? [] : [{
          label: copyForState(state, fallback).allLabel,
          value: ALL_CHATS_ID,
          exclusive: true as const
        }]), ...archiveCandidatesForState(state).map((candidate) => ({
          label: candidate.label,
          value: candidate.chatId
        }))],
        minSelections: 1,
        maxSelectionsForState: (state) => pendingArchiveFlow(state)?.selectOneChat ? 1 : archiveCandidatesForState(state).length,
        nextStepId: ACTION_STEP_ID,
        nextStepIdForState: (state) => pendingArchiveFlow(state)?.searchShortcut
          ? availableMatches(state).length ? (pendingArchiveFlow(state)?.selectOneChat ? CONTENT_STEP_ID : MATCHES_STEP_ID) : QUERY_STEP_ID
          : pendingArchiveFlow(state)?.selfService ? FORMAT_STEP_ID : ACTION_STEP_ID,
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
            { label: copy.searchLabel, value: 'search' },
            ...integrationChoices(state, copy)
          ];
        },
        minSelections: 1,
        maxSelections: 1,
        nextStepIdByValue: { download: FORMAT_STEP_ID, search: QUERY_STEP_ID, delivery: 'delivery', send: 'recipient' },
        privateOnly: true
      },
      delivery: {
        id: 'delivery', kind: 'choice', prompt: fallback.deliveryLabel,
        promptForState: state => copyForState(state, fallback).deliveryLabel,
        optionsForState: state => [{ label: copyForState(state, fallback).onLabel, value: 'on' }, { label: copyForState(state, fallback).offLabel, value: 'off' }],
        minSelections: 1, maxSelections: 1, privateOnly: true
      },
      recipient: {
        id: 'recipient', kind: 'text', nextStepId: 'send-confirm', prompt: fallback.recipientPrompt, privateOnly: true,
        promptForState: state => copyForState(state, fallback).recipientPrompt,
        resolveInput: ({ input, message, state }) => {
          const wid = message?.mentions?.[0]?.wid ?? (/^\+?\d{6,15}$/u.test(input.trim()) ? input.trim().replace(/^\+/u, '') + '@c.us' : undefined);
          return wid ? { status: 'use-value', value: wid } : { status: 'error', reply: copyForState(state, fallback).recipientPrompt };
        }
      },
      'send-confirm': {
        id: 'send-confirm', kind: 'choice', prompt: fallback.sendLabel, privateOnly: true,
        promptForState: state => copyForState(state, fallback).sendLabel + ' · ' + String(state.data.recipient ?? '').split('@')[0],
        optionsForState: state => [{ label: copyForState(state, fallback).sendLabel, value: 'confirm' }],
        minSelections: 1, maxSelections: 1
      },
      [QUERY_STEP_ID]: {
        id: QUERY_STEP_ID,
        kind: 'text',
        prompt: fallback.queryPrompt,
        promptForState: (state) => [
          ...(searchValue(state)?.matches.length === 0 ? [copyForState(state, fallback).noMatches] : []),
          copyForState(state, fallback).queryPrompt
        ].join('\n'),
        resolveInputAsync: async ({ state, input }) => {
          const pending = pendingArchiveFlow(state);
          const chatIds = selectedArchiveChatIds(state);
          if (!pending || chatIds.length === 0) {
            return { status: 'error', reply: pending?.copy.invalidSelection ?? fallback.invalidSelection };
          }
          const search = await searchArchives(services, pending, chatIds, input);
          return search.matches.length > 0
            ? { status: 'use-value', value: search }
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
          }, ...availableMatches(state).map((match) => ({
            label: renderTemplate(copy.matchOption, {
              label: pending?.candidates.find((candidate) => candidate.chatId === match.chatId)?.title ?? match.chatId,
              count: match.count
            }),
            value: match.chatId
          }))];
        },
        minSelections: 1,
        maxSelectionsForState: (state) => availableMatches(state).length,
        nextStepId: CONTENT_STEP_ID,
        privateOnly: true
      },
      [CONTENT_STEP_ID]: {
        id: CONTENT_STEP_ID,
        // A text step accepts both numbered export options and a plain refined query.
        // FlowEngine intercepts Back/Cancel before invoking the async search resolver.
        kind: 'text',
        prompt: fallback.contentPrompt,
        promptForState: (state) => {
          const copy = copyForState(state, fallback);
          const pending = pendingArchiveFlow(state);
          const search = effectiveSearch(state);
          const selected = selectedOutputChatIds(state);
          const matches = search?.matches.filter(match => selected.includes(match.chatId)) ?? [];
          const multiple = matches.some(match => match.count > 1);
          return [
            renderTemplate(copy.contentPrompt, { query: search?.query ?? '' }),
            ...matches.map(match => renderTemplate(copy.matchOption, {
              label: pending?.candidates.find(c => c.chatId === match.chatId)?.title ?? match.chatId, count: match.count
            })),
            ...(multiple ? [copy.multipleMatches] : snippetAvailable(state) || !search?.snapshotAt ? [] : [copy.fullCoverage]),
            copy.fullOption,
            ...(snippetAvailable(state) ? [copy.snippetOptions] : []),
            copy.refineHelp
          ].join('\n\n');
        },
        resolveInputAsync: async ({ state, input }) => {
          const pending = pendingArchiveFlow(state);
          const search = effectiveSearch(state);
          const chatIds = selectedOutputChatIds(state);
          if (!pending || !search || !chatIds.length) return { status: 'error', reply: fallback.invalidSelection };
          const content = input === '1' ? 'full' : snippetAvailable(state)
            ? input === '2' ? 'snippet' : input === '3' ? 'both' : undefined : undefined;
          if (content) return { status: 'use-value', value: { search, chatIds, content } };
          const refined = await searchArchives(services, pending, chatIds, input);
          return refined.matches.length
            ? { status: 'use-value', value: { search: refined, chatIds: refined.matches.map(match => match.chatId) } }
            : { status: 'error', reply: pending.copy.noMatches };
        },
        nextStepIdForState: (state) => contentValue(state)?.content ? FORMAT_STEP_ID : CONTENT_STEP_ID,
        privateOnly: true
      },
      [FORMAT_STEP_ID]: {
        id: FORMAT_STEP_ID,
        kind: 'choice',
        prompt: fallback.formatPrompt,
        promptForState: (state) => {
          const pending = pendingArchiveFlow(state);
          const copy = copyForState(state, fallback);
          if (pending?.formatAuthorizesDelivery) {
            const chat = archiveCandidatesForState(state).find(row => row.chatId === selectedArchiveChatIds(state)[0])?.title ?? '';
            return renderTemplate(copy.privateDeliveryChoiceConfirm ?? fallback.privateDeliveryChoiceConfirm, { chat });
          }
          return pending?.selfService ? copy.privateDeliveryPrompt : copy.formatPrompt;
        },
        optionsForState: (state) => {
          const copy = copyForState(state, fallback);
          return [
            { label: copy.pdfLabel, value: 'pdf', replyAliases: ['pdf'] },
            { label: copy.htmlLabel, value: 'html', replyAliases: ['html'] },
            ...(pendingArchiveFlow(state)?.selfService
              ? (selfServiceWebAvailable(state) ? [{ label: copy.webLabel, value: 'web', replyAliases: ['link', 'ligação', 'ligacao'] }] : [])
              : [{ label: copy.bothLabel, value: 'both' }])
          ];
        },
        minSelections: 1,
        maxSelectionsForState: state => pendingArchiveFlow(state)?.selfService ? (selfServiceWebAvailable(state) ? 3 : 2) : 1,
        nextStepIdForState: state => {
          const pending = pendingArchiveFlow(state);
          return pending?.selfService && !pending.formatAuthorizesDelivery ? DELIVERY_CONFIRM_STEP_ID : undefined;
        },
        privateOnly: true
      },
      [DELIVERY_CONFIRM_STEP_ID]: {
        id: DELIVERY_CONFIRM_STEP_ID, kind: 'choice', prompt: fallback.privateDeliveryConfirm, privateOnly: true,
        promptForState: state => {
          const copy = copyForState(state, fallback);
          const title = archiveCandidatesForState(state).find(row => row.chatId === selectedArchiveChatIds(state)[0])?.title ?? '';
          const labels = selectedStrings(state.data[FORMAT_STEP_ID]).map(value => pendingArchiveFlow(state)?.locale === 'pt-PT'
            ? value === 'web' ? 'a ligação para o Chatarchive' : `o ${value.toUpperCase()}`
            : value === 'web' ? 'the Chatarchive link' : `the ${value.toUpperCase()}`);
          return renderTemplate(copy.privateDeliveryConfirm, {
            chat: title, formats: new Intl.ListFormat(pendingArchiveFlow(state)?.locale ?? 'en').format(labels)
          });
        },
        optionsForState: state => {
          const copy = copyForState(state, fallback);
          return [{ label: copy.privateDeliveryYes, value: 'confirm', replyAliases: ['yes', 'sim'] },
            { label: copy.privateDeliveryNo, value: 'cancel', replyAliases: ['no', 'não', 'nao'] }];
        },
        minSelections: 1, maxSelections: 1
      }
    }
  };
  const scoped = withFlowScopeDisambiguation(definition, {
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
  const scopeStep = scoped.steps[SCOPE_STEP_ID]!;
  if (scopeStep.kind === 'choice') {
    const choices = scopeStep.optionsForState;
    const maxSelections = scopeStep.maxSelectionsForState;
    scopeStep.optionsForState = state => {
      const options = choices?.(state) ?? [];
      return pendingArchiveFlow(state)?.selfService ? options.filter(option => option.value !== ALL_SCOPES_ID) : options;
    };
    scopeStep.maxSelectionsForState = state => pendingArchiveFlow(state)?.selfService ? 1 : maxSelections?.(state);
  }
  scoped.steps[SCOPE_STEP_ID]!.nextStepIdForState = (state) => {
    const pending = pendingArchiveFlow(state);
    if (!pending?.searchShortcut || pending.selectOneChat) return CHATS_STEP_ID;
    return availableMatches(state).length ? MATCHES_STEP_ID : QUERY_STEP_ID;
  };
  return scoped;
}

async function selectedArchiveNotice(services: ChatArchiveFlowServices, snapshot: {
  id: string; state: FlowState; conversationChatId?: string | null | undefined; chatId: string
}) {
  const pending = pendingArchiveFlow(snapshot.state);
  const scope = singleScope(snapshot.state);
  const chats = selectedOutputChatIds(snapshot.state);
  if (!services.options || !services.notice?.sendForSelection || !scope || !pending?.actorId || chats.length !== 1) return;
  try {
    const url = await services.options.webLink(scope, chats[0]!, pending.actorWid, pending.actorId, 'notice');
    if (url) await services.notice.sendForSelection({ scopeId: scope, actorId: pending.actorId, recipient: snapshot.conversationChatId ?? snapshot.chatId,
      url, displayName: pending.displayName, invocationId: pending.invocationId ?? snapshot.id });
  } catch (error) {
    logger.warn({ err: error, flowSessionId: snapshot.id }, 'Archive website notice unavailable');
  }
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
  if (lock.purpose === `flow.${CHAT_ARCHIVE_FLOW_TYPE}.chats` || lock.purpose === `flow.${CHAT_ARCHIVE_FLOW_TYPE}.matches`) {
    if (snapshot.status === FlowSessionStatus.ACTIVE && !pendingArchiveFlow(snapshot.state)?.selfService) await selectedArchiveNotice(services, snapshot);
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  if (snapshot.status === FlowSessionStatus.ACTIVE) {
    if (lock.purpose !== `flow.${CHAT_ARCHIVE_FLOW_TYPE}.action` && lock.purpose !== FORMAT_PROMPT_PURPOSE) return false;
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  if (snapshot.status !== FlowSessionStatus.COMPLETED) {
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  const pending = pendingArchiveFlow(snapshot.state);
  const definition = chatArchiveFlowDefinition(defaultCoreT, services);
  const allowed = new Map(archiveCandidatesForState(snapshot.state)
    .map((candidate) => [candidate.chatId, candidate]));
  const selectedCandidates = pending
    ? uniqueStrings(selectedOutputChatIds(snapshot.state))
      .map((chatId) => allowed.get(chatId))
      .filter((candidate): candidate is PendingArchiveFlow['candidates'][number] => Boolean(candidate))
    : [];
  const action = selectedStrings(snapshot.state.data.action)[0];
  const choice = singleScope(snapshot.state);
  const chat = selectedCandidates.length === 1 ? selectedCandidates[0]?.chatId : undefined;
  const options = services.options;
  if (pending?.actorId && ['web', 'delivery', 'send'].includes(action ?? '')) {
    const copy = copyForState(snapshot.state, archiveFlowCopy(defaultCoreT));
    let text = copy.unavailable;
    if (choice && options) {
      if (action === 'web' && chat) {
        text = await options.webLink(choice, chat, pending.actorWid, pending.actorId, 'menu') ?? text;
      } else if (action === 'delivery') {
        const owner = pending.memberScopeOwners?.[choice] ?? choice;
        const current = (await options.memberScopes(pending.actorId)).find(scope => scope.id === owner && (choice === owner || scope.sourceScopeIds?.includes(choice)));
        const value = selectedStrings(snapshot.state.data.delivery)[0];
        if (current && (value === 'on' || value === 'off')) text = await options.preference(owner, pending.actorId, value === 'on') ? copy.prefOn : copy.prefOff;
      } else if (action === 'send' && selectedStrings(snapshot.state.data['send-confirm'])[0] === 'confirm' && chat?.endsWith('@g.us') && await options.canSend(pending.actorId, choice)
        && typeof snapshot.state.data.recipient === 'string') {
        text = await options.send(choice, chat, snapshot.state.data.recipient, snapshot.id) ? copy.sendDone : text;
      }
    }
    await transport.sendText(snapshot.conversationChatId ?? snapshot.chatId, text, { idempotencyKey: `chatarchive:${snapshot.id}:option` });
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  const selected = selectedFormat(snapshot.state);
  const selectedOutputs = selectedStrings(snapshot.state.data[FORMAT_STEP_ID]);
  const formats = pending?.selfService ? selectedOutputs.filter((value): value is 'pdf' | 'html' =>
    value === 'pdf' || value === 'html') : exportFormats(selected);
  const wantsLink = pending?.selfService && selectedOutputs.includes('web');
  if (pending?.selfService && !pending.formatAuthorizesDelivery
    && selectedStrings(snapshot.state.data[DELIVERY_CONFIRM_STEP_ID])[0] !== 'confirm') {
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  const responseChatId = snapshot.conversationChatId ?? snapshot.chatId;
  if (!pending || selectedCandidates.length === 0 || (!formats.length && !wantsLink)) {
    await transport.sendText(responseChatId, pending?.copy.invalidSelection ?? defaultCoreT('core.archive.flow.invalidSelection'), {
      idempotencyKey: `chatarchive:${snapshot.id}:invalid`
    });
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }

  if (pending.selfService && choice && pending.actorId && options?.canGet && !await options.canGet(pending.actorId, choice)) {
    await transport.sendText(responseChatId, pending.copy.unavailable ?? defaultCoreT('core.archive.empty'),
      { idempotencyKey: `chatarchive:${snapshot.id}:denied` });
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }
  const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
  const failures: string[] = [];
  let sent = 0;
  const savedReceipts = z.record(z.string()).safeParse(snapshot.state.data.deliveryReceipts);
  const sentKeys = new Set(Object.keys(savedReceipts.success ? savedReceipts.data : {}));
  const recordDelivery = async (key: string, messageId: string | undefined) => {
    await services.flowEngine.recordCompletedFlowDelivery(snapshot.id, CHAT_ARCHIVE_FLOW_TYPE, key, messageId ?? key);
    sentKeys.add(key);
    sent += 1;
  };
  for (const candidate of selectedCandidates) {
    const search = effectiveSearch(snapshot.state);
    const content = contentValue(snapshot.state)?.content ?? 'full';
    const match = search?.matches.find(match => match.chatId === candidate.chatId);
    const snippet = search?.snapshotAt && match?.count === 1 && !match.coversFullConversation;
    const variants = content === 'both' && snippet ? ['full', 'snippet'] as const
      : content === 'snippet' && snippet ? ['snippet'] as const : ['full'] as const;
    for (const variant of variants) {
      for (const format of formats) {
        const keyFor = (kind: 'full' | 'snippet') =>
          archiveDeliveryKey(snapshot.id, candidate.chatId, format, kind, pending.searchShortcut === undefined);
        if (sentKeys.has(keyFor(variant))) { sent += 1; continue; }
        let delivered: { key: string; messageId: string | undefined };
        try {
          const common = {
            actorWid: pending.actorWid,
            chatId: candidate.chatId,
            scopeId: choice,
            policy,
            format,
            ...(pending.locale ? { locale: pending.locale } : {}),
            ...(search?.snapshotAt ? { snapshotAt: new Date(search.snapshotAt) } : {})
          };
          const document = variant === 'snippet'
            ? await services.exporter.exportSearchSnippet({ ...common, query: search!.query, snapshotAt: new Date(search!.snapshotAt!) })
            : await services.exporter.exportChat({ ...common, fullTranscript: true });
          const deliveredVariant = document.filename.endsWith(`-archive-snippet.${format}`) ? 'snippet' : 'full';
          const key = keyFor(deliveredVariant);
          if (sentKeys.has(key)) continue;
          const current = await services.access.readableChatsForActor(pending.actorWid, await services.runtimeConfig.chatArchivePolicy(services.config));
          if (current.kind === 'some' && !current.chatIds.includes(candidate.chatId)) throw new Error('Archive access changed before delivery.');
          const receipt = await transport.sendDocument(responseChatId, {
            filename: document.filename,
            mimeType: document.mimeType,
            buffer: document.buffer
          }, { idempotencyKey: key });
          delivered = { key, messageId: receipt.messageId };
        } catch (error) {
          failures.push(`${candidate.title} (${format.toUpperCase()})`);
          logger.warn({ err: error, flowSessionId: snapshot.id, chatId: candidate.chatId, format },
            'Chat archive flow could not export or send a selected archive');
          continue;
        }
        // A persistence failure leaves the prompt locked for recovery. The
        // identical transport idempotency key covers the send-to-commit window.
        await recordDelivery(delivered.key, delivered.messageId);
      }
    }
  }
  if (wantsLink && chat && choice && pending.actorId && options) {
    const key = archiveDeliveryKey(snapshot.id, chat, 'web', 'full', false);
    if (sentKeys.has(key)) {
      sent += 1;
    } else {
      let receipt: Awaited<ReturnType<TransportAdapter['sendText']>> | undefined;
      try {
        const url = await options.webLink(choice, chat, pending.actorWid, pending.actorId, 'menu');
        if (!url) throw new Error('Archive link is no longer available.');
        receipt = await transport.sendText(responseChatId, url, { idempotencyKey: key });
      } catch {
        failures.push(pending.copy.webLabel ?? 'Chatarchive');
      }
      if (receipt) await recordDelivery(key, receipt.messageId);
    }
  }
  const summary = failures.length === 0
    ? archiveSentSummary(pending, pending.selfService ? selectedOutputs : selected ? [selected] : [], sent)
    : sent > 0
      ? renderTemplate(pending.copy.partial, { sent, failed: failures.length, archives: failures.join(', ') })
      : renderTemplate(pending.copy.failed, { archives: failures.join(', ') });
  await transport.sendText(responseChatId, summary, { idempotencyKey: `chatarchive:${snapshot.id}:summary` });
  if (sent && pending.searchShortcut) await selectedArchiveNotice(services, snapshot);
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
      content: contentValue(snapshot.state)?.content ?? 'full',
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

function archiveDeliveryKey(sessionId: string, chatId: string, output: string, variant: 'full' | 'snippet', legacy: boolean): string {
  if (output === 'web') return `chatarchive:${sessionId}:link:${chatId}`;
  return legacy ? `chatarchive:${sessionId}:${output}:${chatId}` : `chatarchive:${sessionId}:${variant}:${output}:${chatId}`;
}

function archiveSentSummary(pending: PendingArchiveFlow, outputs: string[], count: number): string {
  const format = outputs.map(value => value === 'web' ? 'Chatarchive' : value.toUpperCase()).join(', ');
  return renderTemplate(pending.copy.sent, { count, format });
}

function pendingArchiveFlow(state: FlowState): PendingArchiveFlow | undefined {
  const parsed = pendingArchiveFlowSchema.safeParse(state.data.pending);
  return parsed.success ? parsed.data : undefined;
}
function copyForState(state: FlowState, fallback: ReturnType<typeof archiveFlowCopy>): ReturnType<typeof archiveFlowCopy> {
  const stored = pendingArchiveFlow(state)?.copy;
  return Object.fromEntries(Object.entries(fallback).map(([key, value]) =>
    [key, stored?.[key as keyof typeof stored] ?? value])) as ReturnType<typeof archiveFlowCopy>;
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
  const content = contentValue(state);
  const allowed = new Set(selectedArchiveChatIds(state));
  if (content) return content.chatIds.filter(id => allowed.has(id));
  if (selectedAction(state) !== 'search') {
    return selectedArchiveChatIds(state);
  }
  const selected = selectedStrings(state.data[MATCHES_STEP_ID]);
  const matches = availableMatches(state);
  if (pendingArchiveFlow(state)?.selectOneChat && matches.length === 1) return [matches[0]!.chatId];
  return selected.includes(ALL_MATCHES_ID)
    ? matches.map((match) => match.chatId)
    : selected.filter((chatId) => matches.some((match) => match.chatId === chatId));
}
function singleScope(state: FlowState): string | undefined {
  let scopes = selectedStrings(state.data.scope);
  if (scopes.includes(ALL_SCOPES_ID)) scopes = pendingArchiveFlow(state)?.scopeChoices.map(scope => scope.scopeId) ?? [];
  return scopes.length === 1 && scopes[0] !== CHAT_ARCHIVE_OTHER_SCOPE_ID ? scopes[0] : undefined;
}

function selfServiceWebAvailable(state: FlowState): boolean {
  const chat = selectedArchiveChatIds(state)[0];
  const scope = singleScope(state);
  return Boolean(chat && scope && pendingArchiveFlow(state)?.webChats?.[scope]?.includes(chat));
}

function integrationChoices(state: FlowState, copy: ReturnType<typeof archiveFlowCopy>) {
  const pending = pendingArchiveFlow(state);
  const scope = singleScope(state);
  if (!scope || !pending?.actorId) return [];
  const chats = selectedArchiveChatIds(state);
  const oneGroup = chats.length === 1 && chats[0]!.endsWith('@g.us');
  return [
    ...(oneGroup && pending.webChats?.[scope]?.includes(chats[0]!) ? [{ label: copy.webLabel, value: 'web' }] : []),
    ...(pending.memberScopeOwners?.[scope] || pending.memberScopeIds?.includes(scope) ? [{ label: copy.deliveryLabel, value: 'delivery' }] : []),
    ...(oneGroup && (pending.operatorSendScopes?.includes(scope) ?? pending.operatorSend) ? [{ label: copy.sendLabel, value: 'send' }] : [])
  ];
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
function archiveFlowCopy(t: TranslateFn) {
  return {
    webLabel: t('core.archive.webLabel'),
    deliveryLabel: t('core.archive.deliveryLabel'),
    sendLabel: t('core.archive.sendLabel'),
    onLabel: t('core.archive.onLabel'),
    offLabel: t('core.archive.offLabel'),
    recipientPrompt: t('core.archive.recipientPrompt'),
    unavailable: t('core.archive.unavailable'),
    sendDone: t('core.archive.sendDone'),
    prefOn: t('core.archive.prefOn'),
    prefOff: t('core.archive.prefOff'),
    chooseGroupPrompt: t('core.archive.flow.chooseGroupPrompt'),
    contentPrompt: t('core.archive.flow.contentPrompt'),
    multipleMatches: t('core.archive.flow.multipleMatches'),
    fullCoverage: t('core.archive.flow.fullCoverage'),
    fullOption: t('core.archive.flow.fullOption'),
    snippetOptions: t('core.archive.flow.snippetOptions'),
    refineHelp: t('core.archive.flow.refineHelp'),
    scopePrompt: t('core.archive.flow.scopePrompt'),
    chatsPrompt: t('core.archive.flow.chatsPrompt'),
    actionPrompt: t('core.archive.flow.actionPrompt'),
    downloadLabel: t('core.archive.flow.actionDownload'),
    searchLabel: t('core.archive.flow.actionSearch'),
    queryPrompt: t('core.archive.flow.queryPrompt'),
    matchesPrompt: t('core.archive.flow.matchesPrompt'),
    matchOption: t('core.archive.flow.matchOption'),
    formatPrompt: t('core.archive.flow.formatPrompt'),
    privateDeliveryPrompt: t('core.archive.flow.privateDeliveryPrompt'),
    privateDeliveryChoiceConfirm: t('core.archive.flow.privateDeliveryChoiceConfirm'),
    privateDeliveryConfirm: t('core.archive.flow.privateDeliveryConfirm'),
    privateDeliveryYes: t('core.archive.flow.privateDeliveryYes'),
    privateDeliveryNo: t('core.archive.flow.privateDeliveryNo'),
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

function contentValue(state: FlowState): z.infer<typeof contentValueSchema> | undefined {
  const result = contentValueSchema.safeParse(state.data[CONTENT_STEP_ID]);
  return result.success ? result.data : undefined;
}
function effectiveSearch(state: FlowState): z.infer<typeof searchValueSchema> | undefined {
  return contentValue(state)?.search ?? searchValue(state);
}
function availableMatches(state: FlowState): z.infer<typeof searchValueSchema>['matches'] {
  const allowed = new Set(selectedArchiveChatIds(state));
  return (searchValue(state)?.matches ?? []).filter(match => allowed.has(match.chatId));
}
function snippetAvailable(state: FlowState): boolean {
  const selected = selectedOutputChatIds(state);
  const search = effectiveSearch(state);
  const matches = search?.matches.filter(match => selected.includes(match.chatId)) ?? [];
  return Boolean(search?.snapshotAt) && matches.length > 0 && matches.every(match => match.count === 1)
    && matches.some(match => !match.coversFullConversation);
}
async function searchArchives(
  services: ChatArchiveFlowServices, pending: PendingArchiveFlow, chatIds: string[], query: string
): Promise<z.infer<typeof searchValueSchema>> {
  const snapshotAt = new Date();
  const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
  const readable = await services.access.readableChatsForActor(pending.actorWid, policy);
  const authorized = chatIds.filter(id => readable.kind === 'all' || readable.chatIds.includes(id));
  if (!query.trim() || !authorized.length) return { query, snapshotAt: snapshotAt.toISOString(), matches: [] };
  const allowed = new Set(authorized);
  const counts = await services.archive.messageCountsByChat({ query, chatIds: authorized, snapshotAt });
  const matches: z.infer<typeof searchValueSchema>['matches'] = [];
  for (const match of counts.filter(match => allowed.has(match.chatId) && match.count > 0)) {
    if (match.count === 1) {
      const selection = await services.archive.searchSnippetSelection({ chatId: match.chatId, query, snapshotAt });
      if (selection.matchCount > 0) matches.push({ chatId: match.chatId, count: selection.matchCount,
        coversFullConversation: selection.coversFullConversation });
    } else matches.push({ chatId: match.chatId, count: match.count });
  }
  return { query, snapshotAt: snapshotAt.toISOString(), matches };
}
