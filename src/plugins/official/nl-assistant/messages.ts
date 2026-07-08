import type { MessageCatalog } from '../../../platform/i18n';

export const assistantMessages: MessageCatalog = {
  'official.nl-assistant.description': 'Natural-language assistant for managed group operations.',
  'official.nl-assistant.help.family': 'Assistant',
  'official.nl-assistant.help.command': 'Ask scoped group or platform operations questions with audited assistant tools.',
  'official.nl-assistant.enabled': 'Assistant natural-language mode is enabled for this scope.',
  'official.nl-assistant.disabled': 'Assistant natural-language mode is disabled for this scope.',
  'official.nl-assistant.status': 'Assistant enabled={enabled}, mentions={respondToMentions}, requireConfirmation={requireConfirmation}, allowCommandExecution={allowCommandExecution}, provider={provider}, endpoint={endpoint}.',
  'official.nl-assistant.updated': 'Assistant setting updated.',
  'official.nl-assistant.quotaUpdated': 'Assistant quota override updated.',
  'official.nl-assistant.quotaCleared': 'Assistant quota override cleared.',
  'official.nl-assistant.quotaNoOverride': 'No assistant quota override was set for that account.',
  'official.nl-assistant.usageAsk': 'Usage: /assistant ask <question>',
  'official.nl-assistant.usagePlatform': 'Usage: /assistant platform <question>',
  'official.nl-assistant.usageConfig': 'Usage: /assistant config [key=value ...]',
  'official.nl-assistant.usageQuota': 'Usage: /assistant quota @user daily=20 monthly=500 scopeDaily=200 mode=enforce enabled=true | /assistant quota @user clear',
  'official.nl-assistant.invalidQuotaConfig': 'Invalid assistant quota config: {reason}',
  'official.nl-assistant.questionTooLong': 'Question is too long. Limit={limit} characters.',
  'official.nl-assistant.approval.confirm': 'Confirm',
  'official.nl-assistant.approval.cancel': 'Cancel',
  'official.nl-assistant.approval.question': 'Confirm assistant tool execution?\n{calls}',
  'official.nl-assistant.approval.cancelled': 'Assistant tool execution cancelled.',
  'official.nl-assistant.approval.wrongRequester': 'Assistant tool execution was not confirmed by the original requester.',
  'official.nl-assistant.approval.needsConfirmation': '{tool} requires confirmation.',
  'official.nl-assistant.approval.executed': 'Assistant executed {count} approved tool(s).',
  'official.nl-assistant.approval.summary': '{header}\n{results}',
  'official.nl-assistant.approval.resultLine': '- {tool}: {status} {content}'
};
