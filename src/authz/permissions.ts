export const DEFAULT_PERMISSION_ACTIONS = [
  'group.scope.manage',
  'feature.enable',
  'feature.configure',
  'permission.grant',
  'permission.revoke',
  'permission.inspect',
  'poll.create',
  'poll.close',
  'poll.read_results',
  'poll.cancel',
  'event.create',
  'event.edit',
  'event.cancel',
  'event.export_ics',
  'gallery.link_account',
  'gallery.upload',
  'gallery.approve',
  'gallery.manage_album',
  'mod.warn',
  'mod.remove_member',
  'mod.revoke_invite',
  'mod.lock_group',
  'mod.unlock_group',
  'tag.assign',
  'tag.revoke'
] as const;

export type PermissionAction = (typeof DEFAULT_PERMISSION_ACTIONS)[number];

export const DEFAULT_ROLES = [
  'subowner',
  'scope_admin',
  'group_sudoer',
  'event_manager',
  'gallery_curator',
  'poll_manager',
  'moderator',
  'trusted_member',
  'member',
  'guest'
] as const;

export type DefaultRole = (typeof DEFAULT_ROLES)[number];

export const ROLE_DESCRIPTIONS: Record<DefaultRole, string> = {
  subowner: 'Global delegated operator with broad bot management permissions.',
  scope_admin: 'Manager for a logical scope and enrolled groups.',
  group_sudoer: 'Trusted user allowed to request bot-mediated group admin actions.',
  event_manager: 'Can create and manage events and calendar feeds.',
  gallery_curator: 'Can approve and manage gallery uploads and albums.',
  poll_manager: 'Can create and close polls.',
  moderator: 'Can warn and moderate group members within policy limits.',
  trusted_member: 'Trusted participant with elevated non-admin actions.',
  member: 'Regular enrolled member.',
  guest: 'Untrusted or unknown participant.'
};

export const ROLE_PERMISSION_GRANTS: Record<DefaultRole, PermissionAction[]> = {
  subowner: [...DEFAULT_PERMISSION_ACTIONS],
  scope_admin: [
    'group.scope.manage',
    'feature.enable',
    'feature.configure',
    'permission.grant',
    'permission.revoke',
    'permission.inspect',
    'poll.create',
    'poll.close',
    'poll.read_results',
    'event.create',
    'event.edit',
    'event.cancel',
    'event.export_ics',
    'gallery.approve',
    'gallery.manage_album',
    'mod.warn',
    'tag.assign',
    'tag.revoke'
  ],
  group_sudoer: ['mod.warn', 'mod.remove_member', 'mod.revoke_invite', 'mod.lock_group', 'mod.unlock_group'],
  event_manager: ['event.create', 'event.edit', 'event.cancel', 'event.export_ics', 'poll.create', 'poll.read_results'],
  gallery_curator: ['gallery.link_account', 'gallery.upload', 'gallery.approve', 'gallery.manage_album'],
  poll_manager: ['poll.create', 'poll.close', 'poll.read_results', 'poll.cancel'],
  moderator: ['mod.warn', 'mod.remove_member', 'tag.assign', 'tag.revoke'],
  trusted_member: ['gallery.upload', 'poll.read_results', 'event.export_ics'],
  member: ['event.export_ics', 'gallery.upload'],
  guest: []
};
