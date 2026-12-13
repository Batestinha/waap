export type AccessPlane = 'bot_admin' | 'group_admin' | 'group_member';
export type CurrentManagedGroupMembershipMode = 'current_group' | 'effective_scope';
export type KnownAccountType = 'bot_admin' | 'bot_group' | 'bot_contact';

/** Called only for this plugin's own actions. Admin status applies to the specific group, never the entire unit. */
export interface PluginAuthorization {
  authorizeAction?(request: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    targetWid?: string | undefined;
    /** Profile settings of the action owner, without identity overrides. */
    profileConfig: unknown;
    groupMember: boolean;
    groupAdmin: boolean;
    databases?: import('./database').PluginDatabaseRegistry | undefined;
  }): boolean | Promise<boolean>;
}
