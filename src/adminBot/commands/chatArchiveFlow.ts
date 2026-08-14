import { FlowSessionStatus } from '@prisma/client';
import { z } from 'zod';
import type { AuditLogger } from '../../platform/audit/auditLog';
import type {
  ChatArchiveExportFormat,
  ChatArchiveExportService
} from '../../platform/chatArchive';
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

export const CHAT_ARCHIVE_FLOW_TYPE = 'core.chatarchive.download.v1';
const SCOPE_STEP_ID = 'scope';
const ARCHIVES_STEP_ID = 'archives';
const FORMAT_STEP_ID = 'format';
const FORMAT_PROMPT_PURPOSE = `flow.${CHAT_ARCHIVE_FLOW_TYPE}.${FORMAT_STEP_ID}`;
const MAX_ARCHIVES_PER_DOWNLOAD = 10;
export const CHAT_ARCHIVE_OTHER_SCOPE_ID = 'core.chatarchive.scope.other';

const archiveCandidateSchema = z.object({
  chatId: z.string().trim().min(1),
  label: z.string().trim().min(1)
}).strict();

const scopeChoiceSchema = z.object({
  scopeId: z.string().trim().min(1),
  label: z.string().trim().min(1),
  chatIds: z.array(z.string().trim().min(1)).min(1)
}).strict();

const flowCopySchema = z.object({
  scopePrompt: z.string().trim().min(1),
  archivesPrompt: z.string().trim().min(1),
  formatPrompt: z.string().trim().min(1),
  htmlLabel: z.string().trim().min(1),
  pdfLabel: z.string().trim().min(1),
  invalidSelection: z.string().trim().min(1),
  sent: z.string().trim().min(1),
  partial: z.string().trim().min(1),
  failed: z.string().trim().min(1)
}).strict();

const pendingArchiveFlowSchema = z.object({
  version: z.literal(1),
  actorWid: z.string().trim().min(1),
  mode: z.enum(['browse', 'search']),
  candidates: z.array(archiveCandidateSchema).min(1),
  scopeChoices: z.array(scopeChoiceSchema).min(1),
  copy: flowCopySchema
}).strict();

type PendingArchiveFlow = z.infer<typeof pendingArchiveFlowSchema>;

export interface ChatArchiveFlowCandidate {
  chatId: string;
  label: string;
}

export interface ChatArchiveFlowScopeChoice {
  scopeId: string;
  label: string;
  chatIds: string[];
}

export interface ChatArchiveFlowServices {
  flowEngine: FlowEngine;
  exporter: ChatArchiveExportService;
  runtimeConfig: RuntimeConfigService;
  config: AppConfig;
  audit?: AuditLogger | undefined;
}

export interface StartChatArchiveFlowInput {
  context: CommandContext;
  mode: 'browse' | 'search';
  candidates: ChatArchiveFlowCandidate[];
  scopeChoices: ChatArchiveFlowScopeChoice[];
  initialPreface: string;
}

const registeredCompletionHandlers = new WeakSet<FlowEngine>();

export function registerChatArchiveFlow(services: ChatArchiveFlowServices): void {
  services.flowEngine.register(chatArchiveFlowDefinition(defaultCoreT));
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
  const { context } = input;
  const actor = context.actor;
  if (!actor) {
    throw new Error('Chat archive flow requires an authoritative message actor.');
  }
  const pending = pendingArchiveFlowSchema.parse({
    version: 1,
    actorWid: actor.wid,
    mode: input.mode,
    candidates: input.candidates,
    scopeChoices: input.scopeChoices,
    copy: archiveFlowCopy(context.t, input.mode)
  });
  const initialScopeId = input.scopeChoices.length === 1
    ? input.scopeChoices[0]!.scopeId
    : undefined;
  const startStepId = initialScopeId ? ARCHIVES_STEP_ID : SCOPE_STEP_ID;
  const startOptions = {
    definition: chatArchiveFlowDefinition(defaultCoreT),
    startStepId,
    initialPromptTranslator: context.t,
    initialPromptPreface: input.initialPreface,
    initialData: {
      pending,
      ...(initialScopeId ? { [SCOPE_STEP_ID]: [initialScopeId] } : {})
    },
    ...(initialScopeId && initialScopeId !== CHAT_ARCHIVE_OTHER_SCOPE_ID
      ? { scopeId: initialScopeId }
      : {})
  };

  if (context.message.context === 'group') {
    await services.flowEngine.startPrivateContinuation({
      ...startOptions,
      originMessage: context.message,
      recipientWid: requireStableIdentityAddress(actor).deliveryChatId
    });
    return {
      handled: true,
      text: context.t('core.archive.flow.startedPrivate')
    };
  }

  await services.flowEngine.startFlowForIdentity({
    ...startOptions,
    actorIdentityId: actor.identityAddress.identityId,
    externalIdempotencyKey: `chatarchive:${input.mode}:${actor.identityAddress.identityId}:${context.message.id}`,
    origin: {
      chatId: context.message.chatId,
      context: context.message.context
    }
  });
  return { handled: true, response: { kind: 'none' } };
}

export function chatArchiveFlowDefinition(t: TranslateFn): FlowDefinition {
  const fallbackCopy = archiveFlowCopy(t, 'browse');
  return {
    flowType: CHAT_ARCHIVE_FLOW_TYPE,
    t,
    initialStepId: SCOPE_STEP_ID,
    context: 'private',
    timeoutMinutes: 15,
    completionReply: false,
    steps: {
      [SCOPE_STEP_ID]: {
        id: SCOPE_STEP_ID,
        kind: 'choice',
        prompt: fallbackCopy.scopePrompt,
        promptForState: (state) => pendingArchiveFlow(state)?.copy.scopePrompt ?? fallbackCopy.scopePrompt,
        optionsForState: (state) => (pendingArchiveFlow(state)?.scopeChoices ?? []).map((scope) => ({
          label: scope.label,
          value: scope.scopeId
        })),
        minSelections: 1,
        maxSelections: 1,
        nextStepId: ARCHIVES_STEP_ID,
        privateOnly: true
      },
      [ARCHIVES_STEP_ID]: {
        id: ARCHIVES_STEP_ID,
        kind: 'choice',
        prompt: fallbackCopy.archivesPrompt,
        promptForState: (state) => pendingArchiveFlow(state)?.copy.archivesPrompt ?? fallbackCopy.archivesPrompt,
        optionsForState: (state) => archiveCandidatesForState(state).map((archive) => ({
          label: archive.label,
          value: archive.chatId
        })),
        minSelections: 1,
        maxSelectionsForState: (state) => Math.min(
          MAX_ARCHIVES_PER_DOWNLOAD,
          Math.max(1, archiveCandidatesForState(state).length)
        ),
        nextStepId: FORMAT_STEP_ID,
        privateOnly: true
      },
      [FORMAT_STEP_ID]: {
        id: FORMAT_STEP_ID,
        kind: 'choice',
        prompt: fallbackCopy.formatPrompt,
        promptForState: (state) => pendingArchiveFlow(state)?.copy.formatPrompt ?? fallbackCopy.formatPrompt,
        optionsForState: (state) => {
          const copy = pendingArchiveFlow(state)?.copy ?? fallbackCopy;
          return [
            { label: copy.pdfLabel, value: 'pdf' },
            { label: copy.htmlLabel, value: 'html' }
          ];
        },
        minSelections: 1,
        maxSelections: 1,
        privateOnly: true
      }
    }
  };
}

async function completeChatArchiveFlow(
  lock: FlowPromptLock,
  transport: TransportAdapter,
  services: ChatArchiveFlowServices
): Promise<boolean> {
  if (!await services.flowEngine.getLockedPromptLock(lock.flowPromptId)) {
    return false;
  }
  if (!lock.flowSessionId) {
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
  const format = selectedFormat(snapshot.state);
  const selectedChatIds = selectedStrings(snapshot.state.data[ARCHIVES_STEP_ID]);
  const selectedScopeId = selectedStrings(snapshot.state.data[SCOPE_STEP_ID])[0];
  const allowedChatIds = pending && selectedScopeId
    ? new Set(pending.scopeChoices.find((scope) => scope.scopeId === selectedScopeId)?.chatIds ?? [])
    : new Set<string>();
  const selectedCandidates = pending
    ? uniqueStrings(selectedChatIds)
      .filter((chatId) => allowedChatIds.has(chatId))
      .map((chatId) => pending.candidates.find((candidate) => candidate.chatId === chatId))
      .filter((candidate): candidate is PendingArchiveFlow['candidates'][number] => Boolean(candidate))
    : [];
  const responseChatId = snapshot.conversationChatId ?? snapshot.chatId;

  if (!pending || !format || selectedCandidates.length === 0) {
    const text = pending?.copy.invalidSelection ?? defaultCoreT('core.archive.flow.invalidSelection');
    await transport.sendText(responseChatId, text, {
      idempotencyKey: `chatarchive:${snapshot.id}:invalid`
    });
    await services.flowEngine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }

  const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
  const failures: string[] = [];
  let sent = 0;
  for (const candidate of selectedCandidates) {
    let document: Awaited<ReturnType<ChatArchiveExportService['exportChat']>>;
    try {
      document = await services.exporter.exportChat({
        actorWid: pending.actorWid,
        chatId: candidate.chatId,
        policy,
        format
      });
    } catch (error) {
      failures.push(candidate.label);
      logger.warn({
        error,
        flowSessionId: snapshot.id,
        chatId: candidate.chatId,
        format
      }, 'Chat archive flow could not export a selected archive');
      continue;
    }
    await transport.sendDocument(responseChatId, {
      filename: document.filename,
      mimeType: document.mimeType,
      buffer: document.buffer
    }, {
      idempotencyKey: `chatarchive:${snapshot.id}:${format}:${candidate.chatId}`
    });
    sent += 1;
  }

  const summary = failures.length === 0
    ? renderTemplate(pending.copy.sent, { count: sent, format: format.toUpperCase() })
    : sent > 0
      ? renderTemplate(pending.copy.partial, {
          sent,
          failed: failures.length,
          archives: failures.join(', ')
        })
      : renderTemplate(pending.copy.failed, { archives: failures.join(', ') });
  await transport.sendText(responseChatId, summary, {
    idempotencyKey: `chatarchive:${snapshot.id}:summary`
  });
  await services.audit?.record({
    actorIdentityId: snapshot.identityId,
    ...(selectedScopeId && selectedScopeId !== CHAT_ARCHIVE_OTHER_SCOPE_ID
      ? { scopeId: selectedScopeId }
      : {}),
    action: 'chat.archive.download.complete',
    targetJson: {
      chatIds: selectedCandidates.map((candidate) => candidate.chatId),
      format
    },
    metadataJson: {
      mode: pending.mode,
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

function archiveCandidatesForState(state: FlowState): PendingArchiveFlow['candidates'] {
  const pending = pendingArchiveFlow(state);
  if (!pending) {
    return [];
  }
  const selectedScopeId = selectedStrings(state.data[SCOPE_STEP_ID])[0]
    ?? (pending.scopeChoices.length === 1 ? pending.scopeChoices[0]!.scopeId : undefined);
  if (!selectedScopeId) {
    return [];
  }
  const chatIds = new Set(
    pending.scopeChoices.find((scope) => scope.scopeId === selectedScopeId)?.chatIds ?? []
  );
  return pending.candidates.filter((candidate) => chatIds.has(candidate.chatId));
}

function selectedFormat(state: FlowState): Extract<ChatArchiveExportFormat, 'pdf' | 'html'> | undefined {
  const [value] = selectedStrings(state.data[FORMAT_STEP_ID]);
  return value === 'pdf' || value === 'html' ? value : undefined;
}

function selectedStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((candidate): candidate is string => typeof candidate === 'string' && Boolean(candidate.trim()))
    : [];
}

function archiveFlowCopy(t: TranslateFn, mode: 'browse' | 'search'): PendingArchiveFlow['copy'] {
  return {
    scopePrompt: t('core.archive.flow.scopePrompt'),
    archivesPrompt: t(mode === 'search'
      ? 'core.archive.flow.searchArchivesPrompt'
      : 'core.archive.flow.archivesPrompt', {
      max: MAX_ARCHIVES_PER_DOWNLOAD
    }),
    formatPrompt: t('core.archive.flow.formatPrompt'),
    htmlLabel: t('core.archive.flow.formatHtml'),
    pdfLabel: t('core.archive.flow.formatPdf'),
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
    if (value instanceof Date) {
      return value.toISOString();
    }
    return value === null || value === undefined ? '' : String(value);
  });
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
