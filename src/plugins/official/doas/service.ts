import type { AuditLogger } from '../../../platform/audit/auditLog';
import type { OutboundSendResult, TransportAdapter } from '../../../platform/transport/transportTypes';
import { parseDoasConfig } from './config';
import { DOAS_PLUGIN_ID } from './manifest';

export interface DoasPollPublishInput {
  actorWid: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid: string;
  question: string;
  options: string[];
  allowMultipleAnswers?: boolean | undefined;
  reason?: string | undefined;
  sourcePluginId?: string | undefined;
}

export interface DoasPollPublisherDeps {
  transport: TransportAdapter;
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

  const capabilities = await deps.transport.getGroupCapabilities(input.groupWid);
  if (!capabilities.botIsAdmin) {
    throw new Error('Bot is not a group admin for doas poll publishing.');
  }
  if (!capabilities.canSend) {
    throw new Error('Bot cannot send messages to the target group.');
  }

  const validation = await deps.transport.validatePollContent(input.question, input.options);
  if (!validation.titleFits || !validation.optionsFit) {
    throw new Error('Poll content exceeds WhatsApp poll limits.');
  }

  const sent = await deps.transport.sendPoll(input.groupWid, input.question, input.options, {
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
