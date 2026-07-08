import type { MessageCatalog } from '../../../platform/i18n';

export const moderationMessages: MessageCatalog = {
  'official.moderation-basic.description': 'Basic deterministic group moderation.',
  'official.moderation-basic.help.family': 'Moderation',
  'official.moderation-basic.help.command': 'Manage deterministic moderation rules and actions.',
  'official.moderation-basic.warned': 'Warning recorded for {user}: {reason}',
  'official.moderation-basic.pardoned': 'Warning removed for {user}.',
  'official.moderation-basic.none': 'No moderation warnings found.',
  'official.moderation-basic.locked': 'Group message sending lock requested.',
  'official.moderation-basic.unlocked': 'Group message sending unlock requested.',
  'official.moderation-basic.updated': 'Moderation setting updated.',
  'official.moderation-basic.testClean': 'No moderation rules matched.',
  'official.moderation-basic.usageSet': 'Usage: /mod set <key> <value>',
  'official.moderation-basic.noBannedPhrases': 'No banned phrases configured.',
  'official.moderation-basic.bannedPhraseAdded': 'Banned phrase added.',
  'official.moderation-basic.bannedPhraseRemoved': 'Banned phrase removed.',
  'official.moderation-basic.usageBanned': 'Usage: /mod banned list|add|remove <phrase>',
  'official.moderation-basic.usageWarn': 'Usage: /mod warn <userWid-or-mention> <reason>',
  'official.moderation-basic.usagePardon': 'Usage: /mod pardon <userWid-or-mention> [warningId]',
  'official.moderation-basic.usageWarnings': 'Usage: /mod warnings <userWid-or-mention>',
  'official.moderation-basic.usageDomain': 'Usage: /mod {command} <domain>',
  'official.moderation-basic.warningAction': 'Warning for {user}: {reason}',
  'official.moderation-basic.status': 'Moderation enabled={enabled}, dryRun={dryRun}, linkPolicy={linkPolicy}, bannedPhrasePolicy={bannedPhrasePolicy}, mediaPolicy={mediaPolicy}.'
};
