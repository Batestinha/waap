import { combineResolvedTemplate, type TemplateMessageMentions } from '../../../../packages/plugin-sdk/src/templates';
import { runtimeProfileForScope } from '../../governance/units/unitResolver';
import { settingAlreadyInEffect, settingPatch } from './groupSettingsInEffect';
import { randomUUID } from 'node:crypto';
import { CommandConversationService, commandConversationExecution } from '../../../adminBot/router/commandConversation';
import { I18nService } from '../../i18n';
import { prisma } from '../../db/prisma';
import { OutboxDeliveryClass, type ManagementMode } from '@prisma/client';
import type { AuditLogger } from '../../audit/auditLog';
import type { BotJobQueue } from '../../jobs/queue';
import { enqueueJob, enqueuePluginJob, JOB_PRIORITIES } from '../../jobs/queue';
import { paceRefusal } from '../../transport/paceRefusal';
import { actionIntentTarget, type ActionIntents } from './actionIntents';
import { serializeScheduledEvent, type OutboxService } from '../../outbox/outboxService';
import { botSendOriginForPlugin, currentBotSendOrigin, withBotSendOrigin, type BotSendOrigin } from '../../delivery/sendOrigin';
import {
  requiredQuotePolicy,
  type GroupCapabilities,
  type NormalizedMessage,
  type OutboundSendResult,
  type PrivateDeliveryFallback,
  type QuotePolicy,
  type TransportAdapter
} from '../../transport/transportTypes';
import { dismantleCommunity, dismantleManagedGroup, type DismantleManagedGroupResult } from '../../governance/groups/groupLifecycle';
import { dismantleJoinRefusalActive } from '../../governance/groups/dismantleJoinRefusal';
import type { GroupManager } from '../../governance/groups/groupManager';
import type {
  IdentityAddressService,
  StableIdentityAddressResolution
} from '../../identity/identityAddressService';
import {
  isPrivateAddressUnavailableTransportError,
  isTransportCommunitySubgroupCandidateCreationError
} from '../../transport/transportErrors';
import type { PluginManifest } from '../manifest';
import type { GroupHistoryArchiveCoverage } from '../../transport/groupHistoryBundle';
import type { PluginGroupDismantleSource } from '../types';
import { isAssistantCancellation, throwIfAborted } from '../../nlAssistant/cancellation';
import {
  isDangerousPluginActionType,
  isKnownPluginAction,
  type PluginAction
} from './pluginActionTypes';
import {
  formatGroupFallbackMentionText,
  normalizeGroupFallbackMentionWids,
  textDocumentGroupFallbackKey
} from './groupFallbackFormatting';
import { reconcileAndLinkRequiredCommunitySubgroupCreator } from './requiredCommunitySubgroupCreator';

const ASSISTANT_PLUGIN_ID = 'official.nl-assistant';

type MessageSendAction = Extract<
  PluginAction,
  { type: 'message.sendText' | 'message.sendPoll' | 'message.sendScheduledEvent' | 'message.sendDocument' | 'message.sendMedia' | 'message.sendSticker' | 'message.sendStickerPack' | 'message.sendContacts' | 'message.sendTextAndDocument' }
>;

export interface PluginActionExecutorDeps {
  canApprove?: (scopeId: string, chatId: string) => Promise<boolean>;
  coversGroup: (scopeId: string, groupId?: string, groupWid?: string) => Promise<boolean>;
  /** The group's settings as last synced from WhatsApp (groupSettingsInEffect.ts); identical writes are skipped. */
  knownGroupSettings?: {
    read(groupWid: string): Promise<import('./groupSettingsInEffect').KnownGroupSettings | undefined>;
    record(groupWid: string, patch: Partial<Omit<import('./groupSettingsInEffect').KnownGroupSettings, 'observedAt'>>): Promise<void>;
  } | undefined;
  /** Send-time check of an automatic history delivery planned by `pluginId`. */
  authorizeArrivalArchive?: ((pluginId: string, scopeId: string, sourceChatId: string, recipientWid: string) => Promise<boolean>) | undefined;
  transport: TransportAdapter;
  queue: BotJobQueue;
  /**
   * 12-09: the latest instruction per target (actionIntents.ts), so a deferred action never replays after a later one
   * that undid it. Without it nothing that could be superseded is deferred.
   */
  actionIntents?: { store: ActionIntents; accountId: string } | undefined;
  audit: AuditLogger;
  /** Core API 0.3.24: records moderation standings requested by `member.*` actions. */
  /** Core API 0.3.36: records access restrictions requested by `access.*` actions. */
  accessRestrictions?: Pick<import('../../governance/access/accessRestrictionService').AccessRestrictionService, 'restrict' | 'release'> | undefined;
  /** Core API 0.3.77: where `permission.suspend` / `permission.restore` are recorded. */
  permissionSuspensions?: Pick<import('../../governance/permissions/permissionSuspensionService').PermissionSuspensionService, 'suspend' | 'restore'> | undefined;
  outbox?: OutboxService | undefined;
  groups: Pick<GroupManager, 'attach' | 'registerLinkedCommunityChild' | 'setGroupSubject'>;
  identityAddresses: Pick<
    IdentityAddressService,
    | 'resolveStableIdentity'
    | 'resolveStableIdentityById'
    | 'resolveGroupParticipantEvidenceByIdentityId'
    | 'correlateGroupParticipantEvidence'
  >;
  dismantleManagedGroup?: ((input: {
    scopeId: string;
    chatId: string;
    source: PluginGroupDismantleSource;
  }) => Promise<DismantleManagedGroupResult>) | undefined;
  dismantleCommunity?: ((input: {
    scopeId: string;
    chatId: string;
    source: PluginGroupDismantleSource;
  }) => Promise<DismantleManagedGroupResult>) | undefined;
  afterGroupDismantle?: ((result: DismantleManagedGroupResult, source: PluginGroupDismantleSource) => Promise<void>) | undefined;
  afterMessageSend?: ((input: {
    pluginId: string;
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    managementMode?: ManagementMode | undefined;
    action: MessageSendAction;
    result: OutboundSendResult;
    sourceMessage?: NormalizedMessage | undefined;
  }) => Promise<void>) | undefined;
}

export interface ExecutePluginActionInput {
  pluginId: string;
  manifest: PluginManifest;
  scopeId: string;
  actorIdentityId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: ManagementMode | undefined;
  deliveryClass?: OutboxDeliveryClass | undefined;
  action: PluginAction;
  sourceMessage?: NormalizedMessage | undefined;
  /**
   * The member message a delegated (assistant-run) command answers. Its sourceMessage carries
   * a synthetic id WhatsApp never saw, so quotes and send origins use this one instead.
   */
  sourceMessageId?: string | undefined;
  signal?: AbortSignal | undefined;
  /**
   * What happens to an action the pace refuses (nothing was done): 'defer' (default) queues it as a
   * plugin.deferredAction job; 'throw' rethrows the refusal, for that job's own replay, which the job
   * processor then delays.
   */
  paceRefusal?: 'defer' | 'throw' | undefined;
  /** A deferred action's replay: its intent, which must still be the latest for its target. */
  deferredIntent?: string | undefined;
}

type ActionAuditStatus = 'executed' | 'rejected' | 'failed' | 'deferred';

/**
 * User 12-09: "currently actions are just lost if the quota is exceeded". An action the account's pace (or WhatsApp's
 * rate limit) refused before anything was done waits in the bot's job queue and runs when the pace allows it. Only
 * actions that do the same thing whenever they run, and whose result no later action needs: not creations, dismantles,
 * history deliveries, invite revocations, standings or queued plugin work. Batch-aborting actions keep failing so their
 * batch stops as before.
 */
const DEFERRABLE_ACTION_TYPES: ReadonlySet<string> = new Set([
  'group.addParticipant', 'group.approveMembershipRequest', 'group.rejectMembershipRequest', 'group.removeParticipant',
  'group.promoteParticipant', 'group.demoteParticipant', 'group.setMemberTag', 'group.setSubject', 'group.setDescription',
  'group.setPicture', 'group.deletePicture', 'group.lockInfo', 'group.unlockInfo', 'group.lockMessages', 'group.unlockMessages',
  'group.setAddMembersAdminsOnly', 'group.setDisappearingMessages', 'group.setHistoryShareMode', 'group.setInviteLinkAdminsOnly',
  'group.setMembershipApprovalMode', 'group.setReportToAdminMode', 'community.setGroupCreateEveryoneAllowed',
  'community.setMemberAddEveryoneAllowed', 'contact.saveToAddressBook', 'message.delete', 'message.pin', 'message.unpin',
  'message.sendText', 'message.sendPoll', 'message.sendScheduledEvent', 'message.sendMedia', 'message.sendDocument',
  'message.sendSticker', 'message.sendStickerPack', 'message.sendContacts'
]);

const DEFERRED_ACTION_JITTER_MS = 3_000;

type IdentityAddressedExecutePluginActionInput = ExecutePluginActionInput & {
  recipientResolution?: PluginActionRecipientResolutionAudit | undefined;
};

interface PluginActionRecipientResolutionAudit {
  originalChatId: string;
  resolvedChatId: string;
  canonicalWid: string;
  identityId: string;
}

interface TextAndDocumentSendResult {
  deliveryChatId: string;
  documentSent: OutboundSendResult;
}

interface PendingTextAndDocumentGroupFallback {
  input: IdentityAddressedExecutePluginActionInput;
  action: Extract<PluginAction, { type: 'message.sendTextAndDocument' }>;
  privateFailureReason: string;
}

interface TextAndDocumentGroupFallbackBucket extends TemplateMessageMentions {
  key: string;
  chatId: string;
  text?: string | undefined;
  file: Extract<PluginAction, { type: 'message.sendTextAndDocument' }>['file'];
  quotePolicy?: QuotePolicy | undefined;
  quotedMessageId?: string | undefined;
  mentionedWids: string[];
  items: PendingTextAndDocumentGroupFallback[];
}

function historyBundleKey(groupWid: string, identityId: string, selectedMessageCount: number): string {
  return JSON.stringify([groupWid, identityId, selectedMessageCount]);
}

/** A native history share WhatsApp confirmed for one member: its record count, or 'native' when the provider chose. */
interface SharedHistoryBundle {
  count: number | 'native';
  archiveCoverage?: GroupHistoryArchiveCoverage | undefined;
}

/**
 * The archive count a fallback file's receipt compares with a share. Archive Courier 0.17.0 counts what a share could
 * carry, by the share's own rules (Core API 0.3.72). Earlier versions give only the file's count (0.14.1 on), which
 * also includes messages no share carries.
 */
function fallbackArchiveCount(metadata: Record<string, unknown> | undefined): unknown {
  return metadata?.nativeHistoryMessageCount ?? metadata?.sendableMessageCount;
}

/**
 * Whether a confirmed share already gave the member the history a fallback file holds: it carried as many messages
 * as the archive count, or every archived message it could when the archive fit in it whole.
 */
function historyBundleCoversArchive(shared: SharedHistoryBundle, archiveCount: unknown): boolean {
  if (shared.count === 'native') return true;
  if (shared.count <= 0) return false;
  if (shared.count === archiveCount) return true;
  const coverage = shared.archiveCoverage;
  // Within capacity, the archive fit in the bundle whole, so the share read all of it.
  return coverage?.leftOut === 0 && typeof archiveCount === 'number' && archiveCount <= coverage.capacity;
}

interface ExecuteKnownActionResult {
  skipReason?: string | undefined;
  /** Recorded with the skip reason. */
  skipDetails?: Record<string, unknown> | undefined;
  deferredGroupFallback?: boolean | undefined;
}

/** Keeps the surrounding cause (a message or a scheduled job) when it belongs to the same plugin. */
function actionSendOrigin(input: {
  pluginId: string;
  sourceMessage?: { id: string } | undefined;
  sourceMessageId?: string | undefined;
}): BotSendOrigin {
  const surrounding = currentBotSendOrigin();
  const inherited = surrounding?.pluginId === input.pluginId ? surrounding : undefined;
  return botSendOriginForPlugin(input.pluginId, {
    triggerMessageId: input.sourceMessageId ?? input.sourceMessage?.id ?? inherited?.triggerMessageId,
    scheduled: inherited?.scheduled
  });
}

/** What happened to one action of a batch (also audited as plugin.action.<status>). */
export type PluginActionOutcome = import('../../../../packages/plugin-sdk/src/actions').PluginActionOutcome;

export class PluginActionExecutor {
  constructor(private readonly deps: PluginActionExecutorDeps) {}

  async execute(input: ExecutePluginActionInput): Promise<void> {
    await withBotSendOrigin(actionSendOrigin(input), async () => {
      const fallbackBatch: PendingTextAndDocumentGroupFallback[] = [];
      await this.executeOne(input, fallbackBatch, await this.sourceGroupCovered(input));
      await this.flushTextAndDocumentGroupFallbacks(fallbackBatch, input.signal);
    });
  }

  /** Runs the actions in order; each one's outcome is returned (and audited) so a caller can tell what failed. */
  async executeMany(input: Omit<ExecutePluginActionInput, 'action'> & { actions: PluginAction[] }): Promise<PluginActionOutcome[]> {
    // Every message these actions send belongs to the plugin, whoever asked for the actions.
    return withBotSendOrigin(actionSendOrigin(input), async () => {
      const fallbackBatch: PendingTextAndDocumentGroupFallback[] = [];
      const outcomes: PluginActionOutcome[] = [];
      const sharedHistoryBundles = new Map<string, SharedHistoryBundle>();
      const covered = input.actions.length > 0 && await this.sourceGroupCovered(input);
      for (const action of input.actions) {
        throwIfAborted(input.signal);
        outcomes.push(await this.executeOne({ ...input, action }, fallbackBatch, covered, sharedHistoryBundles));
      }
      await this.flushTextAndDocumentGroupFallbacks(fallbackBatch, input.signal);
      return outcomes;
    });
  }

  private async executeOne(
    input: ExecutePluginActionInput,
    fallbackBatch: PendingTextAndDocumentGroupFallback[],
    covered: boolean,
    sharedHistoryBundles?: Map<string, SharedHistoryBundle>
  ): Promise<PluginActionOutcome> {
    throwIfAborted(input.signal);
    const type = String((input.action as { type?: unknown }).type ?? '');
    const rejected = (reason: string): PluginActionOutcome => ({ type, status: 'rejected', reason });
    if (!isKnownPluginAction(input.action)) {
      await this.audit(input, 'rejected', 'Unknown plugin action type');
      return rejected('Unknown plugin action type');
    }

    if (!covered && input.action.type !== 'audit.record' && input.action.type !== 'plugin.enqueueJob') {
      const reason = 'The source group is no longer covered by this scope';
      await this.audit(input, 'rejected', reason);
      abortActionBatch(input.action, reason);
      return rejected(reason);
    }

    if (input.action.type === 'group.approveMembershipRequest' && (this.deps.canApprove
        ? !await this.deps.canApprove(input.scopeId, input.action.groupWid)
        : input.managementMode && input.managementMode !== 'MANAGE')) {
      const reason = 'Membership approval requires an explicit management assignment.';
      await this.audit(input, 'rejected', reason);
      return rejected(reason);
    }
    const quotedInput = this.withSourceMessageQuote(input);

    if (isDangerousPluginActionType(quotedInput.action.type)) {
      if (!quotedInput.manifest.dangerousActions.includes(quotedInput.action.type)) {
        const reason = `Dangerous action ${quotedInput.action.type} is not declared in plugin manifest`;
        await this.audit(quotedInput, 'rejected', reason);
        abortActionBatch(quotedInput.action, reason);
        return rejected(reason);
      }

      const capabilityCheck = await this.checkCapabilities(quotedInput).catch((error: unknown) => {
        if (quotedInput.action.type !== 'group.sendHistoryBundle' || isAssistantCancellation(error)) throw error;
        // A failed native lookup leaves the batch's authorized archive files available.
        return { ok: false as const, reason: errorMessage(error) };
      });
      throwIfAborted(input.signal);
      if (!capabilityCheck.ok) {
        await this.audit(quotedInput, 'rejected', capabilityCheck.reason);
        abortActionBatch(quotedInput.action, capabilityCheck.reason);
        return rejected(capabilityCheck.reason);
      }
    }

    try {
      const superseded = await this.claimIntent(quotedInput);
      if (superseded) {
        await this.audit(quotedInput, 'rejected', superseded);
        return rejected(superseded);
      }
      if (this.isGroupMessageSend(quotedInput.action) && !this.isOutboxBackedMessageSend(quotedInput)) {
        const capabilityCheck = await this.checkMessageSendCapabilities(quotedInput.action.chatId);
        throwIfAborted(input.signal);
        if (!capabilityCheck.ok) {
          await this.audit(quotedInput, 'rejected', capabilityCheck.reason);
          abortActionBatch(quotedInput.action, capabilityCheck.reason);
          return rejected(capabilityCheck.reason);
        }
      }

      throwIfAborted(input.signal);
      const resolvedInput = await this.withAuthoritativeIdentityAddress(quotedInput);
      const conversation = commandConversationExecution.getStore();
      if (conversation && resolvedInput.action.type.startsWith('message.send')
        && 'chatId' in resolvedInput.action && !resolvedInput.action.chatId.endsWith('@g.us')) {
        if (conversation.originContext === 'group') {
          await new CommandConversationService().beforePrivateDelivery(conversation, resolvedInput.action.chatId,
            this.deps.transport, await new I18nService({ db: prisma, profileForScope: runtimeProfileForScope(prisma) }).translatorForIdentity(conversation.actorIdentityId, input.scopeId));
        }
        if ('privateDeliveryFallback' in resolvedInput.action) {
          const { privateDeliveryFallback: _removed, ...action } = resolvedInput.action;
          resolvedInput.action = action;
        }
      }
      throwIfAborted(input.signal);
      const settingGroup = 'groupWid' in resolvedInput.action && typeof resolvedInput.action.groupWid === 'string' ? resolvedInput.action.groupWid : undefined;
      const patch = settingGroup ? settingPatch(resolvedInput.action) : undefined;
      if (patch && settingGroup && this.deps.knownGroupSettings) {
        const known = await this.deps.knownGroupSettings.read(settingGroup).catch(() => undefined);
        if (settingAlreadyInEffect(resolvedInput.action, known, new Date())) {
          await this.audit(resolvedInput, 'executed', 'already in effect (skipped)');
          return { type, status: 'executed', reason: 'already in effect' };
        }
      }
      const result = await this.executeKnownAction(resolvedInput, fallbackBatch, sharedHistoryBundles);
      if (result.deferredGroupFallback) {
        return { type, status: 'deferred' };
      }
      if (patch && settingGroup) await this.deps.knownGroupSettings?.record(settingGroup, patch).catch(() => undefined);
      await this.audit(resolvedInput, 'executed', result.skipReason, result.skipDetails);
      throwIfAborted(input.signal);
      return { type, status: 'executed', ...(result.skipReason ? { reason: result.skipReason } : {}) };
    } catch (error) {
      if (isAssistantCancellation(error)) {
        throw error;
      }
      if (error instanceof PluginActionBatchAbortError) {
        throw error;
      }
      const refused = abortsActionBatch(quotedInput.action) ? undefined : paceRefusal(error, Date.now());
      if (refused && input.paceRefusal === 'throw') throw error;
      if (refused && this.deps.queue && DEFERRABLE_ACTION_TYPES.has(type) && !this.isOutboxBackedMessageSend(quotedInput)
        && (this.deps.actionIntents || !this.intentTarget(quotedInput.action))) {
        const deferred = await this.defer(quotedInput, refused).catch(() => undefined);
        if (deferred) return { type, status: 'deferred', reason: deferred };
      }
      const reason = error instanceof Error ? error.message : String(error);
      await this.audit(quotedInput, 'failed', reason);
      if (abortsActionBatch(quotedInput.action)) {
        throw error;
      }
      return { type, status: 'failed', reason };
    }
  }

  private intentTarget(action: PluginAction): string | undefined {
    return actionIntentTarget(action, this.deps.actionIntents?.accountId ?? '');
  }

  /**
   * Marks a new action as the latest for what it sets; a replay that is no longer the latest (a later action changed the
   * same thing: an unlock after a deferred lock, a re-add after a deferred removal) is superseded: returns why.
   */
  private async claimIntent(input: ExecutePluginActionInput): Promise<string | undefined> {
    const intents = this.deps.actionIntents;
    if (!intents || !DEFERRABLE_ACTION_TYPES.has(input.action.type)) return undefined;
    const target = this.intentTarget(input.action);
    if (!target) return undefined;
    if (input.deferredIntent) {
      const latest = await intents.store.latest(target).then((token) => token ?? '', () => undefined);
      if (latest === undefined) return 'Not replayed: could not confirm that no later action changed the same thing.';
      return latest && latest !== input.deferredIntent ? 'Not replayed: a later action changed the same thing.' : undefined;
    }
    await intents.store.mark(target, randomUUID()).catch(() => undefined);
    return undefined;
  }

  /** Queues a refused action to run when the pace allows it; returns the outcome's reason. */
  private async defer(input: ExecutePluginActionInput, refused: { retryAt: number; reason: string }): Promise<string> {
    const now = Date.now();
    const runAt = Math.max(refused.retryAt, now) + Math.floor(Math.random() * DEFERRED_ACTION_JITTER_MS);
    const target = this.intentTarget(input.action);
    const intent = target ? input.deferredIntent ?? randomUUID() : undefined;
    if (target && intent) await this.deps.actionIntents!.store.mark(target, intent);
    await enqueueJob(this.deps.queue, 'plugin.deferredAction', {
      pluginId: input.pluginId,
      scopeId: input.scopeId,
      ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(input.deliveryClass ? { deliveryClass: input.deliveryClass } : {}),
      action: input.action,
      ...(intent ? { intent } : {}),
      deferredAt: new Date(now).toISOString()
    }, {
      delay: runAt - now,
      // One run: the replay rethrows a pace refusal, which the job processor delays without using an attempt.
      attempts: 1,
      priority: JOB_PRIORITIES.maintenance
    });
    const reason = `${refused.reason}; runs at ${new Date(runAt).toISOString()}`;
    await this.audit(input, 'deferred', reason, { runAt: new Date(runAt).toISOString() });
    return reason;
  }

  private withSourceMessageQuote(input: ExecutePluginActionInput): ExecutePluginActionInput {
    const source = input.sourceMessage;
    if (!source || source.context !== 'group') {
      return input;
    }
    const action = input.action;
    if (!this.isQuoteCapableMessageSendAction(action)) {
      return input;
    }

    let quotedAction = action;
    if (quotedAction.chatId === source.chatId) {
      const quotePolicy = requiredActionQuotePolicy(
        quotedAction.quotePolicy, quotedAction.quotedMessageId, source, input.sourceMessageId
      );
      quotedAction = {
        ...quotedAction,
        quotePolicy,
        quotedMessageId: quotePolicy.messageId
      };
    }
    if (
      quotedAction.privateDeliveryFallback &&
      quotedAction.privateDeliveryFallback.chatId === source.chatId
    ) {
      const fallbackQuotePolicy = requiredFallbackQuotePolicy(quotedAction.privateDeliveryFallback, source, input.sourceMessageId);
      quotedAction = {
        ...quotedAction,
        privateDeliveryFallback: {
          ...quotedAction.privateDeliveryFallback,
          quotePolicy: fallbackQuotePolicy,
          quotedMessageId: fallbackQuotePolicy.messageId
        }
      };
    }
    return quotedAction === action ? input : { ...input, action: quotedAction };
  }

  private requireAccessRestrictions(): NonNullable<PluginActionExecutorDeps['accessRestrictions']> {
    if (!this.deps.accessRestrictions) {
      throw new Error('Access restrictions are unavailable in this runtime.');
    }
    return this.deps.accessRestrictions;
  }

  private requirePermissionSuspensions(): NonNullable<PluginActionExecutorDeps['permissionSuspensions']> {
    if (!this.deps.permissionSuspensions) {
      throw new Error('Permission suspensions are unavailable in this runtime.');
    }
    return this.deps.permissionSuspensions;
  }

  private async sourceGroupCovered(input: Pick<ExecutePluginActionInput, 'scopeId' | 'groupId' | 'groupWid'>): Promise<boolean> {
    return (!input.groupId && !input.groupWid) || this.deps.coversGroup(input.scopeId, input.groupId, input.groupWid);
  }

  private async checkMessageSendCapabilities(chatId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!chatId.endsWith('@g.us')) {
      return { ok: true };
    }
    const capabilities = await this.deps.transport.getGroupCapabilities(chatId);
    if (!capabilities.botIsMember) {
      return { ok: false, reason: 'Bot is not a group member' };
    }
    if (!capabilities.canSend) {
      return { ok: false, reason: 'Bot capability missing: canSend' };
    }
    return { ok: true };
  }

  private async checkCapabilities(input: ExecutePluginActionInput): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (input.action.type === 'community.unlinkGroup') {
      const capabilities = await this.deps.transport.getGroupCapabilities(input.action.parentCommunityWid);
      if (!capabilities.botIsAdmin) {
        return { ok: false, reason: 'Bot is not a community admin' };
      }
      return { ok: true };
    }

    if (
      input.action.type === 'community.setGroupCreateEveryoneAllowed'
      || input.action.type === 'community.setMemberAddEveryoneAllowed'
    ) {
      const capabilities = await this.deps.transport.getGroupCapabilities(input.action.communityWid);
      if (!capabilities.botIsAdmin) {
        return { ok: false, reason: 'Bot is not a community admin' };
      }
      return { ok: true };
    }

    if (input.action.type === 'group.create') {
      return { ok: true };
    }

    if (input.action.type === 'community.create') {
      return { ok: true };
    }

    if (input.action.type === 'community.createChildGroup') {
      return { ok: true };
    }

    if (input.action.type === 'chat.delete') {
      return input.action.chatId.endsWith('@g.us')
        ? { ok: true }
        : { ok: false, reason: 'Chat deletion through plugin actions is limited to group chats' };
    }

    if (input.action.type === 'contact.saveToAddressBook') {
      return { ok: true };
    }

    if (input.action.type === 'member.setStanding' || input.action.type === 'member.clearStanding') {
      // Standings change no WhatsApp state; the scope is always the executing plugin's own.
      return { ok: true };
    }

    if (input.action.type === 'access.restrict' || input.action.type === 'access.release') {
      // Restrictions change no WhatsApp state; the host confines them to the plugin's own scope tree.
      return { ok: true };
    }

    if (input.action.type === 'permission.suspend' || input.action.type === 'permission.restore') {
      // Suspensions change no WhatsApp state; the suspension service checks the operator's consent and the target.
      return { ok: true };
    }

    if (input.action.type === 'group.setMemberTag' || input.action.type === 'group.sendHistoryBundle') {
      const capabilities = await this.deps.transport.getGroupCapabilities(input.action.groupWid);
      return capabilities.botIsMember
        ? { ok: true }
        : { ok: false, reason: 'Bot is not a group member' };
    }

    const groupWid = this.actionGroupWid(input.action) ?? input.groupWid;
    if (!groupWid) {
      return { ok: false, reason: `Action ${input.action.type} requires group context` };
    }
    if (this.isGroupDismantleAction(input.action.type)) {
      return { ok: true };
    }
    const capabilities = await this.deps.transport.getGroupCapabilities(groupWid);
    if (!capabilities.botIsAdmin) {
      return { ok: false, reason: 'Bot is not a group admin' };
    }
    const missingCapability = this.missingCapability(input.action.type, capabilities);
    return missingCapability
      ? { ok: false, reason: `Bot capability missing: ${missingCapability}` }
      : { ok: true };
  }

  private missingCapability(actionType: PluginAction['type'], capabilities: GroupCapabilities): string | undefined {
    switch (actionType) {
      case 'message.delete':
      case 'message.pin':
      case 'message.unpin':
        return capabilities.canDeleteMessages ? undefined : 'canDeleteMessages';
      case 'group.addParticipant':
      case 'group.addParticipantsWithHistory':
        return capabilities.canAddMembers ? undefined : 'canAddMembers';
      case 'group.removeParticipant':
        return capabilities.canRemoveMembers ? undefined : 'canRemoveMembers';
      case 'group.promoteParticipant':
      case 'group.demoteParticipant':
        return capabilities.canPromoteDemote ? undefined : 'canPromoteDemote';
      case 'group.lockInfo':
      case 'group.unlockInfo':
        return capabilities.canChangeInfo ? undefined : 'canChangeInfo';
      case 'group.setSubject':
        return capabilities.canChangeInfo && capabilities.canSetSubject ? undefined : 'canSetSubject';
      case 'group.setDescription':
        return capabilities.canChangeInfo && capabilities.canSetDescription ? undefined : 'canSetDescription';
      case 'group.setAddMembersAdminsOnly':
        return capabilities.canAddMembers ? undefined : 'canAddMembers';
      case 'group.setInviteLinkAdminsOnly':
        return capabilities.canManageInvite ? undefined : 'canManageInvite';
      case 'group.setMembershipApprovalMode':
        return capabilities.canApproveMembers ? undefined : 'canApproveMembers';
      case 'group.setPicture':
      case 'group.deletePicture':
        return capabilities.canChangeInfo ? undefined : 'canChangeInfo';
      case 'group.revokeInvite':
        return capabilities.canManageInvite ? undefined : 'canManageInvite';
      case 'group.approveMembershipRequest':
      case 'group.rejectMembershipRequest':
        return capabilities.canApproveMembers ? undefined : 'canApproveMembers';
      default:
        return undefined;
    }
  }

  private isGroupDismantleAction(actionType: PluginAction['type']): boolean {
    return actionType === 'group.dismantle' ||
      actionType === 'community.dismantle';
  }

  private async withAuthoritativeIdentityAddress(
    input: ExecutePluginActionInput
  ): Promise<IdentityAddressedExecutePluginActionInput> {
    const action = input.action;
    if (!this.isPrivateMessageSendAction(action)) {
      return input;
    }
    if (action.chatId.endsWith('@g.us')) {
      return input;
    }

    const recipient = await this.deps.identityAddresses.resolveStableIdentity(action.chatId);
    const requiredRemoteChatId = 'requiredRemoteChatId' in action
      && action.requiredRemoteChatId === action.chatId
      ? recipient.deliveryChatId
      : undefined;
    const resolvedAction = recipient.deliveryChatId === action.chatId
      ? action
      : {
          ...action,
          chatId: recipient.deliveryChatId,
          ...(requiredRemoteChatId ? { requiredRemoteChatId } : {})
        } as PluginAction;
    const recipientResolution = {
      originalChatId: recipient.originalWid,
      resolvedChatId: recipient.deliveryChatId,
      canonicalWid: recipient.canonicalWid,
      identityId: recipient.identityId
    };

    return {
      ...input,
      action: resolvedAction,
      ...(recipientResolution ? { recipientResolution } : {})
    };
  }

  private isPrivateMessageSendAction(action: PluginAction): action is Extract<
    PluginAction,
    { type: 'message.sendText' | 'message.sendPoll' | 'message.sendScheduledEvent' | 'message.sendDocument' | 'message.sendMedia' | 'message.sendSticker' | 'message.sendStickerPack' | 'message.sendContacts' | 'message.sendTextAndDocument' }
  > {
    return action.type === 'message.sendText' ||
      action.type === 'message.sendPoll' ||
      action.type === 'message.sendScheduledEvent' ||
      action.type === 'message.sendDocument' ||
      action.type === 'message.sendMedia' ||
      action.type === 'message.sendSticker' ||
      action.type === 'message.sendStickerPack' ||
      action.type === 'message.sendContacts' ||
      action.type === 'message.sendTextAndDocument';
  }

  private isQuoteCapableMessageSendAction(action: PluginAction): action is Extract<
    PluginAction,
    { type: 'message.sendText' | 'message.sendDocument' | 'message.sendMedia' | 'message.sendSticker' | 'message.sendContacts' | 'message.sendTextAndDocument' }
  > {
    return action.type === 'message.sendText' ||
      action.type === 'message.sendDocument' ||
      action.type === 'message.sendMedia' ||
      action.type === 'message.sendSticker' ||
      action.type === 'message.sendContacts' ||
      action.type === 'message.sendTextAndDocument';
  }

  private async executeKnownAction(
    input: IdentityAddressedExecutePluginActionInput,
    fallbackBatch: PendingTextAndDocumentGroupFallback[],
    sharedHistoryBundles?: Map<string, SharedHistoryBundle>
  ): Promise<ExecuteKnownActionResult> {
    const action = input.action;
    switch (action.type) {
      case 'message.sendText':
        if (action.deliveryCheck && (!this.isOutboxBackedMessageSend(input) || action.privateDeliveryFallback || action.chatId.endsWith('@g.us'))) {
          throw new Error('Checked private messages require a private destination without group fallback.');
        }
        const messageSlot = action.messageSlot?.key
          ? { key: action.messageSlot.key, scopeId: action.messageSlot.scopeId ?? input.scopeId }
          : undefined;
        if (!action.text.trim() && !messageSlot) {
          throw new Error('message.sendText requires non-blank text.');
        }
        if (this.isOutboxBackedMessageSend(input)) {
          const outbox = this.deps.outbox;
          if (!outbox) {
            throw new Error('Outbox-backed message send requested without an outbox service.');
          }
          await outbox.enqueue({
            dedupeKey: action.idempotencyKey
              ? `plugin:${input.pluginId}:${input.scopeId}:${action.idempotencyKey}`
              : `plugin:${input.pluginId}:${input.scopeId}:${randomUUID()}`,
            chatId: action.chatId,
            deliveryClass: input.deliveryClass ?? OutboxDeliveryClass.BACKGROUND,
            payload: {
              kind: 'text',
              ...(action.deliveryCheck ? { deliveryGuard: { pluginId: input.pluginId, scopeId: input.scopeId, input: action.deliveryCheck } } : {}),
              text: action.text,
              ...(messageSlot ? { messageSlot } : {}),
              ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
              ...(action.quotePolicy ? { quotePolicy: action.quotePolicy } : {}),
              ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
            ...(action.mentionedWids?.length ? { mentionedWids: action.mentionedWids } : {}),
            ...(action.inlineMentions ? { inlineMentions: true } : {}),
            ...(action.mentionAll ? { mentionAll: true } : {}),
            ...(action.groupMentions?.length ? { groupMentions: action.groupMentions } : {}),
              ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {}),
              ...(action.deliverBy ? { deliverBy: validDeliverBy(action.deliverBy) } : {})
            }
          });
        } else {
          if (action.deliveryCheck) throw new Error('A checked private delivery requires the durable outbox.');
          const result = await this.deps.transport.sendText(action.chatId, action.text, {
            ...(messageSlot ? { messageSlot } : {}),
            ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
            ...(action.quotePolicy ? { quotePolicy: action.quotePolicy } : {}),
            ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
            ...(action.mentionedWids?.length ? { mentionedWids: action.mentionedWids } : {}),
            ...(action.inlineMentions ? { inlineMentions: true } : {}),
            ...(action.mentionAll ? { mentionAll: true } : {}),
            ...(action.groupMentions?.length ? { groupMentions: action.groupMentions } : {}),
            ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
            ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {})
          });
          await this.afterMessageSend(input, action, result);
        }
        return {};
      case 'message.sendPoll':
        if (this.deps.outbox) {
          await this.deps.outbox.enqueue({
            dedupeKey: `plugin:${input.pluginId}:${input.scopeId}:${randomUUID()}`,
            chatId: action.chatId,
            deliveryClass: input.deliveryClass ?? OutboxDeliveryClass.BACKGROUND,
            payload: {
              kind: 'poll',
              question: action.question,
              options: action.options,
              ...(action.allowMultipleAnswers !== undefined ? { allowMultipleAnswers: action.allowMultipleAnswers } : {})
            }
          });
        } else {
          const result = await this.deps.transport.sendPoll(action.chatId, action.question, action.options, {
            ...(action.allowMultipleAnswers !== undefined ? { allowMultipleAnswers: action.allowMultipleAnswers } : {})
          });
          await this.afterMessageSend(input, action, result);
        }
        return {};
      case 'message.sendScheduledEvent':
        if (this.deps.outbox) {
          await this.deps.outbox.enqueue({
            dedupeKey: `plugin:${input.pluginId}:${input.scopeId}:${randomUUID()}`,
            chatId: action.chatId,
            deliveryClass: input.deliveryClass ?? OutboxDeliveryClass.BACKGROUND,
            payload: { kind: 'scheduled-event', event: serializeScheduledEvent(action.event) }
          });
        } else {
          const result = await this.deps.transport.sendScheduledEvent(action.chatId, action.event);
          if (result) {
            await this.afterMessageSend(input, action, result);
          }
        }
        return {};
      case 'message.sendDocument':
        await this.afterMessageSend(input, action, await this.deps.transport.sendDocument(action.chatId, action.file, {
          ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
          ...(action.quotePolicy ? { quotePolicy: action.quotePolicy } : {}),
          ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
            ...(action.mentionedWids?.length ? { mentionedWids: action.mentionedWids } : {}),
            ...(action.inlineMentions ? { inlineMentions: true } : {}),
            ...(action.mentionAll ? { mentionAll: true } : {}),
            ...(action.groupMentions?.length ? { groupMentions: action.groupMentions } : {}),
          ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
          ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {})
        }));
        return {};
      case 'message.sendMedia':
        await this.afterMessageSend(input, action, await this.deps.transport.sendMedia(action.chatId, action.file, {
          ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
          ...(action.caption ? { caption: action.caption } : {}),
          ...(action.quotePolicy ? { quotePolicy: action.quotePolicy } : {}),
          ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
            ...(action.mentionedWids?.length ? { mentionedWids: action.mentionedWids } : {}),
            ...(action.inlineMentions ? { inlineMentions: true } : {}),
            ...(action.mentionAll ? { mentionAll: true } : {}),
            ...(action.groupMentions?.length ? { groupMentions: action.groupMentions } : {}),
          ...(action.waitUntilMsgSent !== undefined ? { waitUntilMsgSent: action.waitUntilMsgSent } : {}),
          ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
          ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {})
        }));
        return {};
      case 'message.sendSticker':
        await this.afterMessageSend(input, action, await this.deps.transport.sendMedia(action.chatId, action.file, {
          sticker: true,
          ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
          ...(action.quotePolicy ? { quotePolicy: action.quotePolicy } : {}),
          ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
          ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
          ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {})
        }));
        return {};
      case 'message.sendStickerPack': {
        if (!this.deps.transport.sendStickerPack) {
          throw new Error('The active WhatsApp transport cannot send sticker packs.');
        }
        await this.afterMessageSend(input, action, await this.deps.transport.sendStickerPack(action.chatId, action.pack, {
          ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
          ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
          ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {})
        }));
        return {};
      }
      case 'message.sendContacts': {
        if (!this.deps.transport.sendContacts) {
          throw new Error('The active WhatsApp transport cannot send contact cards.');
        }
        await this.afterMessageSend(input, action, await this.deps.transport.sendContacts(action.chatId, action.contacts, {
          ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
          ...(action.quotePolicy ? { quotePolicy: action.quotePolicy } : {}),
          ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
          ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
          ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {})
        }));
        return {};
      }
      case 'message.sendTextAndDocument':
        if (action.archiveSourceChatId && action.unlessHistoryBundleShared && input.recipientResolution) {
          const shared = sharedHistoryBundles?.get(historyBundleKey(action.archiveSourceChatId,
            input.recipientResolution.identityId, action.unlessHistoryBundleShared));
          const archiveCount = fallbackArchiveCount(action.successAudit?.metadataJson);
          if (shared && historyBundleCoversArchive(shared, archiveCount)) {
            return { skipReason: 'history bundle shared with recipient',
              skipDetails: { sharedMessageCount: shared.count, ...(typeof archiveCount === 'number' ? { archiveMessageCount: archiveCount } : {}) } };
          }
        }
        let authorized = false;
        try {
          if (action.archiveSourceChatId && !await this.deps.authorizeArrivalArchive?.(input.pluginId, input.scopeId, action.archiveSourceChatId, action.chatId)) {
            throw new Error('Automatic archive delivery is no longer authorized.');
          }
          authorized = true;
          const sent = await this.sendTextAndDocument(action);
          await this.auditTextAndDocumentSuccess(input, action, sent);
        } catch (error) {
          const retry = action.retryJob;
          const hold = paceRefusal(error, Date.now());
          if (retry && action.archiveSourceChatId && action.idempotencyKey && input.manifest.backgroundJobs.includes(retry.jobName)
            && (hold || (!authorized && retry.attempt < 3))) {
            const at = hold?.retryAt ?? Date.now() + 30_000 * (retry.attempt + 1);
            await enqueuePluginJob(this.deps.queue, {
              pluginId: input.pluginId, jobName: retry.jobName, scopeId: input.scopeId,
              groupId: input.groupId, groupWid: input.groupWid, runAt: new Date(at),
              payload: { ...retry.payload, attempt: retry.attempt + 1 },
              dedupeKey: [action.idempotencyKey, 'resume', retry.attempt + 1].join(':')
            });
            await this.audit(input, 'deferred', hold?.reason ?? 'Awaiting archive authorization', { runAt: new Date(at).toISOString() });
            return { deferredGroupFallback: true };
          }
          if (this.canUseTextAndDocumentGroupFallback(action) && isPrivateAddressUnavailableTransportError(error)) {
            fallbackBatch.push({
              input,
              action,
              privateFailureReason: errorMessage(error)
            });
            return { deferredGroupFallback: true };
          }
          if (action.failureAudit) {
            await this.deps.audit.record({
              scopeId: input.scopeId,
              ...(input.groupId ? { groupId: input.groupId } : {}),
              action: action.failureAudit.action,
              ...(action.failureAudit.targetJson ? { targetJson: action.failureAudit.targetJson } : {}),
              metadataJson: {
                ...(action.failureAudit.metadataJson ?? {}),
                reason: error instanceof Error ? error.message : String(error)
              }
            });
          }
          throw error;
        }
        return {};
      case 'message.delete':
        await this.deps.transport.deleteMessage(action.messageId);
        return {};
      case 'message.pin':
        await this.deps.transport.pinMessage(action.messageId, action.durationSeconds);
        return {};
      case 'message.unpin':
        await this.deps.transport.unpinMessage(action.messageId);
        return {};
      case 'group.addParticipant':
        await this.deps.transport.addParticipant(action.groupWid, action.userWid);
        return {};
      case 'group.addParticipantsWithHistory':
        await this.deps.transport.addParticipantsWithHistory(action.groupWid, action.userWids, {
          selectedMessageCount: action.selectedMessageCount,
          ...(action.autoSendInviteV4 !== undefined ? { autoSendInviteV4: action.autoSendInviteV4 } : {}),
          ...(action.comment ? { comment: action.comment } : {})
        });
        return {};
      case 'group.sendHistoryBundle': {
        const sendGroupHistoryBundle = this.deps.transport.sendGroupHistoryBundle;
        if (typeof sendGroupHistoryBundle !== 'function') {
          throw new Error('Transport does not support sendGroupHistoryBundle.');
        }
        const result = await sendGroupHistoryBundle.call(
          this.deps.transport,
          action.groupWid,
          action.userWids,
          { selectedMessageCount: action.selectedMessageCount }
        );
        // A provider can address the same member by phone number or LID. A receipt can
        // suppress a private file only for the same stable identity, group and selection.
        const requested = action.userWids[0];
        const reported = result.requestedParticipantWids[0];
        let confirmedIdentityId: string | undefined;
        if (sharedHistoryBundles && !result.skippedReason && result.chatId === action.groupWid &&
            result.selectedMessageCount === action.selectedMessageCount && action.userWids.length === 1 && requested &&
            result.requestedParticipantWids.length === 1 && reported && result.historyReceiverCount === 1 && result.nonHistoryReceiverCount === 0) {
          const member = await this.deps.identityAddresses.resolveStableIdentity(requested).catch(() => undefined);
          const delivered = requested === reported ? member :
            await this.deps.identityAddresses.resolveStableIdentity(reported).catch(() => undefined);
          if (member && delivered?.identityId === member.identityId) {
            confirmedIdentityId = member.identityId;
            sharedHistoryBundles.set(historyBundleKey(result.chatId, member.identityId, result.selectedMessageCount),
              { count: result.sharedMessageCount ?? 'native', archiveCoverage: result.archiveCoverage });
          }
        }
        await this.deps.audit.record({
          ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
          scopeId: input.scopeId,
          ...(input.groupId ? { groupId: input.groupId } : {}),
          action: result.skippedReason ? 'group.sendHistoryBundle.skipped' : 'group.sendHistoryBundle.sent',
          targetJson: {
            groupWid: action.groupWid,
            userWids: action.userWids,
            reason: action.reason
          },
          metadataJson: { ...result, ...(confirmedIdentityId ? { confirmedRecipientIdentityId: confirmedIdentityId } : {}) }
        });
        return {};
      }
      case 'group.removeParticipant':
        await this.deps.transport.removeParticipant(action.groupWid, action.userWid);
        return {};
      case 'group.promoteParticipant':
        await this.deps.transport.promoteParticipant(action.groupWid, action.userWid);
        return {};
      case 'group.demoteParticipant':
        await this.deps.transport.demoteParticipant(action.groupWid, action.userWid);
        return {};
      case 'group.setMemberTag':
        await this.deps.transport.setGroupMemberTag(action.groupWid, action.tag);
        return {};
      case 'group.lockMessages':
        await this.deps.transport.setGroupMessagesAdminsOnly(action.groupWid, true);
        return {};
      case 'group.unlockMessages':
        await this.deps.transport.setGroupMessagesAdminsOnly(action.groupWid, false);
        return {};
      case 'group.lockInfo':
        await this.deps.transport.setGroupInfoAdminsOnly(action.groupWid, true);
        return {};
      case 'group.unlockInfo':
        await this.deps.transport.setGroupInfoAdminsOnly(action.groupWid, false);
        return {};
      case 'group.revokeInvite':
        await this.deps.transport.revokeGroupInvite(action.groupWid);
        return {};
      case 'group.setSubject':
        await this.deps.groups.setGroupSubject(action.groupWid, action.subject, this.deps.transport);
        return {};
      case 'group.setDescription':
        await this.deps.transport.setGroupDescription(action.groupWid, action.description, action.expectedDescriptionSha256);
        return {};
      case 'group.setAddMembersAdminsOnly':
        await this.deps.transport.setGroupAddMembersAdminsOnly(action.groupWid, action.enabled);
        return {};
      case 'group.setInviteLinkAdminsOnly':
        await this.deps.transport.setGroupInviteLinkAdminsOnly(action.groupWid, action.enabled);
        return {};
      case 'group.setMembershipApprovalMode':
        await this.deps.transport.setGroupMembershipApprovalMode(action.groupWid, action.enabled);
        return {};
      case 'group.setDisappearingMessages':
        await this.deps.transport.setGroupDisappearingMessages(action.groupWid, action.durationSeconds);
        return {};
      case 'group.setReportToAdminMode':
        await this.deps.transport.setGroupReportToAdminMode(action.groupWid, action.enabled);
        return {};
      case 'group.setHistoryShareMode':
        await this.deps.transport.setGroupHistoryShareMode(action.groupWid, action.mode);
        return {};
      case 'group.setPicture':
        await this.deps.transport.setGroupPicture(action.groupWid, action.file);
        return {};
      case 'group.deletePicture':
        await this.deps.transport.deleteGroupPicture(action.groupWid);
        return {};
      case 'group.approveMembershipRequest':
        if (dismantleJoinRefusalActive(action.groupWid)) {
          await this.deps.transport.rejectMembershipRequest(action.groupWid, action.userWid);
          return {};
        }
        await this.deps.transport.approveMembershipRequest(action.groupWid, action.userWid);
        return {};
      case 'group.rejectMembershipRequest':
        await this.deps.transport.rejectMembershipRequest(action.groupWid, action.userWid);
        return {};
      case 'community.unlinkGroup':
        await this.deps.transport.unlinkCommunityGroup(action.groupWid, action.parentCommunityWid);
        return {};
      case 'group.leave':
        await this.deps.transport.leaveGroup(action.groupWid);
        return {};
      case 'group.create': {
        await this.deps.transport.createGroup(action.title, action.participantWids, {
          ...(action.membershipApprovalMode !== undefined ? { membershipApprovalMode: action.membershipApprovalMode } : {}),
          ...(action.autoSendInviteV4 !== undefined ? { autoSendInviteV4: action.autoSendInviteV4 } : {}),
          isRestrict: true
        });
        return {};
      }
      case 'community.create':
        await this.deps.transport.createCommunity(action.title, {
          ...(action.description ? { description: action.description } : {})
        });
        return {};
      case 'community.createChildGroup': {
        if (!input.actorIdentityId) {
          throw new Error('Community child group creation requires an initiating actor identity.');
        }
        const creatorEvidence = await this.deps.identityAddresses
          .resolveGroupParticipantEvidenceByIdentityId(input.actorIdentityId);
        let candidate: Awaited<ReturnType<TransportAdapter['createCommunitySubgroupCandidate']>>;
        try {
          candidate = await this.deps.transport.createCommunitySubgroupCandidate(
            action.title,
            action.parentCommunityWid,
            creatorEvidence
          );
        } catch (error) {
          if (isTransportCommunitySubgroupCandidateCreationError(error)) {
            await this.deps.groups.attach(
              input.scopeId,
              error.created.chatId,
              error.created.title
            );
          }
          throw error;
        }
        await this.deps.groups.attach(input.scopeId, candidate.chatId, candidate.title);
        const linked = await reconcileAndLinkRequiredCommunitySubgroupCreator({
          transport: this.deps.transport,
          identityAddresses: this.deps.identityAddresses,
          created: candidate,
          parentCommunityWid: action.parentCommunityWid,
          checkpoint: async (created) => {
            await this.deps.groups.attach(input.scopeId, created.chatId, created.title);
          }
        });
        candidate = { ...candidate, ...linked.created };
        const attendeeOutcomes: Record<string, unknown> = {};
        const reconciledIdentityIds = new Set<string>([linked.created.requiredCreator.identityId]);
        for (const participantReference of uniqueNonEmptyStrings(action.participantWids)) {
          let participantWid: string;
          try {
            const identity = await this.deps.identityAddresses.resolveStableIdentity(participantReference);
            if (reconciledIdentityIds.has(identity.identityId)) {
              attendeeOutcomes[participantReference] = {
                status: 'skipped',
                reason: `Identity ${identity.identityId} was already reconciled.`
              };
              continue;
            }
            reconciledIdentityIds.add(identity.identityId);
            participantWid = identity.deliveryChatId;
          } catch (error) {
            attendeeOutcomes[participantReference] = {
              status: 'failed',
              reason: `Authoritative identity resolution failed: ${errorMessage(error)}`
            };
            continue;
          }
          try {
            attendeeOutcomes[participantReference] = await this.deps.transport.addParticipant(
              candidate.chatId,
              participantWid
            ) ?? { status: 'added' };
          } catch (error) {
            attendeeOutcomes[participantReference] = {
              status: 'failed',
              reason: errorMessage(error)
            };
          }
        }
        await this.deps.groups.registerLinkedCommunityChild({
          childChatId: candidate.chatId,
          parentCommunityChatId: action.parentCommunityWid,
          displayName: candidate.title,
          scopeId: input.scopeId,
          metadataSource: 'plugin.action.community.createChildGroup',
          transport: this.deps.transport
        });
        await this.deps.audit.record({
          ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
          scopeId: input.scopeId,
          ...(input.groupId ? { groupId: input.groupId } : {}),
          action: 'plugin.community.createChildGroup.attendee_reconciliation',
          targetJson: {
            childChatId: candidate.chatId,
            parentCommunityWid: action.parentCommunityWid
          },
          metadataJson: { attendeeOutcomes }
        });
        return {};
      }
      case 'community.setGroupCreateEveryoneAllowed':
        await this.deps.transport.setCommunityGroupCreateEveryoneAllowed(action.communityWid, action.enabled);
        return {};
      case 'community.setMemberAddEveryoneAllowed':
        await this.deps.transport.setCommunityMemberAddEveryoneAllowed(action.communityWid, action.enabled);
        return {};
      case 'group.dismantle':
        await this.executeGroupDismantle({
          scopeId: input.scopeId,
          chatId: action.groupWid,
          source: {
            kind: 'plugin_action',
            pluginId: input.pluginId,
            actionType: action.type,
            reason: action.reason
          }
        });
        return {};
      case 'community.dismantle':
        await this.executeCommunityDismantle({
          scopeId: input.scopeId,
          chatId: action.groupWid,
          source: {
            kind: 'plugin_action',
            pluginId: input.pluginId,
            actionType: action.type,
            reason: action.reason
          }
        });
        return {};
      case 'chat.delete':
        await this.deps.transport.deleteChat(action.chatId);
        return {};
      case 'contact.saveToAddressBook':
        await this.deps.transport.saveContactToAddressBook(action.wid, action.contactName);
        return {};
      case 'member.setStanding':
      case 'member.clearStanding':
        // WABP keeps no moderation state: the moderating plugin keeps its own cases and publishes them
        // to other plugins itself (Group Administration 1.5.0 and later).
        throw new Error('Member standings are retired; the plugin that moderates keeps its own cases.');
      case 'access.restrict': {
        const restrictions = this.requireAccessRestrictions();
        await restrictions.restrict({
          pluginId: input.pluginId,
          scopeId: input.scopeId,
          capability: action.capability,
          identityId: action.identityId,
          ref: action.ref,
          allowedChatIds: action.allowedChatIds,
          reason: action.reason,
          ...(action.endsAt ? { endsAt: new Date(action.endsAt) } : {})
        });
        return {};
      }
      case 'access.release':
        await this.requireAccessRestrictions().release({
          pluginId: input.pluginId,
          scopeId: input.scopeId,
          capability: action.capability,
          identityId: action.identityId,
          ref: action.ref
        });
        return {};
      case 'permission.suspend':
        await this.requirePermissionSuspensions().suspend({
          pluginId: input.pluginId,
          scopeId: input.scopeId,
          identityId: action.identityId,
          ref: action.ref,
          permissions: action.permissions,
          reason: action.reason,
          ...(action.endsAt ? { endsAt: new Date(action.endsAt) } : {})
        });
        return {};
      case 'permission.restore':
        await this.requirePermissionSuspensions().restore({
          pluginId: input.pluginId,
          scopeId: input.scopeId,
          identityId: action.identityId,
          ref: action.ref
        });
        return {};
      case 'plugin.enqueueJob':
        if (action.pluginId !== input.pluginId) {
          throw new Error('Plugins cannot enqueue jobs for other plugins');
        }
        if (!input.manifest.backgroundJobs.includes(action.jobName)) {
          throw new Error(`Plugin job is not declared in manifest: ${action.jobName}`);
        }
        await enqueuePluginJob(this.deps.queue, {
          pluginId: action.pluginId,
          jobName: action.jobName,
          ...(action.executionClass ? { executionClass: action.executionClass } : {}),
          scopeId: action.scopeId ?? input.scopeId,
          groupId: input.groupId,
          groupWid: input.groupWid,
          runAt: action.runAt,
          payload: action.payload,
          ...(action.dedupeKey ? { dedupeKey: action.dedupeKey } : {})
        });
        return {};
      case 'audit.record':
        await this.deps.audit.record({
          scopeId: input.scopeId,
          ...(input.groupId ? { groupId: input.groupId } : {}),
          action: action.action,
          ...(action.targetJson !== undefined ? { targetJson: action.targetJson } : {}),
          ...(action.metadataJson !== undefined ? { metadataJson: action.metadataJson } : {})
        });
        return {};
    }
  }

  private async sendTextAndDocument(
    action: Extract<PluginAction, { type: 'message.sendTextAndDocument' }>
  ): Promise<TextAndDocumentSendResult> {
    const caption = action.text?.trim() ? action.text : undefined;
    const documentSent = await this.deps.transport.sendDocument(action.chatId, action.file, {
      ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
      ...(action.quotePolicy ? { quotePolicy: action.quotePolicy } : {}),
      ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
            ...(action.mentionedWids?.length ? { mentionedWids: action.mentionedWids } : {}),
            ...(action.inlineMentions ? { inlineMentions: true } : {}),
            ...(action.mentionAll ? { mentionAll: true } : {}),
            ...(action.groupMentions?.length ? { groupMentions: action.groupMentions } : {}),
      waitForServerAck: true,
      ...(caption ? { caption } : {}),
      ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {})
    });

    return {
      deliveryChatId: documentSent.deliveryChatId ?? action.chatId,
      documentSent
    };
  }

  private async flushTextAndDocumentGroupFallbacks(
    fallbackBatch: PendingTextAndDocumentGroupFallback[],
    signal?: AbortSignal | undefined
  ): Promise<void> {
    if (fallbackBatch.length === 0) {
      return;
    }

    for (const bucket of this.groupTextAndDocumentFallbacks(fallbackBatch)) {
      throwIfAborted(signal);
      try {
        const capabilityCheck = await this.checkMessageSendCapabilities(bucket.chatId);
        if (!capabilityCheck.ok) {
          throw new Error(capabilityCheck.reason);
        }
        const caption = formatGroupFallbackMentionText(bucket.text, bucket.mentionedWids).trim();
        const documentSent = await this.deps.transport.sendDocument(bucket.chatId, bucket.file, {
          waitForServerAck: true,
          ...(caption ? { caption } : {}),
          ...(bucket.quotePolicy ? { quotePolicy: bucket.quotePolicy } : {}),
          ...(bucket.quotedMessageId ? { quotedMessageId: bucket.quotedMessageId } : {}),
          mentionedWids: bucket.mentionedWids,
          ...(bucket.inlineMentions ? { inlineMentions: true } : {}),
          ...(bucket.mentionAll ? { mentionAll: true } : {}),
          ...(bucket.groupMentions?.length ? { groupMentions: bucket.groupMentions } : {})
        });
        const sent: TextAndDocumentSendResult = {
          deliveryChatId: documentSent.deliveryChatId ?? bucket.chatId,
          documentSent
        };
        for (const item of bucket.items) {
          await this.auditTextAndDocumentSuccess(item.input, item.action, sent, {
            deliveryMode: 'group-fallback',
            privateDeliveryFailed: true,
            privateFailureReason: item.privateFailureReason,
            fallbackChatId: bucket.chatId,
            fallbackMentionedWids: bucket.mentionedWids
          });
          await this.audit(item.input, 'executed');
        }
      } catch (error) {
        const reason = errorMessage(error);
        for (const item of bucket.items) {
          if (item.action.failureAudit) {
            await this.deps.audit.record({
              scopeId: item.input.scopeId,
              ...(item.input.groupId ? { groupId: item.input.groupId } : {}),
              action: item.action.failureAudit.action,
              ...(item.action.failureAudit.targetJson ? { targetJson: item.action.failureAudit.targetJson } : {}),
              metadataJson: {
                ...(item.action.failureAudit.metadataJson ?? {}),
                reason,
                privateFailureReason: item.privateFailureReason,
                fallbackChatId: bucket.chatId,
                fallbackMentionedWids: bucket.mentionedWids
              }
            });
          }
          await this.audit(item.input, 'failed', reason);
        }
      }
    }
  }

  private groupTextAndDocumentFallbacks(
    fallbackBatch: PendingTextAndDocumentGroupFallback[]
  ): TextAndDocumentGroupFallbackBucket[] {
    const buckets = new Map<string, TextAndDocumentGroupFallbackBucket>();
    for (const item of fallbackBatch) {
      const fallback = item.action.privateDeliveryFallback;
      if (!fallback) {
        continue;
      }
      const quotedMessageId = fallback.quotePolicy?.mode !== 'none'
        ? fallback.quotePolicy?.messageId
        : fallback.quotedMessageId;
      const key = textDocumentGroupFallbackKey({
        chatId: fallback.chatId,
        text: item.action.text,
        file: item.action.file,
        ...(quotedMessageId ? { quotedMessageId } : {})
      });
      const existing = buckets.get(key);
      if (existing) {
        existing.mentionedWids = normalizeGroupFallbackMentionWids([
          ...existing.mentionedWids,
          ...fallback.mentionedWids,
          ...(item.action.mentionedWids ?? [])
        ]);
        const combined = combineResolvedTemplate([{ ...existing, text: '' }, { ...item.action, text: '' }]);
        existing.inlineMentions = combined.inlineMentions;
        existing.mentionAll = combined.mentionAll;
        existing.groupMentions = combined.groupMentions;
        existing.items.push(item);
        continue;
      }
      buckets.set(key, {
        key,
        chatId: fallback.chatId,
        text: item.action.text,
        file: item.action.file,
        ...(fallback.quotePolicy ? { quotePolicy: fallback.quotePolicy } : {}),
        ...(quotedMessageId ? { quotedMessageId } : {}),
        mentionedWids: normalizeGroupFallbackMentionWids([...fallback.mentionedWids, ...(item.action.mentionedWids ?? [])]),
        ...(item.action.inlineMentions ? { inlineMentions: true } : {}),
        ...(item.action.mentionAll ? { mentionAll: true } : {}),
        ...(item.action.groupMentions ? { groupMentions: item.action.groupMentions } : {}),
        items: [item]
      });
    }
    return [...buckets.values()];
  }

  private async auditTextAndDocumentSuccess(
    input: IdentityAddressedExecutePluginActionInput,
    action: Extract<PluginAction, { type: 'message.sendTextAndDocument' }>,
    sent: TextAndDocumentSendResult,
    metadata: Record<string, unknown> = {}
  ): Promise<void> {
    if (!action.successAudit) {
      return;
    }
    await this.deps.audit.record({
      ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      action: action.successAudit.action,
      ...(action.successAudit.targetJson ? { targetJson: action.successAudit.targetJson } : {}),
      metadataJson: {
        ...(action.successAudit.metadataJson ?? {}),
        ...metadata,
        deliveryChatId: sent.deliveryChatId,
        ...(sent.documentSent.messageId ? { documentMessageId: sent.documentSent.messageId } : {}),
        ...(sent.documentSent.remoteChatId ? { documentRemoteChatId: sent.documentSent.remoteChatId } : {}),
        ...(sent.documentSent.ack !== undefined ? { documentAck: sent.documentSent.ack } : {}),
        ...(sent.documentSent.addressMode ? { documentAddressMode: sent.documentSent.addressMode } : {}),
        ...(sent.documentSent.deliveryChatId ? { documentDeliveryChatId: sent.documentSent.deliveryChatId } : {}),
        ...(sent.documentSent.attempts ? { documentAttempts: sent.documentSent.attempts } : {})
      }
    });
  }

  private canUseTextAndDocumentGroupFallback(
    action: Extract<PluginAction, { type: 'message.sendTextAndDocument' }>
  ): boolean {
    return Boolean(
      action.privateDeliveryFallback?.chatId.endsWith('@g.us') &&
      action.privateDeliveryFallback.mentionedWids.length > 0 &&
      !action.chatId.endsWith('@g.us')
    );
  }

  private async executeGroupDismantle(input: {
    scopeId: string;
    chatId: string;
    source: PluginGroupDismantleSource;
  }): Promise<void> {
    if (this.deps.dismantleManagedGroup) {
      await this.deps.dismantleManagedGroup(input);
      return;
    }
    const result = await dismantleManagedGroup({
      transport: this.deps.transport,
      identityAddresses: this.deps.identityAddresses,
      chatId: input.chatId
    });
    await this.deps.afterGroupDismantle?.(result, input.source);
  }

  private async executeCommunityDismantle(input: {
    scopeId: string;
    chatId: string;
    source: PluginGroupDismantleSource;
  }): Promise<void> {
    if (this.deps.dismantleCommunity) {
      await this.deps.dismantleCommunity(input);
      return;
    }
    const result = await dismantleCommunity({
      transport: this.deps.transport,
      identityAddresses: this.deps.identityAddresses,
      chatId: input.chatId
    });
    await this.deps.afterGroupDismantle?.(result, input.source);
  }

  private actionGroupWid(action: PluginAction): string | undefined {
    return 'groupWid' in action ? action.groupWid : undefined;
  }

  private isGroupMessageSend(action: PluginAction): action is Extract<
    PluginAction,
    { type: 'message.sendText' | 'message.sendPoll' | 'message.sendScheduledEvent' | 'message.sendDocument' | 'message.sendMedia' | 'message.sendSticker' | 'message.sendStickerPack' | 'message.sendContacts' | 'message.sendTextAndDocument' }
  > {
    return (
      action.type === 'message.sendText' ||
      action.type === 'message.sendPoll' ||
      action.type === 'message.sendScheduledEvent' ||
      action.type === 'message.sendDocument' ||
      action.type === 'message.sendMedia' ||
      action.type === 'message.sendSticker' ||
      action.type === 'message.sendStickerPack' ||
      action.type === 'message.sendContacts' ||
      action.type === 'message.sendTextAndDocument'
    ) && action.chatId.endsWith('@g.us');
  }

  private isOutboxBackedMessageSend(input: IdentityAddressedExecutePluginActionInput): boolean {
    if (!this.deps.outbox) {
      return false;
    }
    const action = input.action;
    if (action.type === 'message.sendText') {
      return !action.requiredRemoteChatId && !this.requiresPostSendResult(input);
    }
    return action.type === 'message.sendPoll' || action.type === 'message.sendScheduledEvent';
  }

  private requiresPostSendResult(input: IdentityAddressedExecutePluginActionInput): boolean {
    return Boolean(
      this.deps.afterMessageSend &&
      input.pluginId === ASSISTANT_PLUGIN_ID &&
      input.action.type === 'message.sendText'
    );
  }

  private async afterMessageSend(
    input: IdentityAddressedExecutePluginActionInput,
    action: MessageSendAction,
    result: OutboundSendResult
  ): Promise<void> {
    await this.deps.afterMessageSend?.({
      pluginId: input.pluginId,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(input.managementMode ? { managementMode: input.managementMode } : {}),
      action,
      result,
      ...(input.sourceMessage ? { sourceMessage: input.sourceMessage } : {})
    });
  }

  private async audit(
    input: IdentityAddressedExecutePluginActionInput,
    status: ActionAuditStatus,
    reason?: string | undefined,
    details?: Record<string, unknown> | undefined
  ): Promise<void> {
    await this.deps.audit.record({
      ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      action: `plugin.action.${status}`,
      targetJson: {
        pluginId: input.pluginId,
        actionType: isKnownPluginAction(input.action) ? input.action.type : 'unknown',
        action: this.auditAction(input.action),
        ...(input.recipientResolution ? { recipientResolution: input.recipientResolution } : {})
      },
      ...((reason || input.action.type === 'contact.saveToAddressBook' && this.deps.actionIntents?.accountId) ? {
        metadataJson: { ...(reason ? { reason, ...details } : {}), ...(input.action.type === 'contact.saveToAddressBook'
          && this.deps.actionIntents?.accountId ? { contactAccountId: this.deps.actionIntents.accountId } : {}) }
      } : {})
    });
  }

  private auditAction(action: PluginAction): unknown {
    if (action.type === 'group.setDescription' && action.expectedDescriptionSha256 !== undefined) {
      return { type: action.type, groupWid: action.groupWid, reason: action.reason,
        expectedDescriptionSha256: action.expectedDescriptionSha256, descriptionLength: [...action.description].length };
    }
    // Audit rows say how many cards were sent, never whose numbers.
    if (action.type === 'message.sendContacts') {
      return {
        type: action.type,
        chatId: action.chatId,
        contactCount: action.contacts.length,
        ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
        ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {})
      };
    }
    if (action.type === 'message.sendStickerPack') {
      return {
        type: action.type,
        chatId: action.chatId,
        pack: {
          id: action.pack.id,
          name: action.pack.name,
          stickerCount: action.pack.stickers.length,
          sizeBytes: action.pack.stickers.reduce((total, sticker) => total + (sticker.file.buffer?.length ?? 0), 0)
        },
        ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
        ...(action.privateDeliveryFallback ? { privateDeliveryFallback: action.privateDeliveryFallback } : {})
      };
    }
    if (
      action.type !== 'message.sendDocument' &&
      action.type !== 'message.sendMedia' &&
      action.type !== 'message.sendSticker' &&
      action.type !== 'message.sendTextAndDocument' &&
      action.type !== 'group.setPicture'
    ) {
      return action;
    }
    if (action.type === 'group.setPicture') {
      return {
        type: action.type,
        groupWid: action.groupWid,
        reason: action.reason,
        file: {
          filename: action.file.filename,
          mimeType: action.file.mimeType,
          ...(action.file.buffer ? { sizeBytes: action.file.buffer.length } : {}),
          hasPath: Boolean(action.file.path)
        }
      };
    }
    return {
      type: action.type,
      chatId: action.chatId,
      ...(action.type === 'message.sendMedia' && action.caption ? { caption: action.caption } : {}),
      ...('quotePolicy' in action && action.quotePolicy ? { quotePolicy: action.quotePolicy } : {}),
      ...('quotedMessageId' in action && action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
      ...('text' in action && action.text ? { hasText: true } : {}),
      ...('requiredRemoteChatId' in action && action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {}),
      ...('privateDeliveryFallback' in action && action.privateDeliveryFallback ? {
        privateDeliveryFallback: action.privateDeliveryFallback
      } : {}),
      ...('successAudit' in action && action.successAudit ? { successAuditAction: action.successAudit.action } : {}),
      ...('failureAudit' in action && action.failureAudit ? { failureAuditAction: action.failureAudit.action } : {}),
      file: {
        filename: action.file.filename,
        mimeType: action.file.mimeType,
        ...(action.file.buffer ? { sizeBytes: action.file.buffer.length } : {}),
        hasPath: Boolean(action.file.path)
      }
    };
  }
}

function abortsActionBatch(action: PluginAction): boolean {
  return 'abortBatchOnFailure' in action && action.abortBatchOnFailure === true;
}

function abortActionBatch(action: PluginAction, reason: string): void {
  if (abortsActionBatch(action)) {
    throw new PluginActionBatchAbortError(reason);
  }
}

class PluginActionBatchAbortError extends Error {}

function uniqueNonEmptyStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requiredActionQuotePolicy(
  policy: QuotePolicy | undefined,
  quotedMessageId: string | undefined,
  source: NormalizedMessage,
  sourceMessageId?: string | undefined
): Extract<QuotePolicy, { mode: 'required' }> {
  const messageId = policy?.mode !== 'none' && policy?.messageId
    ? policy.messageId
    : quotedMessageId ?? sourceMessageId ?? source.id;
  return requiredQuotePolicy(messageId, source.chatId, 'same-group-plugin-action') as Extract<QuotePolicy, { mode: 'required' }>;
}

function requiredFallbackQuotePolicy(
  fallback: PrivateDeliveryFallback,
  source: NormalizedMessage,
  sourceMessageId?: string | undefined
): Extract<QuotePolicy, { mode: 'required' }> {
  const messageId = fallback.quotePolicy?.mode !== 'none' && fallback.quotePolicy?.messageId
    ? fallback.quotePolicy.messageId
    : fallback.quotedMessageId ?? sourceMessageId ?? source.id;
  return requiredQuotePolicy(messageId, source.chatId, 'same-group-plugin-fallback') as Extract<QuotePolicy, { mode: 'required' }>;
}

/** `deliverBy` must be a real time; a typo would otherwise hold a message forever or drop it at once. */
function validDeliverBy(value: string): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new Error('message.sendText deliverBy must be an ISO date-time.');
  return at.toISOString();
}
