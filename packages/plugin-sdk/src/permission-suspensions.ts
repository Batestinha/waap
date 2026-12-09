/**
 * Core API 0.3.77. Permissions revoked by plugins ("suspensions") and enforced by the host.
 *
 * A suspension says: inside the chats covered by the executing plugin's scope and its descendant scopes,
 * this identity may not use these permissions, whatever its roles, exceptions and membership say, until the
 * suspension ends or the plugin restores it. The permissions may belong to any installed plugin, the recording
 * plugin included. The host checks every command, workflow and tool that needs one of them.
 *
 * The host refuses to record one:
 * - unless an operator lets plugins revoke permissions on this bot (console Access page, off by default);
 * - for the bot's owner or a subowner (and one recorded earlier stops counting once its person is appointed);
 * - for a permission no installed plugin declares, or one of the host's governance permissions
 *   (`permission.*`, `plugin.*` management, audit, ops, scope management);
 * - for a permission whose plugin is enabled nowhere in the scope's tree.
 *
 * Suspensions never change the operator's roles and exceptions: restoring one gives back exactly what the
 * person had. Operators see every suspension on the Access page and can restore any of them.
 */
export const MAX_SUSPENDED_PERMISSIONS = 32;

export interface PluginPermissionSuspension {
  identityId: string;
  ref: string;
  /** The suspended permissions, such as `plugin.event-manager.create`. */
  permissions: string[];
  reason: string;
  startedAt: Date;
  /** Absent for a suspension that lasts until it is restored. */
  endsAt?: Date | undefined;
}

/** The calling plugin's own active suspensions in a scope where it is enabled. */
export type PluginPermissionSuspensionsForScope = (
  scopeId: string,
  filter?: { identityId?: string | undefined; permission?: string | undefined }
) => Promise<PluginPermissionSuspension[]>;

/** A permission that may be suspended in a scope, with readable names for people choosing one. */
export interface PluginSuspendablePermission {
  permission: string;
  /** The plugin that declares the permission. */
  pluginId: string;
  pluginName: string;
  /** The title of the plugin's operation that uses this permission, when it declares one. */
  title?: string | undefined;
}

export interface PluginSuspendablePermissions {
  /** False until an operator lets plugins suspend permissions on this bot; `permission.suspend` is refused until then. */
  allowed: boolean;
  permissions: PluginSuspendablePermission[];
}

/** What the calling plugin could suspend in a scope where it is enabled. */
export type PluginSuspendablePermissionsForScope = (scopeId: string) => Promise<PluginSuspendablePermissions>;
