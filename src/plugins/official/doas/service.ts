import type { AuditLogger } from '../../../platform/audit/auditLog';
import type { GroupCapabilities, OutboundSendResult, PollContentValidation, SendPollConfig } from '../../../platform/transport/transportTypes';
import type { PluginServiceRegistrationContext } from '../../../platform/pluginRuntime/types';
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
    validatePollContent(question: string, options: string[]): Promise<PollContentValidation>;
    sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult>;
  };
  audit: AuditLogger;
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string, actorWid?: string | undefined): Promise<Record<string, unknown>>;
}

export async function publishDoasPoll(
  deps: DoasPollPublisherDeps,
  input: DoasPollPublishInput
): Promise<OutboundSendResult> {
  if (!(await deps.enabledFor(DOAS_PLUGIN_ID, input.scopeId))) {
    throw new Error('official.doas is not enabled for this scope.');
  }
  const config = parseDoasConfig(await deps.configFor(DOAS_PLUGIN_ID, input.scopeId, input.actorWid));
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

  const validation = await deps.sender.validatePollContent(input.question, input.options);
  if (!validation.titleFits || !validation.optionsFit) {
    throw new Error('Poll content exceeds WhatsApp poll limits.');
  }

  const sent = await deps.sender.sendPoll(input.groupWid, input.question, input.options, {
    allowMultipleAnswers: input.allowMultipleAnswers ?? false
  });

  await deps.audit.record({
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
      actorWid: input.actorWid,
      reason: input.reason,
      allowMultipleAnswers: input.allowMultipleAnswers ?? false,
      optionCount: input.options.length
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
      handler: (input: DoasPollPublishInput) =>
        publishDoasPoll({
          sender: context.platform.transport,
          audit: context.audit,
          enabledFor: (_pluginId, scopeId) => context.enabledFor(scopeId),
          configFor: (_pluginId, scopeId, actorWid) => context.configFor(scopeId, actorWid)
        }, input)
    }]
  }];
}
