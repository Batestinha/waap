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
  'official.moderation-basic.status': 'Moderation enabled={enabled}, dryRun={dryRun}, linkPolicy={linkPolicy}, bannedPhrasePolicy={bannedPhrasePolicy}, mediaPolicy={mediaPolicy}.'
};
