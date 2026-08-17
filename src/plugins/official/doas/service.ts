import { createHash } from 'node:crypto';
import type { AuditLogger } from '../../../platform/audit/auditLog';
import { validatePollContent } from '../../../platform/transport/pollContract';
import {
  TransportDeliveryError,
  TransportProviderUnavailableError,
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
import {
  ownsPluginDataResource,
  POLL_HISTORY_OWNED_DATA_RESOURCE
} from '../../../platform/pluginRuntime/pluginOwnedData';
import { parseDoasConfig } from './config';
import { DOAS_PLUGIN_ID } from './manifest';
import {
  DOAS_POLL_PUBLISH_METHOD,
  DOAS_POLL_PUBLISH_TIMEOUT_MS,
  DOAS_POLL_RECONCILE_METHOD,
  DOAS_POLL_RECONCILE_TIMEOUT_MS,
  DOAS_POLL_SERVICE_ID,
  doasPollPublishInputSchema,
  doasPollPublishOutputSchema,
  doasPollReconcileInputSchema,
  doasPollReconcileOutputSchema,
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

export function registerDoasServices(
  context: PluginServiceRegistrationContext
): DoasPollServiceRegistration[] {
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
  }];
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
