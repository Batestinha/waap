export const DEFAULT_PERMISSION_ACTIONS = [
  'audit.read',
  'group.scope.manage',
  'ops.read',
  'ops.retry',
  'assistant.allowed',
  'plugin.enable',
  'plugin.configure',
  'plugin.install',
  'plugin.update',
  'plugin.remove',
  'plugin.trust',
  'permission.grant',
  'permission.revoke',
  'permission.inspect'
] as const;

export type PermissionAction = (typeof DEFAULT_PERMISSION_ACTIONS)[number];

export const DEFAULT_ROLES = [
  'subowner',
  'scope_admin',
  'trusted_member',
  'member',
  'guest'
] as const;

export type DefaultRole = (typeof DEFAULT_ROLES)[number];

export const ROLE_DESCRIPTIONS: Record<DefaultRole, string> = {
  subowner: 'Global delegated operator with broad bot management permissions.',
  scope_admin: 'Manager for a logical scope and enrolled groups.',
  trusted_member: 'Trusted participant with elevated non-admin actions.',
  member: 'Regular enrolled member.',
  guest: 'Untrusted or unknown participant.'
};

export const ROLE_PERMISSION_GRANTS: Record<DefaultRole, PermissionAction[]> = {
  subowner: [...DEFAULT_PERMISSION_ACTIONS],
  scope_admin: [
    'assistant.allowed',
    'group.scope.manage',
    'plugin.enable',
    'plugin.configure',
    'permission.grant',
    'permission.revoke',
    'permission.inspect'
  ],
  trusted_member: [],
  member: [],
  guest: []
};
