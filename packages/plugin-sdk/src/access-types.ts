export type AccessPlane = 'bot_admin' | 'group_admin' | 'group_member';
export type CurrentManagedGroupMembershipMode = 'current_group' | 'effective_scope';
export type KnownAccountType = 'bot_admin' | 'bot_group' | 'bot_contact';

/** Called only for this plugin's own actions. Admin status applies to the specific group, never the entire unit. */
export interface PluginAuthorization {
  authorizeAction?(request: {
    actorIdentityId: string;
    action: string;
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    targetWid?: string | undefined;
    /** Profile settings of the action owner, without identity overrides. */
    profileConfig: unknown;
    /** Current membership of at least one group that this bot serves in the unit. */
    scopeMember: boolean;
    groupMember: boolean;
    groupAdmin: boolean;
    databases?: import('./database').PluginDatabaseRegistry | undefined;
  }): boolean | Promise<boolean>;
}
