/**
 * `chat.serving` (USER 12-11): who serves one chat, for the read-only WABP part of its Settings. Every crew (and solo
 * bot) with a member in the chat, its members nested under it, and the Bot Profiles each member uses there. For a
 * person, each bot's profile contexts (one per group, every profile of each community, private-only ones) and the
 * remembered ask-once choices. Editing lives in the Roster and on the Bot Profiles page.
 */

export type ServingStanding = 'employer' | 'worker' | 'solo';
export type ServingDeparture = 'left' | 'removed' | 'dismantled';

export interface ServingProfile {
  id: string;
  name: string;
  /**
   * Groups: `direct` (assigned to the chat), `community` (the chat follows its community's profile).
   * People: `group`, `community` or `private` (the context the profile comes from).
   */
  source: 'direct' | 'community' | 'group' | 'private';
  /** People: the group or community the context comes from. */
  via?: string | undefined;
}

export interface ServingMember {
  bindingId: string;
  name: string;
  standing: ServingStanding;
  /** Groups: in the group. People: the bot has a private chat with them. */
  present: boolean;
  departure?: ServingDeparture | undefined;
  /** It answers here. */
  acts: boolean;
  standsAside: boolean;
  profiles: ServingProfile[];
  /** The language this bot uses here and where it comes from. */
  language?: { code: string; source: 'chat' | 'person' | 'profile' | 'account' } | undefined;
  /** People: what the bot asked once and remembers, per plugin. */
  choices?: Array<{ pluginId: string; label: string; expiresAt: string }> | undefined;
}

export interface ServingCrew {
  /** The crew's id, or the solo bot's binding. */
  key: string;
  crewId: string | null;
  name: string;
  solo: boolean;
  distribution?: 'crewOrder' | 'synergetic' | undefined;
  members: ServingMember[];
}

export interface ChatServing {
  chatId: string;
  kind: 'person' | 'group' | 'community';
  identityId?: string | null | undefined;
  unit?: { id: string; kind: 'COMMUNITY' | 'GROUP'; name: string; origin: string | null; rootChatId: string | null } | undefined;
  fixture: { fixture: boolean; reason: 'marked' | 'community' | 'canary' | null; source: 'operator' | 'creation' | 'grandfathered' | null };
  crews: ServingCrew[];
}
