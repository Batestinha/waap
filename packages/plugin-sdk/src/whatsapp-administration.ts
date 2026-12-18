import type { CommunityGroupSuggestion } from './transport';

export type WhatsAppAdministrationOperation =
  | { kind: 'reports' }
  | { kind: 'report'; messageId: string }
  | { kind: 'advanced-chat-privacy'; enabled: boolean }
  | { kind: 'past-members' }
  | { kind: 'attach-group'; childGroupWid: string; visibility: 'visible' | 'hidden' }
  | { kind: 'subgroup-suggestions' }
  | { kind: 'decide-subgroup-suggestion'; decision: 'approve' | 'reject'; childGroupWid: string; creatorWid: string };

export type WhatsAppAdministrationResult =
  | { kind: 'reports'; messageIds: string[] }
  | { kind: 'past-members'; windowDays: number; items: Array<{ wid: string; at: string; reason: string }> }
  | { kind: 'subgroup-suggestions'; items: CommunityGroupSuggestion[] }
  | { kind: 'completed' | 'unconfirmed' | 'already-absent' };

/** Call from an authorized command with the group and Shared Settings resolved by the command router. */
export type PluginWhatsAppAdministration = (input: {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  groupWid: string;
  actorIdentityId: string;
  operation: WhatsAppAdministrationOperation;
  signal?: AbortSignal | undefined;
}) => Promise<WhatsAppAdministrationResult>;
