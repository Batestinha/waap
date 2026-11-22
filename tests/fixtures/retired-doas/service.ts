import { publishHostPoll, reconcileHostPoll, publishHostPrivatePoll, reconcileHostPrivatePoll, releaseHostPrivatePoll, type HostPollPublisherDeps, type HostPrivatePollPublisherDeps } from '../../../src/platform/polls/hostPolls';
import { TransportDeliveryError } from '../../../src/platform/transport/transportErrors';
import type { PluginServiceRegistrationContext } from '../../../src/platform/pluginRuntime/types';
import type { PluginServiceCallContext } from '../../../src/platform/pluginRuntime/pluginServices';
import type { OutboundSendResult, PollSendReceipt } from '../../../src/platform/transport/transportTypes';
import type { StableIdentityAddressResolution } from '../../../src/platform/identity/identityAddressService';
import {
  ownsPluginDataResource,
  POLL_HISTORY_OWNED_DATA_RESOURCE
} from '../../../src/platform/pluginRuntime/pluginOwnedData';
import {
  DOAS_PRIVATE_POLL_PUBLISH_METHOD,
  DOAS_PRIVATE_POLL_PUBLISH_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_RECONCILE_METHOD,
  DOAS_PRIVATE_POLL_RECONCILE_TIMEOUT_MS,
  DOAS_PRIVATE_POLL_RELEASE_METHOD,
  DOAS_PRIVATE_POLL_RELEASE_TIMEOUT_MS,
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

// Legacy service entry points use the same core implementation while preserving
// the doas audit namespace, configuration gate and receipt ownership.
export type DoasPollPublisherDeps = HostPollPublisherDeps;
export type DoasPrivatePollPublisherDeps = HostPrivatePollPublisherDeps;
export const publishDoasPoll: typeof publishHostPoll = (deps, input) => publishHostPoll({ ...deps, legacyDoas: true }, input);
export const reconcileDoasPoll: typeof reconcileHostPoll = reconcileHostPoll;
export const publishDoasPrivatePoll: typeof publishHostPrivatePoll = (deps, input) => publishHostPrivatePoll({ ...deps, legacyDoas: true }, input);
export const reconcileDoasPrivatePoll: typeof reconcileHostPrivatePoll = (deps, input) => reconcileHostPrivatePoll({ ...deps, legacyDoas: true }, input);
export const releaseDoasPrivatePoll: typeof releaseHostPrivatePoll = (deps, input) => releaseHostPrivatePoll({ ...deps, legacyDoas: true }, input);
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
