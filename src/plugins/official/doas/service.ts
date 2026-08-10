import { createHash } from 'node:crypto';
import type { AuditLogger } from '../../../platform/audit/auditLog';
import { validatePollContent } from '../../../platform/transport/pollContract';
import type { GroupCapabilities, OutboundSendResult, SendPollConfig } from '../../../platform/transport/transportTypes';
import type { PluginServiceRegistrationContext } from '../../../platform/pluginRuntime/types';
import type { PluginServiceCallContext } from '../../../platform/pluginRuntime/pluginServices';
import { parseDoasConfig } from './config';
import { DOAS_PLUGIN_ID } from './manifest';
import {
  DOAS_POLL_PUBLISH_METHOD,
  DOAS_POLL_SERVICE_ID,
  doasPollPublishInputSchema,
  doasPollPublishOutputSchema,
  type DoasPollPublishInput
} from './serviceApi';

export interface DoasPollPublisherDeps {
  sender: {
    getGroupCapabilities(chatId: string): Promise<GroupCapabilities>;
    sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult>;
  };
  audit: AuditLogger;
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
}

export async function publishDoasPoll(
  deps: DoasPollPublisherDeps,
  input: DoasPollPublishInput & {
    actorIdentityId: string;
    actorWid: string;
    scopeId: string;
    groupId?: string | undefined;
  }
): Promise<OutboundSendResult> {
  if (!(await deps.enabledFor(DOAS_PLUGIN_ID, input.scopeId))) {
    throw new Error('official.doas is not enabled for this scope.');
  }
  const config = parseDoasConfig(await deps.configFor(DOAS_PLUGIN_ID, input.scopeId, input.actorIdentityId));
  if (!config.enabled) {
    throw new Error('official.doas is disabled for this scope.');
  }

  const capabilities = await deps.sender.getGroupCapabilities(input.groupWid);
  if (!capabilities.botIsAdmin) {
    throw new Error('Bot is not a group admin for doas poll publishing.');
  }
  if (!capabilities.canSend) {
    throw new Error('Bot cannot send messages to the target group.');
  }

  const validation = validatePollContent(input.question, input.options);
  if (!validation.titleFits || !validation.optionsFit) {
    throw new Error('Poll content exceeds WhatsApp poll limits.');
  }

  const sent = await deps.sender.sendPoll(input.groupWid, input.question, input.options, {
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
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
      idempotencyKeyProvided: input.idempotencyKey !== undefined,
      ...(input.idempotencyKey
        ? { idempotencyKeySha256: createHash('sha256').update(input.idempotencyKey).digest('hex') }
        : {})
    }
  });

  return sent;
}

export function registerDoasServices(context: PluginServiceRegistrationContext) {
  return [{
    serviceId: DOAS_POLL_SERVICE_ID,
    methods: [{
      name: DOAS_POLL_PUBLISH_METHOD,
      access: 'mutation' as const,
      inputSchema: doasPollPublishInputSchema,
      outputSchema: doasPollPublishOutputSchema,
      handler: (input: DoasPollPublishInput, call: PluginServiceCallContext) => {
        if (!call.actorIdentityId || !call.actorWid) {
          throw new Error('Doas poll publishing requires an authoritative actor.');
        }
        return publishDoasPoll({
          sender: context.platform.transport,
          audit: context.audit,
          enabledFor: (_pluginId, scopeId) => context.enabledFor(scopeId),
          configFor: (_pluginId, scopeId, actorIdentityId) => context.configFor(scopeId, actorIdentityId)
        }, {
          ...input,
          actorIdentityId: call.actorIdentityId,
          actorWid: call.actorWid,
          scopeId: call.scopeId,
          ...(call.groupId ? { groupId: call.groupId } : {})
        });
      }
    }]
  }];
}
