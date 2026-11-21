/**
 * Core API 0.3.24. A moderation standing recorded by a plugin through `member.setStanding`.
 * Standings say nothing about WhatsApp membership; host features decide what each one means.
 */
export type PluginMemberStandingValue = 'suspended' | 'expelled';

export interface PluginMemberStanding {
  identityId: string;
  standing: PluginMemberStandingValue;
  pluginId: string;
  caseRef: string;
  startedAt: Date;
  endsAt?: Date | undefined;
}

export type PluginMemberStandingsForScope = (scopeId: string) => Promise<PluginMemberStanding[]>;
