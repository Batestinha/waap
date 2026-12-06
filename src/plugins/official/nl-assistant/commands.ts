import { discoverAssistantCommands } from '../../../platform/nlAssistant/discoveryCache';
import { discoverAssistantTools, type AssistantToolRegistry } from '../../../platform/nlAssistant/tools';
import { z } from 'zod';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import { groupPluginCommand, parseBoolean, parseUserReference, requireOfficialCommandRuntime, requireScopeId } from '../shared';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import { requireStableIdentityAddress } from '../../../platform/identity/messageActor';
import {
  assistantErrorModelUsage,
  assistantQuotaConfigSchema,
  ASSISTANT_MODEL_PROVIDERS,
  ASSISTANT_SCOPE_REASONING_MODES,
  buildAssistantContext,
  createCoreAssistantTools,
  coreAssistantWebSearchOptions,
  createAssistantModelFromSettings,
  PrismaAssistantAccountRouteStore,
  parseAssistantConfig,
  type AssistantConfig,
  type AssistantModel,
  type AssistantQuotaConfig,
  type AssistantQuotaStore,
  type AssistantToolContext
} from '../../../platform/nlAssistant';
import {
  registerAssistantToolApprovalPromptHandler,
  type PendingAssistantToolExecution
} from './execution';
import { summarizeOfficialPluginConfig } from './contextSummaries';
import { ASSISTANT_TASK_APPROVAL_PURPOSE, assistantTaskCheckDelayMs, assistantTaskQuotedMessageId, assistantTaskResultChat, recordAssistantTaskReply, registerAssistantTaskApproval, runConfirmedAssistant, taskContinuation } from './taskWorkflow';
import { executeAssistantToolCall } from './execution';
import { assistantMessages } from './messages';
import { established, isMove, localTerm, type LearningMode } from '../../../platform/nlAssistant/personality';
import { renderAssistantReplyChart } from '../../../platform/nlAssistant/replyChart';
import { assistantClarifyReplyText } from '../../../platform/nlAssistant/clarifyOptions';
import {
  AssistantReplyDeliveryError, assistantReplyDeliveryActions, sendAssistantReplyDelivery,
  type AssistantReplyDeliveryInput, type AssistantReplyDeliveryTransport
} from '../../../platform/nlAssistant/replyMedia';
import type { TransportAdapter } from '../../../platform/transport/transportTypes';
import type { TranslateFn } from '../../../platform/i18n';
import { assistantReplyAudience, personalizeReply } from './personality';
import { assistantPrivateChatContext, renderAssistantAcknowledgement } from './service';
import type { TemplateMessageMentions } from '../../../platform/templates/conditionalTemplate';
import { logger } from '../../../platform/logging/logger';
import { PrismaAuditLogger, type AuditLogger } from '../../../platform/audit/auditLog';
import { assistantErrorDetails, measureAssistantStage } from '../../../platform/nlAssistant/diagnostics';

const pluginId = 'official.nl-assistant';

export interface AssistantCommandOptions {
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  now?: (() => Date) | undefined;
  /** Receives one model-usage record per task worker pass. */
  audit?: AuditLogger | undefined;
}

/**
 * The interaction audit is written when a request becomes a task, before any worker pass calls a model, so each
 * pass records the accounts, models and tokens it used. A pass that called nothing records nothing.
 */
export async function recordAssistantTaskPassUsage(input: {
  audit: AuditLogger;
  model: AssistantModel | undefined;
  error?: unknown;
  outcome: string;
  workflowId: string;
  pending: { actorIdentityId: string; scopeId: string; chatSurface: string; invocation: string; message: { id: string } };
}): Promise<void> {
  const usage = input.model?.usageSummary?.() ?? assistantErrorModelUsage(input.error);
  if (!usage) return;
  await input.audit.record({
    action: 'assistant.task.model',
    actorIdentityId: input.pending.actorIdentityId,
    scopeId: input.pending.scopeId,
    targetJson: { workflowId: input.workflowId, inputMessageId: input.pending.message.id },
    metadataJson: { outcome: input.outcome, chatSurface: input.pending.chatSurface, invocation: input.pending.invocation, model: usage }
  }).catch((error: unknown) => logger.warn({ errorName: error instanceof Error ? error.name : 'unknown', workflowId: input.workflowId },
    'Assistant task usage audit failed'));
}

export function registerAssistantCommands(
  context: PluginCommandContext,
  options: AssistantCommandOptions = {}
): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;
  registerAssistantTaskApproval(context.flowEngine, async (run, sender) => {
    // A task waiting on an operation backs off between checks. Watchdog and
    // recovery wakes before then only re-queue it, without rebuilding context.
    const wait = assistantTaskCheckDelayMs(run);
    if (wait > 0) {
      await context.flowEngine?.enqueueWorkflowRun?.(run.id, wait);
      return;
    }
    const pending = taskContinuation(run).pending;
    pending.message.timestamp = new Date(pending.message.timestamp);
    const { toolContext, registry } = await discoverForPending(context, runtime, pending);
    const stopProgress = scheduleAssistantPreparationProgress(context.flowEngine, run, sender,
      () => renderAssistantAcknowledgement(toolContext.assistantConfig, toolContext.translate, {
        message: pending.message, actor: toolContext.actor, scopeId: pending.scopeId,
        chatSurface: pending.chatSurface, invocation: pending.invocation,
        runtime: { templateMentions: context }
      }),
      toolContext.assistantConfig.acknowledgement.enabled
        ? toolContext.assistantConfig.acknowledgement.delaySeconds : -1);
    const execute = async (call: import('../../../platform/nlAssistant').AssistantToolCall, activeContext = toolContext, approvedWorkflow = false) => {
      const execution = await executeAssistantToolCall({ call, approvedWorkflow,
        config: toolContext.assistantConfig, plane: pending.plane, invocation: pending.invocation,
        chatSurface: pending.chatSurface, threadRole: pending.threadRole, message: pending.message,
        actor: toolContext.actor, scopeId: pending.scopeId, groupId: pending.groupId, groupWid: pending.groupWid,
        managementMode: pending.managementMode, toolContext: activeContext,
        runtime: { flowEngine: context.flowEngine, ephemeralStore: runtime.ephemeralStore, toolRegistry: registry }
      });
      const tool = registry.get(call.name);
      if (tool && execution.pluginActions.length) {
        if (!context.executeAssistantToolPluginActions) throw new Error('Task plugin action executor is unavailable');
        await context.executeAssistantToolPluginActions({ tool, actorIdentityId: pending.actorIdentityId,
          scopeId: pending.scopeId, groupId: pending.groupId, groupWid: pending.groupWid, managementMode: pending.managementMode,
          sourceMessage: pending.message, actions: execution.pluginActions });
      }
      return execution.result;
    };
    let result: Awaited<ReturnType<typeof runConfirmedAssistant>>;
    let model: AssistantModel | undefined;
    const recordPassUsage = (outcome: string, error?: unknown) => recordAssistantTaskPassUsage({
      audit: options.audit ?? new PrismaAuditLogger(), model, error, outcome, workflowId: run.id, pending
    });
    try {
      model = options.model ?? await createAssistantModelFromSettings(toolContext.assistantConfig, context.config, { scopeId: run.state.principal.scopeId });
      result = await runConfirmedAssistant({ run, workerPass: true, question: run.state.request,
        context: toolContext.context, config: toolContext.assistantConfig, toolContext, registry,
        tools: registry.list().map((tool) => tool.descriptor),
        model,
        executeTool: (call) => execute(call), executeApproved: (call, activeContext) => execute(call, activeContext, true),
        deliverOutcome: async (text, idempotencyKey) => {
          const privateChat = await assistantTaskResultChat(context.flowEngine, run.id);
          const sent = await measureAssistantStage('delivery', { workflowId: run.id }, () =>
            sender.sendText(privateChat ?? pending.chatId, text, { idempotencyKey,
              ...(privateChat ? {} : { quotedMessageId: assistantTaskQuotedMessageId(run, pending.message.id) }) }));
          if (sent.messageId) await rememberAssistantTaskResponse(context, pending, text, sent.messageId);
          return sent.messageId;
        }
      });
    } catch (error) {
      await recordPassUsage('failed', error);
      const engine = context.flowEngine;
      if (!engine) throw error;
      const store = engine.workflowRuns;
      const claimed = await store.claim(run.id);
      if (!claimed) throw error;
      try {
        const continuation = taskContinuation(claimed);
        // A failed older attempt must not consume a newly accepted answer's
        // retry budget or replace a terminal result after releasing its lease.
        if (continuation.pending.message.id !== pending.message.id ||
          ['completed', 'cancelled', 'blocked', 'failed', 'awaiting_input'].includes(claimed.status)) return;
        continuation.failureCount = (continuation.failureCount ?? 0) + 1;
        logger.warn({ error: assistantErrorDetails(error), workflowId: run.id,
          inputMessageId: pending.message.id, attempt: continuation.failureCount,
          retryScheduled: continuation.failureCount < 3 }, 'Assistant workflow preparation failed');
        claimed.state.continuation = JSON.parse(JSON.stringify(continuation));
        if (!await store.save(claimed)) throw error;
        if (continuation.failureCount < 3) {
          await engine.enqueueWorkflowRun?.(run.id, 5000 * 2 ** (continuation.failureCount - 1));
        } else {
          await engine.cancelPromptBySubject({ purpose: ASSISTANT_TASK_APPROVAL_PURPOSE, subjectId: run.id, includeLocked: true });
          const failureText = toolContext.translate?.('official.nl-assistant.failed') ?? assistantMessages['official.nl-assistant.failed']!;
          const sent = await sender.sendText(pending.chatId, failureText, { idempotencyKey: `${run.id}:failure:${pending.message.id}` });
          if (sent.messageId) {
            continuation.replyMessageIds = [...new Set([...(continuation.replyMessageIds ?? []), sent.messageId])].slice(-100);
            claimed.state.continuation = JSON.parse(JSON.stringify(continuation));
          }
          claimed.status = 'awaiting_input';
          if (!await store.save(claimed)) throw error;
          if (sent.messageId) await rememberAssistantTaskResponse(context, pending, failureText, sent.messageId);
        }
      } finally {
        await store.release(claimed);
      }
      return;
    } finally {
      await stopProgress();
    }
    if (result.text) {
      const store = context.assistantPersonality;
      // A personal guided task answers where its conversation went; any other task answers where it was asked.
      const resultChatId = await assistantTaskResultChat(context.flowEngine, run.id) ?? pending.chatId;
      const audience = resultChatId === pending.chatId ? assistantReplyAudience({ ...pending, context: pending.message.context }) : undefined;
      const reply = audience && toolContext.context.caller.permission.allowed && toolContext.assistantConfig.enabled
        ? await personalizeReply({ store, botIdentityId: pending.botIdentityId, scopeId: pending.scopeId, audience,
          humour: toolContext.context.learnedPersonality?.humour, question: pending.message.body, locale: toolContext.context.responseLocale?.locale, result, config: toolContext.assistantConfig, model })
        : { text: result.text };
      // A question answered here as text keeps the likely answers the model offered (several questions each with theirs).
      const replyText = assistantClarifyReplyText(reply.text, result);
      const deliveryKey = `${run.id}:response:${run.revision}`;
      const sent = await measureAssistantStage('delivery', { workflowId: run.id }, () =>
        sender.sendText(resultChatId, replyText, { idempotencyKey: deliveryKey }));
      if (sent.messageId) {
        await recordAssistantTaskReply(context.flowEngine, run.id, sent.messageId);
        await rememberAssistantTaskResponse(context, pending, replyText, sent.messageId);
        const deliveredChat = sent.deliveryChatId ?? sent.privateDeliveryFallback?.chatId ?? sent.remoteChatId ?? resultChatId;
        if (result.kind === 'final' && deliveredChat === resultChatId) {
          const visual = await renderAssistantReplyChart(result.chart, toolContext.context.replyStyle, pending.message.body,
            toolContext.context.responseLocale?.locale);
          if (visual) await sender.sendMedia(resultChatId, visual, {
            idempotencyKey: deliveryKey + ':chart', quotedMessageId: sent.messageId, requiredRemoteChatId: resultChatId
          }).catch(error => logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Could not deliver assistant comparison chart'));
        }
        if (result.kind === 'final' && result.delivery && deliveredChat === resultChatId) {
          await deliverAssistantReplyNatively(sender, {
            delivery: result.delivery, chatId: resultChatId, mediaChatId: pending.chatId, answeredMessageId: pending.message.id,
            quotedMessageId: pending.message.replyTo?.messageId, source: context.assistantReplyMedia, idempotencyKey: deliveryKey + ':native'
          }, toolContext.translate);
        }
        const address = deliveredChat === pending.groupWid && pending.botIdentityId && store?.address(pending.scopeId, deliveredChat, pending.botIdentityId);
        if (store && address && 'ticket' in reply && reply.ticket) {
          await store.sent(address, reply.ticket, sent.messageId, reply.text).catch(error =>
            logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Could not record assistant personality reply'));
        }
      }
    }
    await recordPassUsage(result.kind);
  }, {
    revisionNotice: async (run) => {
      const locale = await context.i18n.resolveScopeLocale(run.state.principal.scopeId).catch(() => undefined);
      const t = locale ? context.i18n.translator(locale.locale, locale.languagePackScopes) : undefined;
      return t?.('official.nl-assistant.task.revising') ?? assistantMessages['official.nl-assistant.task.revising'];
    }
  });
  registerAssistantToolApprovalPromptHandler({
    flowEngine: context.flowEngine,
    ephemeralStore: runtime.ephemeralStore,
    toolRegistry: (toolContext) => discoverAssistantTools({
      principal: toolContext, plugins: context.assistantTools ?? [],
      core: createCoreAssistantTools({
        ...coreAssistantWebSearchOptions(toolContext.assistantConfig),
        ...(context.assistantSelfActivity ? { selfActivity: context.assistantSelfActivity } : {})
      }),
      allowCommandExecution: toolContext.assistantConfig.allowCommandExecution,
      translate: toolContext.translate
    }),
    createToolContext: async (pending) => (await discoverForPending(context, runtime, pending)).toolContext,
    ...(context.executeAssistantToolPluginActions
      ? {
          executePluginActions: async ({ tool, pending, actions, signal }) =>
            context.executeAssistantToolPluginActions?.({
              tool,
              actorIdentityId: pending.actorIdentityId,
              scopeId: pending.scopeId,
              ...(pending.groupId ? { groupId: pending.groupId } : {}),
              ...(pending.groupWid ? { groupWid: pending.groupWid } : {}),
              ...(pending.managementMode ? { managementMode: pending.managementMode } : {}),
              sourceMessage: pending.message,
              actions,
              ...(signal ? { signal } : {})
            })
        }
      : {})
  });

  router.register('assistant', 'status', groupPluginCommand(pluginId, {
    mutation: 'none',
    auditAction: 'assistant.status',
    help: assistantCommandHelp('status', '/assistant status')
  }), async (ctx) => {
    const config = parseAssistantConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: ctx.t('official.nl-assistant.status', statusPlaceholders(config, await accountOrderSummary())), messageSlot: { key: 'official.nl-assistant.status' }
    };
  });

  router.register('assistant', 'on', groupPluginCommand(pluginId, {
    auditAction: 'assistant.enabled',
    help: assistantCommandHelp('on', '/assistant on')
  }), async (ctx) => {
    await runtime.setConfig(requireScopeId(ctx), { enabled: true });
    return { handled: true, text: ctx.t('official.nl-assistant.enabled'), messageSlot: { key: 'official.nl-assistant.enabled' } };
  });

  router.register('assistant', 'off', groupPluginCommand(pluginId, {
    auditAction: 'assistant.disabled',
    help: assistantCommandHelp('off', '/assistant off')
  }), async (ctx) => {
    await runtime.setConfig(requireScopeId(ctx), { enabled: false });
    return { handled: true, text: ctx.t('official.nl-assistant.disabled'), messageSlot: { key: 'official.nl-assistant.disabled' } };
  });

  router.register('assistant', 'config', groupPluginCommand(pluginId, {
    auditAction: 'assistant.config',
    help: assistantCommandHelp('config', '/assistant config [key=value ...]')
  }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    if (ctx.command.args.length === 0) {
      const config = parseAssistantConfig(await runtime.configFor(scopeId));
      return { handled: true, text: formatAssistantConfig(config) };
    }
    const current = parseAssistantConfig(await runtime.configFor(scopeId));
    const patch = configPatch(ctx.command.args, current);
    if (!patch) {
      return { handled: true, text: ctx.t('official.nl-assistant.usageConfig'), messageSlot: { key: 'official.nl-assistant.usageConfig' } };
    }
    await runtime.setConfig(scopeId, patch);
    return { handled: true, text: ctx.t('official.nl-assistant.updated'), messageSlot: { key: 'official.nl-assistant.updated' } };
  });

  router.register('assistant', 'personality', groupPluginCommand(pluginId, {
    auditAction: 'assistant.personality.manage',
    assistant: { executable: false, optOutReason: 'Scope administrators control learning consent.' },
    help: assistantCommandHelp('personality', '/assistant personality [review|active|pause|forget confirm]')
  }), async ctx => {
    const store = context.assistantPersonality;
    const scopeId = requireScopeId(ctx);
    const address = ctx.message.context === 'group' && ctx.groupWid === ctx.message.chatId
      ? store?.address(scopeId, ctx.groupWid) : undefined;
    const t = ctx.t;
    if (!store || !address) return { handled: true, text: t('official.nl-assistant.personality.unavailable') };
    const args = ctx.command.args.join(' ').trim().toLowerCase();
    const modes: Record<string, LearningMode | 'FORGET'> = { review: 'REVIEW', active: 'ACTIVE', pause: 'PAUSED', 'forget confirm': 'FORGET' };
    if (args && args !== 'status') {
      if (!Object.hasOwn(modes, args)) return { handled: true, text: t('official.nl-assistant.personality.usage') };
      const allowed = ctx.actor && await context.explainPermission?.({
        actorIdentityId: requireStableIdentityAddress(ctx.actor).identityId, action: 'plugin.configure', pluginId, scopeId
      });
      if (!allowed?.allowed) return { handled: true, text: t('official.nl-assistant.personality.scopePermission') };
      if (!await store.configure(address, modes[args]!)) return { handled: true, text: t('official.nl-assistant.personality.unavailable') };
    }
    const room = await store.groupProfile(address);
    const lines = [t(`official.nl-assistant.personality.mode.${room?.mode ?? 'OFF'}`)];
    for (const p of room?.summary.slice(0, 12) ?? []) {
      const term = localTerm(p.practice);
      const name = isMove(p.practice) ? t('official.nl-assistant.personality.move.' + p.practice)
        : term ? t('official.nl-assistant.personality.term', term) : undefined;
      if (name) lines.push(t('official.nl-assistant.personality.evidence', { name, people: p.people, days: p.days, score: p.score,
        state: t('official.nl-assistant.personality.' + (established(p) ? 'established' : 'candidate')) }));
    }
    return { handled: true, text: lines.join('\n') };
  });

  router.register('assistant', 'quota', groupPluginCommand(pluginId, {
    auditAction: 'assistant.quota',
    help: assistantCommandHelp('quota', '/assistant quota @person daily=20 monthly=500 | /assistant quota @person clear')
  }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    if (!ctx.actor) {
      throw new Error('Assistant quota commands require an authoritative message actor.');
    }
    const actorIdentityId = requireStableIdentityAddress(ctx.actor).identityId;
    const target = parseUserReference(ctx);
    if (!target.userWid) {
      const config = parseAssistantConfig(await runtime.configFor(scopeId, actorIdentityId));
      return { handled: true, text: formatAssistantQuota(config.quota) };
    }
    const targetIdentityId = await resolveTargetIdentityId(context, target.userWid);

    const args = ctx.command.args.slice(target.consumedArgs);
    if (args.length === 0) {
      return { handled: true, text: ctx.t('official.nl-assistant.usageQuota'), messageSlot: { key: 'official.nl-assistant.usageQuota' } };
    }

    if (args.length === 1 && args[0] === 'clear') {
      if (!runtime.unsetIdentityConfig) {
        throw new Error('Official plugin identity config mutation is unavailable.');
      }
      const result = await runtime.unsetIdentityConfig(scopeId, targetIdentityId, 'quota', actorIdentityId);
      if (result.kind === 'invalid-config') {
        return { handled: true, text: ctx.t('official.nl-assistant.invalidQuotaConfig', { reason: result.reason }), messageSlot: { key: 'official.nl-assistant.invalidQuotaConfig' } };
      }
      const changed = result.kind === 'updated';
      return {
        handled: true,
        text: changed
          ? ctx.t('official.nl-assistant.quotaCleared')
          : ctx.t('official.nl-assistant.quotaNoOverride'),
        pluginActions: changed ? [quotaConfigAudit('clear', target.userWid)] : []
      };
    }

    if (!runtime.configureIdentity) {
      throw new Error('Official plugin identity config mutation is unavailable.');
    }
    const current = parseAssistantConfig(await runtime.configFor(scopeId, targetIdentityId));
    const quota = quotaPatch(args, current.quota);
    if (!quota) {
      return { handled: true, text: ctx.t('official.nl-assistant.usageQuota'), messageSlot: { key: 'official.nl-assistant.usageQuota' } };
    }
    const result = await runtime.configureIdentity(scopeId, targetIdentityId, { quota }, actorIdentityId);
    if (result.kind === 'invalid-config') {
      return { handled: true, text: ctx.t('official.nl-assistant.invalidQuotaConfig', { reason: result.reason }), messageSlot: { key: 'official.nl-assistant.invalidQuotaConfig' } };
    }
    return {
      handled: true,
      text: ctx.t('official.nl-assistant.quotaUpdated'), messageSlot: { key: 'official.nl-assistant.quotaUpdated' },
      pluginActions: [quotaConfigAudit('set', target.userWid, quota)]
    };
  });

}

export async function rememberAssistantTaskResponse(context: Pick<PluginCommandContext, 'rememberAssistantQuoteThreadMessage' | 'getCurrentBotWid'>,
  pending: PendingAssistantToolExecution, text: string, messageId: string): Promise<void> {
  if (!context.rememberAssistantQuoteThreadMessage) return;
  const botWid = await context.getCurrentBotWid?.() ?? '';
  await context.rememberAssistantQuoteThreadMessage({ scopeId: pending.scopeId, role: 'assistant',
    text, source: 'assistant.workflow', storeText: true, invocation: pending.invocation, chatSurface: pending.chatSurface,
    message: { id: messageId, chatId: pending.chatId, fromMe: true, timestamp: new Date(), authorWid: botWid, senderWid: botWid,
      body: text, type: 'chat', replyTo: { messageId: pending.message.id }, hasMedia: false, links: [], mentions: [],
      context: pending.message.context } });
}

const TASK_PROGRESS_NOTICE_SECONDS = 8;
const TASK_PREPARATION_TOOL = /^(assistant\.actions\.|assistant\.commands\.|assistant\.task\.propose$|command\.execute$)/;

export function scheduleAssistantPreparationProgress(
  engine: NonNullable<PluginCommandContext['flowEngine']>,
  run: Parameters<Parameters<typeof registerAssistantTaskApproval>[1]>[0],
  sender: Parameters<Parameters<typeof registerAssistantTaskApproval>[1]>[1],
  text: string | (() => Promise<{ text: string; mentions?: TemplateMessageMentions | undefined }>),
  delaySeconds = 10,
  mentions?: TemplateMessageMentions | undefined
): () => Promise<void> {
  if (run.status !== 'preparing' || delaySeconds < 0) return async () => undefined;
  const continuation = taskContinuation(run);
  const startedAt = Date.parse(continuation.preparationStartedAt ?? '');
  const elapsed = Number.isFinite(startedAt) ? Date.now() - startedAt : 0;
  // Once the model has started preparing a task (rather than answering), say so
  // early; a plain answer keeps the configured delay.
  // A correction typed on the proposal was already acknowledged when it was saved.
  const correctingProposal = continuation.userInputs?.at(-1)?.messageId.startsWith('prompt:') ?? false;
  const preparingTask = !correctingProposal && continuation.history.some((entry) => entry.turn.kind === 'tool_calls'
    && entry.turn.calls.some((call) => TASK_PREPARATION_TOOL.test(call.name)));
  const noticeDelayMs = (preparingTask ? Math.min(delaySeconds, TASK_PROGRESS_NOTICE_SECONDS) : delaySeconds) * 1000;
  let progressTask: Promise<void> | undefined;
  const timer = setTimeout(() => {
    progressTask = (async () => {
      const current = await engine.workflowRuns.get(run.id);
      if (current?.status !== 'preparing') return;
      const rendered = typeof text === 'string' ? { text, mentions } : await text();
      if (!rendered.text) return;
      // Once a group task's conversation has moved to private, its progress follows it there.
      const conversation = taskContinuation(current).conversation;
      const privately = conversation ? await engine.commandConversations.movedToPrivate(conversation) : false;
      await sender.sendText(privately ? conversation!.requesterChatId : continuation.pending.chatId, rendered.text, {
        idempotencyKey: `${run.id}:acknowledgement${continuation.pending.message.id === run.state.sourceKey ? '' : `:${continuation.pending.message.id}`}`,
        ...(privately ? {} : { quotedMessageId: assistantTaskQuotedMessageId(run, continuation.pending.message.id), ...rendered.mentions })
      });
    })().catch((error) => logger.warn({ error, workflowId: run.id, messageId: run.state.sourceKey }, 'Unable to send assistant preparation update'));
  }, Math.max(0, noticeDelayMs - elapsed));
  return async () => { clearTimeout(timer); await progressTask; };
}

function assistantCommandHelp(
  command: 'status' | 'on' | 'off' | 'config' | 'quota' | 'personality',
  usage: string
) {
  return {
    familyKey: 'official.nl-assistant.help.family',
    featureId: 'assistant',
    topicId: 'manage-assistant',
    titleKey: `official.nl-assistant.help.command.${command}.title`,
    descriptionKey: `official.nl-assistant.help.command.${command}.description`,
    usage,
    exampleKeys: [`official.nl-assistant.help.command.${command}.example`],
    aliases: command === 'on'
      ? ['enable']
      : command === 'off'
        ? ['disable']
        : [],
    keywords: ['assistant', command]
  };
}

/** Labels only, in preference order; status must still answer if the database is unavailable. */
async function accountOrderSummary(): Promise<string> {
  try {
    const accounts = await new PrismaAssistantAccountRouteStore().listActive();
    return accounts.map((account) => account.label).join(' > ') || 'none';
  } catch {
    return 'unknown';
  }
}

function statusPlaceholders(config: AssistantConfig, accounts: string): Record<string, string> {
  return {
    enabled: String(config.enabled),
    respondToMentions: String(config.respondToMentions),
    requireConfirmation: String(config.requireConfirmation),
    allowCommandExecution: String(config.allowCommandExecution),
    provider: config.model.provider,
    accounts
  };
}

async function discoverForPending(
  context: PluginCommandContext,
  runtime: ReturnType<typeof requireOfficialCommandRuntime>,
  pending: PendingAssistantToolExecution
): Promise<{ toolContext: AssistantToolContext; registry: AssistantToolRegistry }> {
  if (!context.resolveStableIdentityById) {
    throw new Error('Authoritative identity resolution is unavailable for assistant approval recovery.');
  }
  const actorIdentityAddress = await context.resolveStableIdentityById(pending.actorIdentityId);
  const actor = { wid: actorIdentityAddress.canonicalWid, identityAddress: actorIdentityAddress, fromMe: pending.message.fromMe };
  const config = parseAssistantConfig(await runtime.configFor(pending.scopeId, pending.actorIdentityId));
  const permissionAction = pending.plane === 'platform_admin' ? 'ops.read' : 'assistant.allowed';
  const permission = await context.explainPermission?.({
    actorIdentityId: pending.actorIdentityId,
    action: permissionAction,
    scopeId: pending.scopeId,
    ...(pending.plane === 'managed_group' ? { pluginId } : {}),
    ...(pending.groupId ? { groupId: pending.groupId } : {}),
    ...(pending.groupWid ? { groupWid: pending.groupWid } : {}),
    ...(pending.plane === 'managed_group' ? {
      requiresCurrentManagedGroupMembership: true,
      currentManagedGroupMembershipMode: 'effective_scope' as const
    } : {}),
    ...(pending.plane === 'managed_group' && config.access.allowScopeMemberMentions ? { allowCurrentManagedGroupMember: true } : {})
  }) ?? {
    allowed: false,
    reasons: [`Permission explanation is unavailable for ${permissionAction}.`]
  };
  const groupWid = pending.groupWid ?? (pending.plane === 'managed_group' ? pending.message.chatId : undefined);
  const botCapabilities = pending.plane === 'managed_group' && groupWid && context.botCapabilitiesFor
    ? await context.botCapabilitiesFor(groupWid).catch(() => undefined)
    : undefined;
  const commandInventory = await discoverAssistantCommands({
    message: pending.message,
    loadCommands: () => context.commandInventory?.() ?? context.router.listCommands(),
    plane: pending.plane,
    actorIdentityId: pending.actorIdentityId,
    scopeId: pending.scopeId,
    ...(pending.groupId ? { groupId: pending.groupId } : {}),
    ...(pending.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    ...(context.catalog ? { catalog: context.catalog } : {}),
    botCapabilities,
    ...(context.preflightCommand ? { preflight: (body: string) => context.preflightCommand!({
      body, actor, message: pending.message, scopeId: pending.scopeId
    }, { includePreview: false }) } : {}),
    ...(context.explainPermission ? { explainPermission: context.explainPermission } : {})
  });
  const responseLocale = await context.i18n.resolveScopeLocale(pending.scopeId).catch(() => undefined);
  const translate = responseLocale
    ? context.i18n.translator(responseLocale.locale, responseLocale.languagePackScopes)
    : undefined;
  const registry = await discoverAssistantTools({
    principal: { actor, scopeId: pending.scopeId, groupId: pending.groupId, groupWid,
      catalog: context.catalog, explainPermission: context.explainPermission },
    plugins: config.enabled && permission.allowed ? context.assistantTools ?? [] : [],
    core: config.enabled && permission.allowed ? createCoreAssistantTools({
      ...coreAssistantWebSearchOptions(config),
      ...(context.assistantSelfActivity ? { selfActivity: context.assistantSelfActivity } : {})
    }) : [],
    allowCommandExecution: config.allowCommandExecution, translate
  });
  const audience = config.enabled && permission.allowed && assistantReplyAudience({ ...pending, context: pending.message.context });
  const presentation = audience ? await context.assistantPersonality?.replyPresentation(pending.scopeId, pending.botIdentityId, audience,
    pending.message.body, pending.conversationContext?.conversation) : undefined;
  const assistantContext = await buildAssistantContext({
    ...presentation,
    plane: pending.plane,
    scopeId: pending.scopeId,
    ...(pending.groupId ? { groupId: pending.groupId } : {}),
    ...(pending.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    ...(pending.managementMode ? { managementMode: pending.managementMode } : {}),
    actorWid: actorIdentityAddress.canonicalWid,
    assistantConfig: config,
    permission,
    ...(context.catalog ? { catalog: context.catalog } : {}),
    botCapabilities,
    commandInventory,
    message: pending.message,
    botIdentityId: pending.botIdentityId,
    ...(pending.conversationContext?.conversation ? { conversation: pending.conversationContext.conversation } : {}),
    ...((config.ambientContext.enabled || assistantPrivateChatContext(pending.chatSurface)) && pending.conversationContext?.ambientConversation
      ? { ambientConversation: pending.conversationContext.ambientConversation } : {}),
    ...(pending.conversationContext?.quotedMessage ? { quotedMessage: pending.conversationContext.quotedMessage } : {}),
    ...(responseLocale ? { responseLocale } : {}),
    tools: registry.list().map((tool) => tool.descriptor),
    ...(pending.plane === 'platform_admin' && context.assistantPlatformContext
      ? { platform: await context.assistantPlatformContext() }
      : {}),
    ...(translate ? { translatePluginMessage: (key) => translate(key) } : {}),
    summarizePluginConfig: summarizeOfficialPluginConfig
  });

  return { registry, toolContext: {
    appConfig: context.config,
    assistantConfig: config,
    plane: pending.plane,
    invocation: pending.invocation,
    chatSurface: pending.chatSurface,
    threadRole: pending.threadRole,
    message: pending.message,
    actor,
    scopeId: pending.scopeId,
    ...(pending.groupId ? { groupId: pending.groupId } : {}),
    ...(groupWid ? { groupWid } : {}),
    ...(pending.managementMode ? { managementMode: pending.managementMode } : {}),
    context: assistantContext,
    ...(translate ? { translate } : {}),
    ...(context.catalog ? { catalog: context.catalog } : {}),
    commandInventory: context.commandInventory,
    ...(botCapabilities ? { botCapabilities } : {}),
    ...(runtime.mediaStore ? { mediaStore: runtime.mediaStore } : {}),
    flowEngine: context.flowEngine,
    ephemeralStore: runtime.ephemeralStore,
    ...(permission.allowed && context.executeCommand ? { executeCommand: context.executeCommand } : {}),
    ...(permission.allowed && context.preflightCommand ? { preflightCommand: context.preflightCommand } : {}),
    ...(context.explainPermission ? { explainPermission: context.explainPermission } : {}),
    ...(context.assistantPlatformContext ? { assistantPlatformContext: context.assistantPlatformContext } : {})
  } };
}

async function resolveTargetIdentityId(context: PluginCommandContext, targetWid: string): Promise<string> {
  if (!context.resolveIdentityAddress) {
    throw new Error('Authoritative identity resolution is unavailable for assistant quota configuration.');
  }
  const target = await context.resolveIdentityAddress(targetWid);
  const identityId = target.identityId?.trim();
  if (!identityId) {
    throw new Error(`Authoritative identity is unavailable for ${targetWid}.`);
  }
  return identityId;
}

function formatAssistantConfig(config: AssistantConfig): string {
  return [
    `enabled=${config.enabled}`,
    `respondToMentions=${config.respondToMentions}`,
    `requireConfirmation=${config.requireConfirmation}`,
    `allowCommandExecution=${config.allowCommandExecution}`,
    `access.allowScopeMemberMentions=${config.access.allowScopeMemberMentions}`,
    `model.provider=${config.model.provider}`,
    `model.reasoningEffort=${config.model.reasoningEffort}`,
    `model.turnTimeoutSeconds=${config.model.turnTimeoutSeconds}`,
    `acknowledgement.enabled=${config.acknowledgement.enabled}`,
    `acknowledgement.delaySeconds=${config.acknowledgement.delaySeconds}`,
    `acknowledgement.text=${config.acknowledgement.text || 'localized default'}`,
    `acknowledgement.additionalTexts=${config.acknowledgement.texts.length}`,
    `failure.text=${config.failure.text || 'localized default'}`,
    `maxQuestionLength=${config.maxQuestionLength}`,
    `quota.enabled=${config.quota.enabled}`,
    `quota.mode=${config.quota.mode}`,
    `quota.accountDailyLimit=${config.quota.accountDailyLimit}`,
    `quota.accountMonthlyLimit=${config.quota.accountMonthlyLimit}`,
    `quota.scopeDailyLimit=${config.quota.scopeDailyLimit ?? 'disabled'}`,
    `audit.storeQuestionText=${config.audit.storeQuestionText}`,
    `web.enabled=${config.web.enabled}`,
    `web.maxResults=${config.web.maxResults}`,
    `web.maxSearchesPerRun=${config.web.maxSearchesPerRun}`
  ].join('\n');
}

function configPatch(args: string[], current: AssistantConfig): Record<string, unknown> | undefined {
  const patch: Record<string, unknown> = {};
  let modelPatch: Record<string, unknown> | undefined;
  let acknowledgementPatch: Record<string, unknown> | undefined;
  let failurePatch: Record<string, unknown> | undefined;
  let accessPatch: Record<string, unknown> | undefined;
  let auditPatch: Record<string, unknown> | undefined;
  let quotaConfigPatch: Record<string, unknown> | undefined;
  let webPatch: Record<string, unknown> | undefined;

  for (const arg of args) {
    const separator = arg.indexOf('=');
    if (separator <= 0) {
      return undefined;
    }
    const key = arg.slice(0, separator);
    const value = arg.slice(separator + 1);
    switch (key) {
      case 'enabled':
      case 'respondToMentions':
      case 'requireConfirmation':
      case 'allowCommandExecution': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch[key] = parsed;
        break;
      }
      case 'model.provider':
        if (!ASSISTANT_MODEL_PROVIDERS.includes(value as typeof ASSISTANT_MODEL_PROVIDERS[number])) {
          return undefined;
        }
        modelPatch = { ...(modelPatch ?? {}), provider: value };
        break;
      case 'model.reasoningEffort':
        if (!ASSISTANT_SCOPE_REASONING_MODES.some(mode => mode === value)) {
          return undefined;
        }
        modelPatch = { ...(modelPatch ?? {}), reasoningEffort: value };
        break;
      case 'model.turnTimeoutSeconds': {
        const seconds = Number(value);
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > 180) return undefined;
        modelPatch = { ...(modelPatch ?? {}), turnTimeoutSeconds: seconds };
        break;
      }
      case 'acknowledgement.enabled': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        acknowledgementPatch = { ...(acknowledgementPatch ?? {}), enabled: parsed };
        break;
      }
      case 'acknowledgement.text':
        acknowledgementPatch = { ...(acknowledgementPatch ?? {}), text: value, texts: [] };
        break;
      case 'acknowledgement.delaySeconds': {
        const seconds = Number(value);
        if (!Number.isInteger(seconds) || seconds < 0 || seconds > 120) return undefined;
        acknowledgementPatch = { ...(acknowledgementPatch ?? {}), delaySeconds: seconds };
        break;
      }
      case 'failure.text':
        failurePatch = { ...(failurePatch ?? {}), text: value };
        break;
      case 'access.allowScopeMemberMentions': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        accessPatch = { ...(accessPatch ?? {}), allowScopeMemberMentions: parsed };
        break;
      }
      case 'maxQuestionLength': {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          return undefined;
        }
        patch.maxQuestionLength = parsed;
        break;
      }
      case 'maxWorkflowTurns': {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 128) return undefined;
        patch.maxWorkflowTurns = parsed;
        break;
      }
      case 'quota.enabled': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), enabled: parsed };
        break;
      }
      case 'quota.mode':
        if (!['enforce', 'audit'].includes(value)) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), mode: value };
        break;
      case 'quota.accountDailyLimit': {
        const parsed = parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), accountDailyLimit: parsed };
        break;
      }
      case 'quota.accountMonthlyLimit': {
        const parsed = parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), accountMonthlyLimit: parsed };
        break;
      }
      case 'quota.scopeDailyLimit': {
        const parsed = value === 'none' || value === 'disabled'
          ? null
          : parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), scopeDailyLimit: parsed };
        break;
      }
      case 'audit.storeQuestionText': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        auditPatch = { ...(auditPatch ?? {}), storeQuestionText: parsed };
        break;
      }
      case 'web.enabled': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) return undefined;
        webPatch = { ...(webPatch ?? {}), enabled: parsed };
        break;
      }
      case 'web.maxResults': {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) return undefined;
        webPatch = { ...(webPatch ?? {}), maxResults: parsed };
        break;
      }
      case 'web.maxSearchesPerRun': {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 4) return undefined;
        webPatch = { ...(webPatch ?? {}), maxSearchesPerRun: parsed };
        break;
      }
      default:
        return undefined;
    }
  }

  if (modelPatch) {
    patch.model = { ...current.model, ...modelPatch };
  }
  if (acknowledgementPatch) {
    patch.acknowledgement = { ...current.acknowledgement, ...acknowledgementPatch };
  }
  if (failurePatch) {
    patch.failure = { ...current.failure, ...failurePatch };
  }
  if (accessPatch) {
    patch.access = { ...current.access, ...accessPatch };
  }
  if (auditPatch) {
    patch.audit = { ...current.audit, ...auditPatch };
  }
  if (quotaConfigPatch) {
    patch.quota = assistantQuotaConfigSchema.parse({ ...current.quota, ...quotaConfigPatch });
  }
  if (webPatch) {
    patch.web = { ...current.web, ...webPatch };
  }
  return patch;
}

const quotaCommandPatchSchema = z.object({
  enabled: z.boolean().optional(),
  mode: z.enum(['enforce', 'audit']).optional(),
  accountDailyLimit: z.number().int().min(0).max(1_000_000).optional(),
  accountMonthlyLimit: z.number().int().min(0).max(10_000_000).optional(),
  scopeDailyLimit: z.number().int().min(0).max(1_000_000).nullable().optional()
}).strict().refine((value) => Object.keys(value).length > 0);

function quotaPatch(args: string[], current: AssistantQuotaConfig): AssistantQuotaConfig | undefined {
  const patch: Record<string, unknown> = {};
  for (const arg of args) {
    const separator = arg.indexOf('=');
    if (separator <= 0) {
      return undefined;
    }
    const key = arg.slice(0, separator);
    const value = arg.slice(separator + 1);
    switch (key) {
      case 'enabled': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch.enabled = parsed;
        break;
      }
      case 'mode':
        patch.mode = value;
        break;
      case 'daily':
      case 'accountDaily': {
        const parsed = parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch.accountDailyLimit = parsed;
        break;
      }
      case 'monthly':
      case 'accountMonthly': {
        const parsed = parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch.accountMonthlyLimit = parsed;
        break;
      }
      case 'scopeDaily': {
        const parsed = value === 'none' || value === 'disabled'
          ? null
          : parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch.scopeDailyLimit = parsed;
        break;
      }
      default:
        return undefined;
    }
  }

  const parsed = quotaCommandPatchSchema.safeParse(patch);
  if (!parsed.success) {
    return undefined;
  }
  return assistantQuotaConfigSchema.parse({ ...current, ...parsed.data });
}

function parseNonNegativeInteger(input: string): number | undefined {
  const value = Number(input);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function formatAssistantQuota(quota: AssistantQuotaConfig): string {
  return [
    `quota.enabled=${quota.enabled}`,
    `quota.mode=${quota.mode}`,
    `quota.accountDailyLimit=${quota.accountDailyLimit}`,
    `quota.accountMonthlyLimit=${quota.accountMonthlyLimit}`,
    `quota.scopeDailyLimit=${quota.scopeDailyLimit ?? 'disabled'}`
  ].join('\n');
}

function quotaConfigAudit(operation: 'set' | 'clear', targetWid: string, quota?: AssistantQuotaConfig | undefined): PluginAction {
  return {
    type: 'audit.record',
    action: 'assistant.quota.config.changed',
    targetJson: {
      pluginId,
      targetWid
    },
    metadataJson: {
      operation,
      ...(quota ? { quota } : {})
    }
  };
}

/** A queued pass sends its reply's native message after the text; if it cannot, it says so instead of leaving the text wrong. */
async function deliverAssistantReplyNatively(
  sender: AssistantReplyDeliveryTransport & Pick<TransportAdapter, 'sendText'>, input: AssistantReplyDeliveryInput,
  translate: TranslateFn | undefined): Promise<void> {
  try {
    await sendAssistantReplyDelivery(sender, await assistantReplyDeliveryActions(input));
  } catch (error) {
    logger.warn({ errorName: error instanceof Error ? error.name : 'unknown', reason: error instanceof AssistantReplyDeliveryError ? error.reason : undefined,
      kind: input.delivery.kind }, 'Could not deliver the assistant reply\'s native message');
    const text = translate?.('official.nl-assistant.delivery.failed') ?? assistantMessages['official.nl-assistant.delivery.failed']!;
    await sender.sendText(input.chatId, text, { idempotencyKey: input.idempotencyKey + ':failed' }).catch(() => undefined);
  }
}
