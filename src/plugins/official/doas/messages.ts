import type { MessageCatalog } from '../../../platform/i18n';

export const doasMessages: MessageCatalog = {
  'official.doas.description': 'Scoped WhatsApp group administration through bot-mediated admin actions.',
  'official.doas.help.family': 'Do As',
  'official.doas.help.command': 'Ask the bot to perform a scoped WhatsApp group admin action.',
  'official.doas.disabled': 'Do-as admin actions are disabled for this scope.',
  'official.doas.confirmRequired': 'Add --confirm to run this high-risk action.',
  'official.doas.deleteReplyRequired': 'Reply to a message with /doas delete.',
  'official.doas.userRequired': 'Provide a user WID or mention.',
  'official.doas.textRequired': 'Provide text for this action.',
  'official.doas.groupTargetRequired': 'This command needs a managed group target.',
  'official.doas.groupChatFlagPrivateOnly': 'Use --chat only from a private chat.',
  'official.doas.fanoutDisabled': 'Community fan-out is disabled for this scope.',
  'official.doas.fanoutPermissionDenied': 'You do not have permission to run community fan-out.',
  'official.doas.fanoutNoTargets': 'No enrolled community child groups matched this fan-out request.',
  'official.doas.fanoutTooMany': 'Fan-out matched {count} groups, above the configured limit of {limit}.',
  'official.doas.fanoutUnsupported': 'This action cannot be fanned out.',
  'official.doas.botTargetProtected': 'Refusing to demote, remove, or otherwise destructively target the WhatsApp session.',
  'official.doas.linkedParentRequired': 'This action needs a community-inherited child group target.',
  'official.doas.usage': 'Usage: /doas status|lock|unlock|delete|approve|reject|add|remove|promote|demote|subject|description|info-lock|info-unlock|revoke-invite|unlink-community|leave|decommission-group|decommission-community|decommission-community-children [--chat name-or-id] [--fanout children|all] [--confirm] ...',
  'official.doas.planned': 'Queued {action} for {count} group(s).',
  'official.doas.status': 'doas enabled={enabled} confirmHighRisk={confirmHighRisk} fanout={fanout} maxFanout={maxFanout} target={target} botAdmin={botAdmin}'
};
