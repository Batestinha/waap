import { createHash } from 'node:crypto';
import type { AuditLogger } from '../../../platform/audit/auditLog';
import { validatePollContent } from '../../../platform/transport/pollContract';
import {
  TransportDeliveryError,
  TransportProviderUnavailableError,
  TransportRateLimitError,
  TransportSendConstraintExpiredError
} from '../../../platform/transport/transportErrors';
import type {
  GroupCapabilities,
  OutboundSendResult,
  PollSendReceipt,
  PollSendReceiptOptions,
  SendPollConfig
} from '../../../platform/transport/transportTypes';
import type { PluginServiceRegistrationContext } from '../../../platform/pluginRuntime/types';
import type { PluginServiceCallContext } from '../../../platform/pluginRuntime/pluginServices';
import type { StableIdentityAddressResolution } from '../../../platform/identity/identityAddressService';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import {
  ownsPluginDataResource,
  POLL_HISTORY_OWNED_DATA_RESOURCE
} from '../../../platform/pluginRuntime/pluginOwnedData';
import { parseDoasConfig } from './config';
import { DOAS_PLUGIN_ID } from './manifest';
import {
  DOAS_PRIVATE_POLL_PUBLISH_METHOD,
  DOAS_PRIVATE_POLL_PUBLISH_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_RECONCILE_METHOD,
  DOAS_PRIVATE_POLL_RECONCILE_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_RELEASE_METHOD,
  DOAS_PRIVATE_POLL_RELEASE_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_SENDS_PER_MINUTE,
  DOAS_PRIVATE_POLL_SERVICE_ID,
  DOAS_POLL_PUBLISH_METHOD,
  DOAS_POLL_PUBLISH_TIMEOUT_MS,
  DOAS_POLL_RECONCILE_METHOD,
  DOAS_POLL_RECONCILE_TIMEOUT_MS,
  DOAS_POLL_SERVICE_ID,
  doasPrivatePollPublishInputSchema,
  doasPrivatePollPublishOutputSchema,
  doasPrivatePollReconcileInputSchema,
  doasPrivatePollReconcileOutputSchema,
  doasPrivatePollReleaseInputSchema,
  doasPrivatePollReleaseOutputSchema,
  doasPollPublishInputSchema,
  doasPollPublishOutputSchema,
  doasPollReconcileInputSchema,
  doasPollReconcileOutputSchema,
  type DoasPrivatePollPublishInput,
  type DoasPrivatePollReconcileInput,
  type DoasPrivatePollReleaseInput,
  type DoasPollPublishInput,
  type DoasPollReconcileInput
} from './serviceApi';

export interface DoasPollPublisherDeps {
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
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  now?: (() => Date) | undefined;
}

export async function publishDoasPoll(
  deps: DoasPollPublisherDeps,
  input: DoasPollPublishInput & {
    actorIdentityId: string;
    actorWid: string;
    scopeId: string;
    groupId?: string | undefined;
    signal?: AbortSignal | undefined;
  }
): Promise<OutboundSendResult> {
  let notAfter: Date | undefined;
  try {
    requirePollPublishNotAborted(input.signal);
    notAfter = input.notAfter ? new Date(input.notAfter) : undefined;
    if (!(await deps.enabledFor(DOAS_PLUGIN_ID, input.scopeId))) {
      throw new TransportDeliveryError(
        'official.doas is not enabled for this scope.',
        'not_sent',
        'delivery_rejected'
      );
    }
    const config = parseDoasConfig(await deps.configFor(
      DOAS_PLUGIN_ID,
      input.scopeId,
      input.actorIdentityId
    ));
    if (!config.enabled) {
      throw new TransportDeliveryError(
        'official.doas is disabled for this scope.',
        'not_sent',
        'delivery_rejected'
      );
    }

    const capabilities = await deps.sender.getGroupCapabilities(input.groupWid);
    if (!capabilities.botIsAdmin) {
      throw new TransportDeliveryError(
        'Bot is not a group admin for doas poll publishing.',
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
    requirePollPublishNotAborted(input.signal);
  } catch (error) {
    if (
      error instanceof TransportDeliveryError
      || error instanceof TransportProviderUnavailableError
    ) {
      throw error;
    }
    throw new TransportDeliveryError(
      'Doas poll preflight failed before provider delivery began.',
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
    action: 'doas.poll.published',
    targetJson: {
      pluginId: DOAS_PLUGIN_ID,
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

export async function reconcileDoasPoll(
  deps: Pick<DoasPollPublisherDeps, 'sender'>,
  input: DoasPollReconcileInput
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

export interface DoasPrivatePollPublisherDeps {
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
  onAuditFailure?: ((error: unknown, action: string) => void) | undefined;
  rateLimiter: Pick<PluginEphemeralStore, 'admitRateLimit'>;
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  now?: (() => Date) | undefined;
}

type DoasPrivatePollPublication = DoasPrivatePollPublishInput & {
  actorIdentityId: string;
  actorWid: string;
  sourcePluginId: string;
  scopeId: string;
  groupId?: string | undefined;
  deliveryChatId: string;
  signal?: AbortSignal | undefined;
};

export async function publishDoasPrivatePoll(
  deps: DoasPrivatePollPublisherDeps,
  input: DoasPrivatePollPublication
): Promise<OutboundSendResult> {
  let notAfter: Date | undefined;
  const idempotencyDigest = createHash('sha256')
    .update(`${input.scopeId}\n${input.recipientIdentityId}\n${input.idempotencyKey}`)
    .digest('hex');
  try {
    requirePollPublishNotAborted(input.signal);
    notAfter = input.notAfter ? new Date(input.notAfter) : undefined;
    if (!(await deps.enabledFor(DOAS_PLUGIN_ID, input.scopeId))) {
      throw privatePollRejected('official.doas is not enabled for this scope.');
    }
    const config = parseDoasConfig(await deps.configFor(
      DOAS_PLUGIN_ID,
      input.scopeId,
      input.actorIdentityId
    ));
    if (!config.enabled) {
      throw privatePollRejected('official.doas is disabled for this scope.');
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
        limit: DOAS_PRIVATE_POLL_SENDS_PER_MINUTE
      }, {
        key: `private-poll:sends:${input.scopeId}`,
        limit: DOAS_PRIVATE_POLL_SENDS_PER_MINUTE
      }]
    });
    if (admission === 'rejected') {
      throw new TransportRateLimitError({
        providerId: 'whatsmeow',
        method: 'sendPoll',
        source: 'local_cooldown',
        outcome: 'not_attempted',
        retryAfterMs: 60_000,
        message: 'Doas private poll publishing reached its runtime or scoped safety limit.'
      });
    }

    // This is the provider boundary. There must be no asynchronous work
    // between this cancellation fence and invoking the transport send.
    requirePollPublishNotAborted(input.signal);
  } catch (error) {
    if (
      error instanceof TransportDeliveryError
      || error instanceof TransportProviderUnavailableError
      || error instanceof TransportRateLimitError
    ) {
      throw error;
    }
    throw new TransportDeliveryError(
      'Doas private poll preflight failed before provider delivery began.',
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

  await recordPrivatePollAudit(deps, 'doas.private_poll.published', {
    actorIdentityId: input.actorIdentityId,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    action: 'doas.private_poll.published',
    targetJson: {
      pluginId: DOAS_PLUGIN_ID,
      sourcePluginId: input.sourcePluginId,
      groupWid: input.groupWid,
      recipientIdentityId: input.recipientIdentityId,
      messageId: sent.messageId
    },
    metadataJson: {
      eventKey: `doas:private-poll:${idempotencyDigest}`,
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

export async function reconcileDoasPrivatePoll(
  deps: Pick<DoasPrivatePollPublisherDeps, 'sender' | 'audit' | 'onAuditFailure'>,
  input: DoasPrivatePollReconcileInput & {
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
    await recordPrivatePollAudit(deps, 'doas.private_poll.published', {
      actorIdentityId: input.actorIdentityId,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      action: 'doas.private_poll.published',
      targetJson: {
        pluginId: DOAS_PLUGIN_ID,
        sourcePluginId: input.sourcePluginId,
        groupWid: input.groupWid,
        recipientIdentityId: input.recipientIdentityId,
        messageId: receipt.messageId
      },
      metadataJson: {
        eventKey: `doas:private-poll:${idempotencyDigest}`,
        recoveredFromReceipt: true,
        actorWid: input.actorWid,
        idempotencyKeySha256: createHash('sha256').update(input.idempotencyKey).digest('hex')
      }
    });
  }
  return receipt;
}

export async function releaseDoasPrivatePoll(
  deps: Pick<DoasPrivatePollPublisherDeps, 'sender' | 'audit' | 'onAuditFailure'>,
  input: DoasPrivatePollReleaseInput & {
    actorIdentityId: string;
    actorWid: string;
    sourcePluginId: string;
    scopeId: string;
    groupId?: string | undefined;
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
  await recordPrivatePollAudit(deps, 'doas.private_poll.receipt_released', {
    actorIdentityId: input.actorIdentityId,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    action: 'doas.private_poll.receipt_released',
    targetJson: {
      pluginId: DOAS_PLUGIN_ID,
      sourcePluginId: input.sourcePluginId,
      groupWid: input.groupWid,
      recipientIdentityId: input.recipientIdentityId
    },
    metadataJson: {
      actorWid: input.actorWid,
      released,
      alreadyAbsent: before.status === 'absent',
      idempotencyKeySha256: createHash('sha256').update(input.idempotencyKey).digest('hex')
    }
  });
  return released;
}

async function recordPrivatePollAudit(
  deps: Pick<DoasPrivatePollPublisherDeps, 'audit' | 'onAuditFailure'>,
  action: string,
  event: Parameters<AuditLogger['record']>[0]
): Promise<void> {
  try {
    await deps.audit.record(event);
  } catch (error) {
    deps.onAuditFailure?.(error, action);
  }
}

type DoasPollServiceRegistration = {
  serviceId: typeof DOAS_POLL_SERVICE_ID;
  methods: [{
    name: typeof DOAS_POLL_PUBLISH_METHOD;
    access: 'mutation';
    timeoutMs: typeof DOAS_POLL_PUBLISH_TIMEOUT_MS;
    inputSchema: typeof doasPollPublishInputSchema;
    outputSchema: typeof doasPollPublishOutputSchema;
    handler(input: DoasPollPublishInput, call: PluginServiceCallContext): Promise<OutboundSendResult>;
  }, {
    name: typeof DOAS_POLL_RECONCILE_METHOD;
    access: 'read';
    timeoutMs: typeof DOAS_POLL_RECONCILE_TIMEOUT_MS;
    inputSchema: typeof doasPollReconcileInputSchema;
    outputSchema: typeof doasPollReconcileOutputSchema;
    handler(input: DoasPollReconcileInput, call: PluginServiceCallContext): Promise<PollSendReceipt>;
  }];
};

type DoasPrivatePollServiceRegistration = {
  serviceId: typeof DOAS_PRIVATE_POLL_SERVICE_ID;
  methods: [{
    name: typeof DOAS_PRIVATE_POLL_PUBLISH_METHOD;
    access: 'mutation';
    timeoutMs: typeof DOAS_PRIVATE_POLL_PUBLISH_TIMEOUT_MS;
    inputSchema: typeof doasPrivatePollPublishInputSchema;
    outputSchema: typeof doasPrivatePollPublishOutputSchema;
    handler(input: DoasPrivatePollPublishInput, call: PluginServiceCallContext): Promise<OutboundSendResult>;
  }, {
    name: typeof DOAS_PRIVATE_POLL_RECONCILE_METHOD;
    access: 'read';
    timeoutMs: typeof DOAS_PRIVATE_POLL_RECONCILE_TIMEOUT_MS;
    inputSchema: typeof doasPrivatePollReconcileInputSchema;
    outputSchema: typeof doasPrivatePollReconcileOutputSchema;
    handler(input: DoasPrivatePollReconcileInput, call: PluginServiceCallContext): Promise<PollSendReceipt>;
  }, {
    name: typeof DOAS_PRIVATE_POLL_RELEASE_METHOD;
    access: 'mutation';
    timeoutMs: typeof DOAS_PRIVATE_POLL_RELEASE_TIMEOUT_MS;
    inputSchema: typeof doasPrivatePollReleaseInputSchema;
    outputSchema: typeof doasPrivatePollReleaseOutputSchema;
    handler(input: DoasPrivatePollReleaseInput, call: PluginServiceCallContext): Promise<{ released: boolean }>;
  }];
};

export function registerDoasServices(
  context: PluginServiceRegistrationContext
): [DoasPollServiceRegistration, DoasPrivatePollServiceRegistration] {
  return [{
    serviceId: DOAS_POLL_SERVICE_ID,
    methods: [{
      name: DOAS_POLL_PUBLISH_METHOD,
      access: 'mutation' as const,
      timeoutMs: DOAS_POLL_PUBLISH_TIMEOUT_MS,
      inputSchema: doasPollPublishInputSchema,
      outputSchema: doasPollPublishOutputSchema,
      handler: async (input: DoasPollPublishInput, call: PluginServiceCallContext) => {
        if (!call.actorIdentityId || !call.actorWid) {
          throw new TransportDeliveryError(
            'Doas poll publishing requires an authoritative actor.',
            'not_sent',
            'delivery_rejected'
          );
        }
        if (
          (input.sourcePluginId && input.sourcePluginId !== call.callerPluginId)
          || (input.historyHoldOwner && input.historyHoldOwner !== call.callerPluginId)
        ) {
          throw new TransportDeliveryError(
            'Doas poll source and history ownership must match the authoritative caller plugin.',
            'not_sent',
            'delivery_rejected'
          );
        }
        if (
          input.historyHoldOwner
          && !ownsPluginDataResource(call.callerOwnedData, POLL_HISTORY_OWNED_DATA_RESOURCE)
        ) {
          throw new TransportDeliveryError(
            `Doas poll history retention requires a declared ${POLL_HISTORY_OWNED_DATA_RESOURCE} owner.`,
            'not_sent',
            'delivery_rejected'
          );
        }
        const targetGroup = await requireAuthorizedServiceGroup(input.groupWid, call, context);
        if (targetGroup.managementMode === 'OBSERVE') {
          throw new TransportDeliveryError(
            'Doas poll publishing is unavailable while the target group is in OBSERVE mode.',
            'not_sent',
            'delivery_rejected'
          );
        }
        return publishDoasPoll({
          sender: context.platform.transport,
          audit: context.audit,
          enabledFor: (_pluginId, scopeId) => context.enabledFor(scopeId),
          configFor: (_pluginId, scopeId, actorIdentityId) => context.configFor(scopeId, actorIdentityId)
        }, {
          ...input,
          groupWid: targetGroup.groupWid,
          sourcePluginId: call.callerPluginId,
          actorIdentityId: call.actorIdentityId,
          actorWid: call.actorWid,
          scopeId: call.scopeId,
          groupId: targetGroup.groupId,
          ...(call.signal ? { signal: call.signal } : {})
        });
      }
    }, {
      name: DOAS_POLL_RECONCILE_METHOD,
      access: 'read' as const,
      timeoutMs: DOAS_POLL_RECONCILE_TIMEOUT_MS,
      inputSchema: doasPollReconcileInputSchema,
      outputSchema: doasPollReconcileOutputSchema,
      handler: async (input: DoasPollReconcileInput, call: PluginServiceCallContext) => {
        if (!call.actorIdentityId || !call.actorWid) {
          throw new Error('Doas poll receipt reconciliation requires an authoritative actor.');
        }
        const targetGroup = await requireAuthorizedServiceGroup(input.groupWid, call, context);
        return reconcileDoasPoll(
          { sender: context.platform.transport },
          { ...input, groupWid: targetGroup.groupWid }
        );
      }
    }]
  }, {
    serviceId: DOAS_PRIVATE_POLL_SERVICE_ID,
    methods: [{
      name: DOAS_PRIVATE_POLL_PUBLISH_METHOD,
      access: 'mutation' as const,
      timeoutMs: DOAS_PRIVATE_POLL_PUBLISH_TIMEOUT_MS,
      inputSchema: doasPrivatePollPublishInputSchema,
      outputSchema: doasPrivatePollPublishOutputSchema,
      handler: async (input: DoasPrivatePollPublishInput, call: PluginServiceCallContext) => {
        requirePrivatePollServiceCaller(call);
        const targetGroup = await requireAuthorizedServiceGroup(input.groupWid, call, context);
        if (targetGroup.managementMode === 'OBSERVE') {
          throw privatePollRejected(
            'Doas private poll publishing is unavailable while the originating group is in OBSERVE mode.'
          );
        }
        const deliveryChatId = await resolvePrivatePollRecipient(
          input.recipientIdentityId,
          input.recipientDeliveryChatId,
          targetGroup.groupWid,
          context,
          true
        );
        return publishDoasPrivatePoll({
          sender: context.platform.transport,
          audit: context.audit,
          onAuditFailure: (error, action) => context.logger.warn(
            { error, action },
            'official.doas private poll audit failure did not block durable receipt handling'
          ),
          rateLimiter: context.ephemeralStore,
          enabledFor: (_pluginId, scopeId) => context.enabledFor(scopeId),
          configFor: (_pluginId, scopeId, actorIdentityId) => context.configFor(scopeId, actorIdentityId)
        }, {
          ...input,
          groupWid: targetGroup.groupWid,
          sourcePluginId: call.callerPluginId,
          actorIdentityId: call.actorIdentityId!,
          actorWid: call.actorWid!,
          scopeId: call.scopeId,
          groupId: targetGroup.groupId,
          deliveryChatId,
          ...(call.signal ? { signal: call.signal } : {})
        });
      }
    }, {
      name: DOAS_PRIVATE_POLL_RECONCILE_METHOD,
      access: 'read' as const,
      timeoutMs: DOAS_PRIVATE_POLL_RECONCILE_TIMEOUT_MS,
      inputSchema: doasPrivatePollReconcileInputSchema,
      outputSchema: doasPrivatePollReconcileOutputSchema,
      handler: async (input: DoasPrivatePollReconcileInput, call: PluginServiceCallContext) => {
        requirePrivatePollServiceCaller(call);
        const targetGroup = await requireAuthorizedServiceGroup(input.groupWid, call, context);
        const deliveryChatId = await resolvePrivatePollRecipient(
          input.recipientIdentityId,
          input.recipientDeliveryChatId,
          targetGroup.groupWid,
          context,
          false
        );
        return reconcileDoasPrivatePoll(
          {
            sender: context.platform.transport,
            audit: context.audit,
            onAuditFailure: (error, action) => context.logger.warn(
              { error, action },
              'official.doas private poll audit failure did not block durable receipt handling'
            )
          },
          {
            ...input,
            groupWid: targetGroup.groupWid,
            sourcePluginId: call.callerPluginId,
            actorIdentityId: call.actorIdentityId!,
            actorWid: call.actorWid!,
            scopeId: call.scopeId,
            groupId: targetGroup.groupId,
            deliveryChatId
          }
        );
      }
    }, {
      name: DOAS_PRIVATE_POLL_RELEASE_METHOD,
      access: 'mutation' as const,
      timeoutMs: DOAS_PRIVATE_POLL_RELEASE_TIMEOUT_MS,
      inputSchema: doasPrivatePollReleaseInputSchema,
      outputSchema: doasPrivatePollReleaseOutputSchema,
      handler: async (input: DoasPrivatePollReleaseInput, call: PluginServiceCallContext) => {
        requirePrivatePollServiceCaller(call);
        const targetGroup = await requireAuthorizedServiceGroup(input.groupWid, call, context);
        const deliveryChatId = await resolvePrivatePollRecipient(
          input.recipientIdentityId,
          input.recipientDeliveryChatId,
          targetGroup.groupWid,
          context,
          false
        );
        const released = await releaseDoasPrivatePoll({
          sender: context.platform.transport,
          audit: context.audit,
          onAuditFailure: (error, action) => context.logger.warn(
            { error, action },
            'official.doas private poll audit failure did not block durable receipt handling'
          )
        }, {
          ...input,
          groupWid: targetGroup.groupWid,
          sourcePluginId: call.callerPluginId,
          actorIdentityId: call.actorIdentityId!,
          actorWid: call.actorWid!,
          scopeId: call.scopeId,
          groupId: targetGroup.groupId,
          deliveryChatId
        });
        return { released };
      }
    }]
  }];
}

function requirePrivatePollServiceCaller(call: PluginServiceCallContext): asserts call is PluginServiceCallContext & {
  actorIdentityId: string;
  actorWid: string;
} {
  if (!call.actorIdentityId || !call.actorWid) {
    throw privatePollRejected('Doas private poll operations require an authoritative actor.');
  }
  if (!ownsPluginDataResource(call.callerOwnedData, POLL_HISTORY_OWNED_DATA_RESOURCE)) {
    throw privatePollRejected(
      `Doas private poll operations require a declared ${POLL_HISTORY_OWNED_DATA_RESOURCE} owner.`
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

function requirePollPublishNotAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  throw new TransportDeliveryError(
    'Doas poll publication was aborted before provider delivery began.',
    'not_sent',
    'delivery_rejected',
    { cause: signal.reason }
  );
}

async function requireAuthorizedServiceGroup(
  requestedGroupWid: string,
  call: PluginServiceCallContext,
  context: Pick<PluginServiceRegistrationContext, 'coveredGroupsForScope'>
): Promise<{
  groupId: string;
  groupWid: string;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
}> {
  const authoritativeGroupWid = call.groupWid?.trim().toLowerCase();
  if (
    !authoritativeGroupWid
    || authoritativeGroupWid !== requestedGroupWid.trim().toLowerCase()
  ) {
    throw new TransportDeliveryError(
      'Doas poll target must match the authoritative service-call group.',
      'not_sent',
      'delivery_rejected'
    );
  }
  if (!context.coveredGroupsForScope) {
    throw new TransportDeliveryError(
      'Doas poll scope-to-group authorization is unavailable.',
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
    throw new TransportDeliveryError(
      'Doas poll scope-to-group authorization failed before provider delivery began.',
      'not_sent',
      'delivery_rejected',
      { cause: error }
    );
  }
  const matches = coveredGroups.filter(
    (group) => group.groupWid.trim().toLowerCase() === authoritativeGroupWid
  );
  if (matches.length !== 1) {
    throw new TransportDeliveryError(
      'Doas poll target is not an authoritative group covered by the service-call scope.',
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
