/**
 * Core API 0.3.25. A short member guide for one scope, rendered by the host from the same help data as
 * `/help`: only commands an ordinary member of that scope can use, in the identity's language.
 */
export interface PluginNewcomerGuideInput {
  /** Stable help topic identifiers for change detection, independent of the member's language. */
  result?: 'topicIds' | undefined;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  identityId: string;
  /** The group the newcomer joined; group commands are only listed with a group context. */
  groupId?: string | undefined;
  groupWid?: string | undefined;
  maxEntries?: number | undefined;
  /** Help families to keep (empty or absent keeps every family). */
  includeFamilies?: readonly string[] | undefined;
  /** Help families to leave out. */
  excludeFamilies?: readonly string[] | undefined;
}

export type PluginNewcomerGuideFor = (input: PluginNewcomerGuideInput) => Promise<string[]>;
