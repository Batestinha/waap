/** Core API 0.3.26. How an identity comes to hold a permission in a scope. */
export type PluginPermissionHolderSource = 'owner' | 'subowner' | 'bot-admin' | 'exception' | 'role';

export interface PluginPermissionHolder {
  identityId: string;
  /** Every way the identity holds the permission there, in a fixed order. */
  via: PluginPermissionHolderSource[];
}

export interface PluginPermissionHoldersInput {
  scopeId: string;
  /** One of the calling plugin's own declared permissions (`requiredPermissions`). */
  permission: string;
}

/**
 * Core API 0.3.26. Who may use one of the calling plugin's own permissions in a scope where the plugin
 * is enabled, by the same rules as the host's command check: the account owner, active subowners, bot
 * admins, and anyone an operator allowed there by an exception or a role. A deny exception in the scope
 * leaves the identity out. Read-only; operators choose the people (for example on the console's Access page).
 */
export type PluginPermissionHoldersForScope = (input: PluginPermissionHoldersInput) => Promise<PluginPermissionHolder[]>;
