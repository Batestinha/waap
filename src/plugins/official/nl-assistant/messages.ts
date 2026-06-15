import type { MessageCatalog } from '../../../platform/i18n';

export const assistantMessages: MessageCatalog = {
  'official.nl-assistant.description': 'Advisory natural-language assistant for managed group operations.',
  'official.nl-assistant.help.family': 'Assistant',
  'official.nl-assistant.help.command': 'Ask capability and operations questions without applying changes.',
  'official.nl-assistant.enabled': 'Assistant advisory mode is enabled for this scope.',
  'official.nl-assistant.disabled': 'Assistant advisory mode is disabled for this scope.',
  'official.nl-assistant.status': 'Assistant enabled={enabled}, mentions={respondToMentions}, advisoryOnly={advisoryOnly}, requireConfirmation={requireConfirmation}, allowCommandExecution={allowCommandExecution}, model={provider}/{model}.',
  'official.nl-assistant.updated': 'Assistant setting updated.',
  'official.nl-assistant.quotaUpdated': 'Assistant quota override updated.',
  'official.nl-assistant.quotaCleared': 'Assistant quota override cleared.',
  'official.nl-assistant.quotaNoOverride': 'No assistant quota override was set for that account.',
  'official.nl-assistant.usageAsk': 'Usage: /assistant ask <question>',
  'official.nl-assistant.usageConfig': 'Usage: /assistant config [key=value ...]',
  'official.nl-assistant.usageQuota': 'Usage: /assistant quota @user daily=20 monthly=500 scopeDaily=200 mode=enforce enabled=true | /assistant quota @user clear'
};
