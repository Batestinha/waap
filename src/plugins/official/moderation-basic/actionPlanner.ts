import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { TranslateFn } from '../../../platform/i18n';
import type { ModerationConfig } from './config';
import type { ModerationViolation } from './ruleEngine';

export function planModerationActions(input: {
  config: ModerationConfig;
  scopeId: string;
  groupWid: string;
  actorWid: string;
  messageId: string;
  warningCount: number;
  violation: ModerationViolation;
  t?: TranslateFn | undefined;
}): PluginAction[] {
  const actions: PluginAction[] = [{
    type: 'audit.record',
    action: 'moderation.violation.detected',
    targetJson: {
      scopeId: input.scopeId,
      userWid: input.actorWid,
      messageId: input.messageId,
      source: input.violation.source
    },
    metadataJson: {
      reason: input.violation.reason,
      policy: input.violation.policy,
      dryRun: input.config.dryRun
    }
  }];

  if (input.config.dryRun || input.violation.policy === 'audit') {
    return actions;
  }

  if (input.violation.policy === 'warn' || input.violation.policy === 'delete-and-warn') {
    actions.push({
      type: 'message.sendText',
      chatId: input.groupWid,
      text: input.t?.('official.moderation-basic.warningAction', {
        user: input.actorWid,
        reason: input.violation.reason
      }) ?? `Warning for ${input.actorWid}: ${input.violation.reason}`
    });
  }

  if (input.violation.policy === 'delete' || input.violation.policy === 'delete-and-warn') {
    actions.push({
      type: 'message.delete',
      messageId: input.messageId,
      reason: input.violation.reason
    });
  }

  if (input.violation.policy === 'remove-after-warning-limit' && input.warningCount >= input.config.warningLimit) {
    actions.push({
      type: 'group.removeParticipant',
      groupWid: input.groupWid,
      userWid: input.actorWid,
      reason: `Warning limit reached: ${input.violation.reason}`
    });
  }

  return actions;
}
