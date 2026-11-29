import { createHash } from 'node:crypto';
import type { AuditLogger } from '../audit/auditLog';
import { validatePollContent } from '../transport/pollContract';
import {
  TransportDeliveryError,
  TransportProviderUnavailableError,
  TransportRateLimitError,
  TransportSendConstraintExpiredError
} from '../transport/transportErrors';
import type {
  GroupCapabilities,
  OutboundSendResult,
  PollSendReceipt,
  PollSendReceiptOptions,
  SendPollConfig
} from '../transport/transportTypes';
import type { PluginServiceRegistrationContext } from '../pluginRuntime/types';
import type { PluginServiceCallContext } from '../pluginRuntime/pluginServices';
import type { StableIdentityAddressResolution } from '../identity/identityAddressService';
import type { PluginEphemeralStore } from '../pluginRuntime/runtime/pluginEphemeralStore';
import {
  ownsPluginDataResource,
  POLL_HISTORY_OWNED_DATA_RESOURCE
} from '../pluginRuntime/pluginOwnedData';
import {
  HOST_PRIVATE_POLL_SENDS_PER_MINUTE,
  hostPollPublishInputSchema,
  hostPollPublishOutputSchema,
  hostPollReconcileInputSchema,
  hostPollReconcileOutputSchema,
  hostPrivatePollPublishInputSchema,
  hostPrivatePollPublishOutputSchema,
  hostPrivatePollReconcileInputSchema,
  hostPrivatePollReconcileOutputSchema,
  hostPrivatePollReleaseInputSchema,
  hostPrivatePollReleaseOutputSchema,
  type HostPollEnvelope,
  type HostPolls,
  type HostPrivatePolls,
  type HostPrivatePollPublishInput,
  type HostPrivatePollReconcileInput,
  type HostPrivatePollReleaseInput,
  type HostPollPublishInput,
  type HostPollReconcileInput
} from '../../../packages/plugin-sdk/src/host-polls';
import { UnknownScopeError } from '../governance/scopes/scopeErrors';

const CORE_POLL_OWNER = 'core.polls';
const LEGACY_DOAS_OWNER = 'official.doas';
function pollOwner(deps: { legacyDoas?: boolean | undefined }): string { return deps.legacyDoas ? LEGACY_DOAS_OWNER : CORE_POLL_OWNER; }
function pollAuditPrefix(deps: { legacyDoas?: boolean | undefined }): string { return deps.legacyDoas ? 'doas' : 'host'; }
function pollLabel(deps: { legacyDoas?: boolean | undefined }): string { return deps.legacyDoas ? 'Doas' : 'Host'; }

export interface HostPollPublisherDeps {
  sender: {
    getGroupCapabilities(chatId: string): Promise<GroupCapabilities>;
    sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult>;
    getPollSendReceipt?(
      chatId: string,
      idempotencyKey: string,
      options?: PollSendReceiptOptions
    ): Promise<PollSendReceipt>;
  };
  audit: AuditLogger;
  legacyDoas?: boolean | undefined;
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  now?: (() => Date) | undefined;
}

export async function publishHostPoll(
  deps: HostPollPublisherDeps,
  input: HostPollPublishInput & {
    actorIdentityId: string;
    actorWid: string;
    scopeId: string;
    groupId?: string | undefined;
    signal?: AbortSignal | undefined;
  }
): Promise<OutboundSendResult> {
  let notAfter: Date | undefined;
  try {
    requirePollPublishNotAborted(input.signal, deps);
    notAfter = input.notAfter ? new Date(input.notAfter) : undefined;
    if (!(await deps.enabledFor(pollOwner(deps), input.scopeId))) {
      throw new TransportDeliveryError(
        deps.legacyDoas ? 'official.doas is not enabled for this scope.' : 'Host poll capability is unavailable for this scope.',
        'not_sent',
        'delivery_rejected'
      );
    }
    const config = parseHostConfig(await deps.configFor(
      pollOwner(deps),
      input.scopeId,
      input.actorIdentityId
    ));
    if (!config.enabled) {
      throw new TransportDeliveryError(
        deps.legacyDoas ? 'official.doas is disabled for this scope.' : 'Host poll capability is disabled for this scope.',
        'not_sent',
        'delivery_rejected'
      );
    }

    const capabilities = await deps.sender.getGroupCapabilities(input.groupWid);
    if (!capabilities.botIsAdmin) {
      throw new TransportDeliveryError(
        `Bot is not a group admin for ${pollLabel(deps).toLowerCase()} poll publishing.`,
        'not_sent',
        'delivery_rejected'
      );
    }
    if (!capabilities.canSend) {
      throw new TransportDeliveryError(
        'Bot cannot send messages to the target group.',
        'not_sent',
        'delivery_rejected'
      );
    }

    const validation = validatePollContent(input.question, input.options);
    if (!validation.titleFits || !validation.optionsFit) {
      throw new TransportDeliveryError(
        'Poll content exceeds WhatsApp poll limits.',
        'not_sent',
        'poll_content_invalid'
      );
    }

    const now = (deps.now ?? (() => new Date()))();
    if (notAfter && now.getTime() >= notAfter.getTime()) {
      throw new TransportSendConstraintExpiredError();
    }
    // This is the provider boundary. There must be no asynchronous work
    // between this cancellation fence and invoking the transport send.
    requirePollPublishNotAborted(input.signal, deps);
  } catch (error) {
    if (
      error instanceof TransportDeliveryError
      || error instanceof TransportProviderUnavailableError
    ) {
      throw error;
    }
    throw new TransportDeliveryError(
      `${pollLabel(deps)} poll preflight failed before provider delivery began.`,
      'not_sent',
      'delivery_rejected',
      { cause: error }
    );
  }

  const sent = await deps.sender.sendPoll(input.groupWid, input.question, input.options, {
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.historyHoldOwner ? { historyHoldOwner: input.historyHoldOwner } : {}),
    requiredProviderId: 'whatsmeow',
    ...(notAfter ? { notAfter } : {}),
    allowMultipleAnswers: input.allowMultipleAnswers ?? false
  });

  await deps.audit.record({
    actorIdentityId: input.actorIdentityId,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    action: `${pollAuditPrefix(deps)}.poll.published`,
    targetJson: {
      pluginId: pollOwner(deps),
      sourcePluginId: input.sourcePluginId,
      groupWid: input.groupWid,
      messageId: sent.messageId
    },
    metadataJson: {
      actorIdentityId: input.actorIdentityId,
      actorWid: input.actorWid,
      reason: input.reason,
      allowMultipleAnswers: input.allowMultipleAnswers ?? false,
      optionCount: input.options.length,
      ...(input.historyHoldOwner ? { historyHoldOwner: input.historyHoldOwner } : {}),
      idempotencyKeyProvided: input.idempotencyKey !== undefined,
      ...(input.idempotencyKey
        ? { idempotencyKeySha256: createHash('sha256').update(input.idempotencyKey).digest('hex') }
        : {})
    }
  });

  return sent;
}

export async function reconcileHostPoll(
  deps: Pick<HostPollPublisherDeps, 'sender'>,
  input: HostPollReconcileInput
): Promise<PollSendReceipt> {
  if (!deps.sender.getPollSendReceipt) {
    throw new TransportProviderUnavailableError(
      'whatsmeow',
      'Authoritative whatsmeow poll receipt reconciliation is unavailable.'
    );
  }
  return deps.sender.getPollSendReceipt(input.groupWid, input.idempotencyKey, {
    requiredProviderId: 'whatsmeow'
  });
}

export interface HostPrivatePollPublisherDeps {
  sender: {
    sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult>;
    getPollSendReceipt?(
      chatId: string,
      idempotencyKey: string,
      options?: PollSendReceiptOptions
    ): Promise<PollSendReceipt>;
    releasePollSendReceipt?(
      chatId: string,
      idempotencyKey: string,
      historyHoldOwner: string,
      options?: PollSendReceiptOptions
    ): Promise<boolean>;
  };
  audit: AuditLogger;
  legacyDoas?: boolean | undefined;
  onAuditFailure?: ((error: unknown, action: string) => void) | undefined;
  rateLimiter: Pick<PluginEphemeralStore, 'admitRateLimit'>;
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  now?: (() => Date) | undefined;
}

type HostPrivatePollPublication = HostPrivatePollPublishInput & {
  actorIdentityId: string;
  actorWid: string;
  sourcePluginId: string;
  scopeId: string;
  groupId?: string | undefined;
  deliveryChatId: string;
  signal?: AbortSignal | undefined;
};

export async function publishHostPrivatePoll(
  deps: HostPrivatePollPublisherDeps,
  input: HostPrivatePollPublication
): Promise<OutboundSendResult> {
  let notAfter: Date | undefined;
  const idempotencyDigest = createHash('sha256')
    .update(`${input.scopeId}\n${input.recipientIdentityId}\n${input.idempotencyKey}`)
    .digest('hex');
  try {
    requirePollPublishNotAborted(input.signal, deps);
    notAfter = input.notAfter ? new Date(input.notAfter) : undefined;
    if (!(await deps.enabledFor(pollOwner(deps), input.scopeId))) {
      throw privatePollRejected(deps.legacyDoas ? 'official.doas is not enabled for this scope.' : 'Host poll capability is unavailable for this scope.');
    }
    const config = parseHostConfig(await deps.configFor(
      pollOwner(deps),
      input.scopeId,
      input.actorIdentityId
    ));
    if (!config.enabled) {
      throw privatePollRejected(deps.legacyDoas ? 'official.doas is disabled for this scope.' : 'Host poll capability is disabled for this scope.');
    }

    const validation = validatePollContent(input.question, input.options);
    if (!validation.titleFits || !validation.optionsFit) {
      throw new TransportDeliveryError(
        'Poll content exceeds WhatsApp poll limits.',
        'not_sent',
        'poll_content_invalid'
      );
    }

    const now = (deps.now ?? (() => new Date()))();
    if (notAfter && now.getTime() >= notAfter.getTime()) {
      throw new TransportSendConstraintExpiredError();
    }

    const admission = await deps.rateLimiter.admitRateLimit({
      idempotencyKey: `private-poll:admission:${idempotencyDigest}`,
      // A rejected recipient must become retryable when the pacing window rolls over.
      // Transport-level idempotency still fences a previously accepted provider send.
      idempotencyTtlMilliseconds: 60_000,
      windowSeconds: 60,
      dimensions: [{
        key: 'private-poll:sends:runtime',
        limit: HOST_PRIVATE_POLL_SENDS_PER_MINUTE
      }, {
        key: `private-poll:sends:${input.scopeId}`,
        limit: HOST_PRIVATE_POLL_SENDS_PER_MINUTE
      }]
    });
    if (admission === 'rejected') {
      throw new TransportRateLimitError({
        providerId: 'whatsmeow',
        method: 'sendPoll',
        source: 'local_cooldown',
        outcome: 'not_attempted',
        retryAfterMs: 60_000,
        message: `${pollLabel(deps)} private poll publishing reached its runtime or scoped safety limit.`
      });
    }

    // This is the provider boundary. There must be no asynchronous work
    // between this cancellation fence and invoking the transport send.
    requirePollPublishNotAborted(input.signal, deps);
  } catch (error) {
    if (
      error instanceof TransportDeliveryError
      || error instanceof TransportProviderUnavailableError
      || error instanceof TransportRateLimitError
    ) {
      throw error;
    }
    throw new TransportDeliveryError(
      `${pollLabel(deps)} private poll preflight failed before provider delivery began.`,
      'not_sent',
      'delivery_rejected',
      { cause: error }
    );
  }

  const sent = await deps.sender.sendPoll(input.deliveryChatId, input.question, input.options, {
    idempotencyKey: input.idempotencyKey,
    historyHoldOwner: input.sourcePluginId,
    requiredProviderId: 'whatsmeow',
    requiredRemoteChatId: input.deliveryChatId,
    ...(notAfter ? { notAfter } : {}),
    allowMultipleAnswers: input.allowMultipleAnswers ?? false
  });

  await recordPrivatePollAudit(deps, `${pollAuditPrefix(deps)}.private_poll.published`, {
    actorIdentityId: input.actorIdentityId,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    action: `${pollAuditPrefix(deps)}.private_poll.published`,
    targetJson: {
      pluginId: pollOwner(deps),
      sourcePluginId: input.sourcePluginId,
      groupWid: input.groupWid,
      recipientIdentityId: input.recipientIdentityId,
      messageId: sent.messageId
    },
    metadataJson: {
      eventKey: `${pollAuditPrefix(deps)}:private-poll:${idempotencyDigest}`,
      actorIdentityId: input.actorIdentityId,
      actorWid: input.actorWid,
      reason: input.reason,
      allowMultipleAnswers: input.allowMultipleAnswers ?? false,
      optionCount: input.options.length,
      historyHoldOwner: input.sourcePluginId,
      idempotencyKeySha256: createHash('sha256').update(input.idempotencyKey).digest('hex')
    }
  });

  return sent;
}

export async function reconcileHostPrivatePoll(
  deps: Pick<HostPrivatePollPublisherDeps, 'sender' | 'audit' | 'onAuditFailure' | 'legacyDoas'>,
  input: HostPrivatePollReconcileInput & {
    actorIdentityId: string;
    actorWid: string;
    sourcePluginId: string;
    scopeId: string;
    groupId?: string | undefined;
    deliveryChatId: string;
  }
): Promise<PollSendReceipt> {
  if (!deps.sender.getPollSendReceipt) {
    throw new TransportProviderUnavailableError(
      'whatsmeow',
      'Authoritative whatsmeow private poll receipt reconciliation is unavailable.'
    );
  }
  const receipt = await deps.sender.getPollSendReceipt(input.deliveryChatId, input.idempotencyKey, {
    requiredProviderId: 'whatsmeow'
  });
  if (receipt.status === 'found') {
    const idempotencyDigest = createHash('sha256')
      .update(`${input.scopeId}\n${input.recipientIdentityId}\n${input.idempotencyKey}`)
      .digest('hex');
    await recordPrivatePollAudit(deps, `${pollAuditPrefix(deps)}.private_poll.published`, {
      actorIdentityId: input.actorIdentityId,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      action: `${pollAuditPrefix(deps)}.private_poll.published`,
      targetJson: {
        pluginId: pollOwner(deps),
        sourcePluginId: input.sourcePluginId,
        groupWid: input.groupWid,
        recipientIdentityId: input.recipientIdentityId,
        messageId: receipt.messageId
      },
      metadataJson: {
        eventKey: `${pollAuditPrefix(deps)}:private-poll:${idempotencyDigest}`,
        recoveredFromReceipt: true,
        actorWid: input.actorWid,
        idempotencyKeySha256: createHash('sha256').update(input.idempotencyKey).digest('hex')
      }
    });
  }
  return receipt;
}

export async function releaseHostPrivatePoll(
  deps: Pick<HostPrivatePollPublisherDeps, 'sender' | 'audit' | 'onAuditFailure' | 'legacyDoas'>,
  input: HostPrivatePollReleaseInput & {
    actorIdentityId: string;
    actorWid: string;
    sourcePluginId: string;
    scopeId: string;
    groupId?: string | undefined;
    /** The poll's group left the scope or the scope was deleted; the daemon's history-hold owner still binds the release. */
    outsideScope?: 'group-left-scope' | 'scope-deleted' | undefined;
    deliveryChatId: string;
  }
): Promise<boolean> {
  if (!deps.sender.releasePollSendReceipt || !deps.sender.getPollSendReceipt) {
    throw new TransportProviderUnavailableError(
      'whatsmeow',
      'Authoritative whatsmeow private poll receipt release is unavailable.'
    );
  }
  const before = await deps.sender.getPollSendReceipt(input.deliveryChatId, input.idempotencyKey, {
    requiredProviderId: 'whatsmeow'
  });
  if (before.status === 'unknown') {
    throw new TransportProviderUnavailableError(
      'whatsmeow',
      'Authoritative private poll receipt release state is unknown.'
    );
  }
  const released = before.status === 'absent' || await deps.sender.releasePollSendReceipt(
      input.deliveryChatId,
      input.idempotencyKey,
      input.sourcePluginId,
      { requiredProviderId: 'whatsmeow' }
    );
  await recordPrivatePollAudit(deps, `${pollAuditPrefix(deps)}.private_poll.receipt_released`, {
    actorIdentityId: input.actorIdentityId,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    action: `${pollAuditPrefix(deps)}.private_poll.receipt_released`,
    targetJson: {
      pluginId: pollOwner(deps),
      sourcePluginId: input.sourcePluginId,
      groupWid: input.groupWid,
      recipientIdentityId: input.recipientIdentityId
    },
    metadataJson: {
      actorWid: input.actorWid,
      released,
      alreadyAbsent: before.status === 'absent',
      ...(input.outsideScope ? { outsideScope: input.outsideScope } : {}),
      idempotencyKeySha256: createHash('sha256').update(input.idempotencyKey).digest('hex')
    }
  });
  return released;
}

async function recordPrivatePollAudit(
  deps: Pick<HostPrivatePollPublisherDeps, 'audit' | 'onAuditFailure' | 'legacyDoas'>,
  action: string,
  event: Parameters<AuditLogger['record']>[0]
): Promise<void> {
  try {
    await deps.audit.record(event);
  } catch (error) {
    deps.onAuditFailure?.(error, action);
  }
}

function requirePrivatePollServiceCaller(call: PluginServiceCallContext): asserts call is PluginServiceCallContext & {
  actorIdentityId: string;
  actorWid: string;
} {
  if (!call.actorIdentityId || !call.actorWid) {
    throw privatePollRejected('Host private poll operations require an authoritative actor.');
  }
  if (!ownsPluginDataResource(call.callerOwnedData, POLL_HISTORY_OWNED_DATA_RESOURCE)) {
    throw privatePollRejected(
      `Host private poll operations require a declared ${POLL_HISTORY_OWNED_DATA_RESOURCE} owner.`
    );
  }
}

async function resolvePrivatePollRecipient(
  recipientIdentityId: string,
  requestedDeliveryChatId: string,
  groupWid: string,
  context: Pick<
    PluginServiceRegistrationContext,
    'getCurrentBotWid' | 'getGroupParticipants' | 'resolveIdentityAddress' | 'resolveStableIdentityById'
  >,
  requireCurrentMembership: boolean
): Promise<string> {
  if (
    !context.resolveStableIdentityById
    || !context.resolveIdentityAddress
    || !context.getCurrentBotWid
    || (requireCurrentMembership && !context.getGroupParticipants)
  ) {
    throw privatePollRejected('Authoritative private poll identity or membership resolution is unavailable.');
  }

  let recipient: StableIdentityAddressResolution;
  let botWid: string | undefined;
  try {
    [recipient, botWid] = await Promise.all([
      context.resolveStableIdentityById(recipientIdentityId),
      context.getCurrentBotWid()
    ]);
  } catch (error) {
    throw privatePollRejected('Authoritative private poll recipient resolution failed.', error);
  }
  if (recipient.identityId !== recipientIdentityId || !isPrivateDeliveryChatId(recipient.deliveryChatId)) {
    throw privatePollRejected('The requested private poll recipient has no authoritative private delivery address.');
  }
  const deliveryChatId = requestedDeliveryChatId.trim();
  if (!isPrivateDeliveryChatId(deliveryChatId)) {
    throw privatePollRejected('The requested private poll delivery address is invalid.');
  }
  let requestedRecipient: StableIdentityAddressResolution;
  try {
    requestedRecipient = await context.resolveIdentityAddress(deliveryChatId);
  } catch (error) {
    throw privatePollRejected('The requested private poll delivery address could not be resolved authoritatively.', error);
  }
  if (requestedRecipient.identityId !== recipient.identityId) {
    throw privatePollRejected('The requested private poll delivery address is not owned by the recipient identity.');
  }

  if (requireCurrentMembership && !botWid) {
    throw privatePollRejected('Authoritative WhatsApp bot identity resolution is unavailable.');
  }
  if (botWid) {
    try {
      const bot = await context.resolveIdentityAddress(botWid);
      if (bot.identityId === recipient.identityId) {
        throw privatePollRejected('Refusing to send a private poll to the WhatsApp bot identity.');
      }
    } catch (error) {
      if (error instanceof TransportDeliveryError) {
        throw error;
      }
      throw privatePollRejected('Authoritative WhatsApp bot identity correlation failed.', error);
    }
  }

  if (!requireCurrentMembership) {
    return deliveryChatId;
  }

  let participantWids: string[];
  try {
    participantWids = (await context.getGroupParticipants!(groupWid)).map((participant) => participant.wid);
  } catch (error) {
    throw privatePollRejected('Authoritative originating-group membership resolution failed.', error);
  }
  let participantIdentityIds: string[];
  try {
    participantIdentityIds = await Promise.all(participantWids.map(async (wid) => (
      await context.resolveIdentityAddress!(wid)
    ).identityId));
  } catch (error) {
    throw privatePollRejected('Authoritative originating-group participant resolution failed.', error);
  }
  if (!participantIdentityIds.includes(recipient.identityId)) {
    throw privatePollRejected('The private poll recipient is not a current member of the originating managed group.');
  }
  return deliveryChatId;
}

function privatePollRejected(message: string, cause?: unknown): TransportDeliveryError {
  return new TransportDeliveryError(
    message,
    'not_sent',
    'delivery_rejected',
    cause === undefined ? undefined : { cause }
  );
}

function isPrivateDeliveryChatId(chatId: string): boolean {
  const normalized = chatId.trim().toLowerCase();
  return Boolean(normalized) && !normalized.endsWith('@g.us');
}

function requirePollPublishNotAborted(signal: AbortSignal | undefined, deps: { legacyDoas?: boolean | undefined }): void {
  if (!signal?.aborted) {
    return;
  }
  throw new TransportDeliveryError(
    `${pollLabel(deps)} poll publication was aborted before provider delivery began.`,
    'not_sent',
    'delivery_rejected',
    { cause: signal.reason }
  );
}

async function requireAuthorizedServiceGroup(
  requestedGroupWid: string,
  call: PluginServiceCallContext,
  context: Pick<PluginServiceRegistrationContext, 'coveredGroupsForScope'>,
  options: { allowOutsideScope?: boolean | undefined } = {}
): Promise<{
  groupId: string;
  groupWid: string;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
} | { outsideScope: 'group-left-scope' | 'scope-deleted' }> {
  const authoritativeGroupWid = call.groupWid?.trim().toLowerCase();
  if (
    !authoritativeGroupWid
    || authoritativeGroupWid !== requestedGroupWid.trim().toLowerCase()
  ) {
    throw new TransportDeliveryError(
      'Host poll target must match the authoritative service-call group.',
      'not_sent',
      'delivery_rejected'
    );
  }
  if (!context.coveredGroupsForScope) {
    throw new TransportDeliveryError(
      'Host poll scope-to-group authorization is unavailable.',
      'not_sent',
      'delivery_rejected'
    );
  }
  let coveredGroups: Awaited<ReturnType<NonNullable<
    PluginServiceRegistrationContext['coveredGroupsForScope']
  >>>;
  try {
    coveredGroups = await context.coveredGroupsForScope(call.scopeId);
  } catch (error) {
    if (options.allowOutsideScope && error instanceof UnknownScopeError) {
      return { outsideScope: 'scope-deleted' };
    }
    throw new TransportDeliveryError(
      'Host poll scope-to-group authorization failed before provider delivery began.',
      'not_sent',
      'delivery_rejected',
      { cause: error }
    );
  }
  const matches = coveredGroups.filter(
    (group) => group.groupWid.trim().toLowerCase() === authoritativeGroupWid
  );
  if (matches.length === 0 && options.allowOutsideScope) {
    return { outsideScope: 'group-left-scope' };
  }
  if (matches.length !== 1) {
    throw new TransportDeliveryError(
      'Host poll target is not an authoritative group covered by the service-call scope.',
      'not_sent',
      'delivery_rejected'
    );
  }
  return {
    groupId: matches[0]!.groupId,
    groupWid: matches[0]!.groupWid.trim().toLowerCase(),
    managementMode: matches[0]!.managementMode
  };
}

function parseHostConfig(input: Record<string, unknown>): { enabled: boolean } {
  return { enabled: input.enabled === true };
}

type HostPollCapabilityContext = Pick<PluginServiceRegistrationContext,
  'pluginId' | 'manifest' | 'platform' | 'audit' | 'logger' | 'ephemeralStore' |
  'enabledFor' | 'coveredGroupsForScope' | 'resolveStableIdentityById' |
  'resolveIdentityAddress' | 'getCurrentBotWid' | 'getGroupParticipants'>;

/** Scoped host capability shared by installed plugins; no doas instance is required. */
export function createHostPollCapabilities(context: HostPollCapabilityContext): {
  polls: HostPolls;
  privatePolls: HostPrivatePolls;
} {
  const sender = context.platform.transport;
  const enabledFor = async (_owner: string, scopeId: string) => context.enabledFor(scopeId);
  const configFor = async () => ({ enabled: true });
  const warn = (error: unknown, action: string) => context.logger.warn({ error, action }, 'Host poll audit failed after durable receipt handling');

  async function authorize<Input>(
    request: HostPollEnvelope<Input>,
    inputGroupWid: string,
    requireEnabled = true,
    options: { releaseOutsideScope?: boolean | undefined } = {}
  ): Promise<{
    actorIdentityId: string;
    actorWid: string;
    scopeId: string;
    groupId?: string | undefined;
    groupWid: string;
    outsideScope?: 'group-left-scope' | 'scope-deleted' | undefined;
    call: PluginServiceCallContext;
  }> {
    if (!request.actorIdentityId || !request.scopeId || (requireEnabled && !await context.enabledFor(request.scopeId))) {
      throw privatePollRejected('Poll caller is not enabled in this scope.');
    }
    if (!context.resolveStableIdentityById) throw privatePollRejected('Authoritative poll actor resolution is unavailable.');
    const actor = await context.resolveStableIdentityById(request.actorIdentityId);
    if (actor.identityId !== request.actorIdentityId) throw privatePollRejected('Poll actor identity mismatch.');
    const call: PluginServiceCallContext = {
      callerPluginId: context.pluginId,
      callerOwnedData: context.manifest.ownedData ?? [],
      providerPluginId: context.pluginId,
      serviceId: 'core.poll.v1', method: 'publish',
      scopeId: request.scopeId,
      actorIdentityId: actor.identityId,
      actorWid: actor.canonicalWid,
      ...(request.groupId ? { groupId: request.groupId } : {}),
      groupWid: request.groupWid
    };
    const target = await requireAuthorizedServiceGroup(inputGroupWid, call, context, {
      allowOutsideScope: options.releaseOutsideScope
    });
    if ('outsideScope' in target) {
      // Only a release gets here: the group has left the scope, or the scope was deleted, since
      // the poll ran. The daemon still binds each retained receipt to the plugin that holds it,
      // so the caller can only release its own vote history.
      return { actorIdentityId: actor.identityId, actorWid: actor.canonicalWid, scopeId: request.scopeId,
        groupWid: inputGroupWid.trim().toLowerCase(), outsideScope: target.outsideScope, call };
    }
    if ((requireEnabled && target.managementMode === 'OBSERVE') || (request.groupId && request.groupId !== target.groupId)) {
      throw privatePollRejected('Poll target is not a managed group in this scope.');
    }
    return { actorIdentityId: actor.identityId, actorWid: actor.canonicalWid,
      scopeId: request.scopeId, groupId: target.groupId, groupWid: target.groupWid, call };
  }

  return {
    polls: {
      publish: async (request) => {
        const input = hostPollPublishInputSchema.parse(request.input);
        if (input.sourcePluginId && input.sourcePluginId !== context.pluginId) throw privatePollRejected('Poll source owner mismatch.');
        if (input.historyHoldOwner && (input.historyHoldOwner !== context.pluginId ||
          !ownsPluginDataResource(context.manifest.ownedData, POLL_HISTORY_OWNED_DATA_RESOURCE))) {
          throw privatePollRejected('Poll history hold is not owned by the caller.');
        }
        const scope = await authorize(request, input.groupWid);
        return hostPollPublishOutputSchema.parse(await publishHostPoll({ sender, audit: context.audit, enabledFor, configFor },
          { ...input, ...scope, sourcePluginId: context.pluginId }));
      },
      reconcile: async (request) => {
        const input = hostPollReconcileInputSchema.parse(request.input);
        const scope = await authorize(request, input.groupWid, false);
        return hostPollReconcileOutputSchema.parse(await reconcileHostPoll({ sender }, { ...input, groupWid: scope.groupWid }));
      }
    },
    privatePolls: {
      publish: async (request) => {
        const input = hostPrivatePollPublishInputSchema.parse(request.input);
        const scope = await authorize(request, input.groupWid);
        requirePrivatePollServiceCaller(scope.call);
        const deliveryChatId = await resolvePrivatePollRecipient(input.recipientIdentityId,
          input.recipientDeliveryChatId, scope.groupWid, context, true);
        return hostPrivatePollPublishOutputSchema.parse(await publishHostPrivatePoll({ sender,
          audit: context.audit, onAuditFailure: warn, rateLimiter: context.ephemeralStore,
          enabledFor, configFor }, { ...input, ...scope, sourcePluginId: context.pluginId, deliveryChatId }));
      },
      reconcile: async (request) => {
        const input = hostPrivatePollReconcileInputSchema.parse(request.input);
        const scope = await authorize(request, input.groupWid, false);
        requirePrivatePollServiceCaller(scope.call);
        const deliveryChatId = await resolvePrivatePollRecipient(input.recipientIdentityId,
          input.recipientDeliveryChatId, scope.groupWid, context, false);
        return hostPrivatePollReconcileOutputSchema.parse(await reconcileHostPrivatePoll({ sender,
          audit: context.audit, onAuditFailure: warn }, { ...input, ...scope, sourcePluginId: context.pluginId, deliveryChatId }));
      },
      release: async (request) => {
        const input = hostPrivatePollReleaseInputSchema.parse(request.input);
        // Releasing retained vote history only deletes the caller's own data, so it must also
        // work after the poll's group has left the scope; otherwise that history is never purged.
        const scope = await authorize(request, input.groupWid, false, { releaseOutsideScope: true });
        requirePrivatePollServiceCaller(scope.call);
        const deliveryChatId = await resolvePrivatePollRecipient(input.recipientIdentityId,
          input.recipientDeliveryChatId, scope.groupWid, context, false);
        const released = await releaseHostPrivatePoll({ sender, audit: context.audit, onAuditFailure: warn },
          { ...input, ...scope, sourcePluginId: context.pluginId, deliveryChatId });
        return hostPrivatePollReleaseOutputSchema.parse({ released });
      }
    }
  };
}
