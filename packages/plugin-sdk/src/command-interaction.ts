import { z } from 'zod';

/** Who benefits from an exchange, independently of where it was invoked. */
export const commandAudienceSchema = z.enum(['requester', 'invoking_chat', 'target_group']);
export type CommandAudience = z.infer<typeof commandAudienceSchema>;

export const commandInteractionPolicySchema = z.object({
  kind: z.enum(['immediate', 'brief', 'guided']),
  conversationAudience: commandAudienceSchema,
  resultAudience: commandAudienceSchema
}).strict();
export type CommandInteractionPolicy = z.infer<typeof commandInteractionPolicySchema>;

/** Host-issued context; plugins pass it through without changing requester or origin. */
export interface CommandConversationContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  id: string;
  runtimeBindingId: string;
  actorIdentityId: string;
  originChatId: string;
  originContext: 'private' | 'group';
  originMessageId?: string | undefined;
  targetGroupWid?: string | undefined;
  requesterChatId: string;
  requesterMentionWid?: string | undefined;
  policy: CommandInteractionPolicy;
}

/** A round is one delivered question and its answer, not each transport chunk. */
export const GROUP_CLARIFICATION_ROUNDS = 2;

export function interactionNeedsPrivateChat(policy: CommandInteractionPolicy, groupRounds: number): boolean {
  if (policy.kind === 'brief') return groupRounds >= GROUP_CLARIFICATION_ROUNDS;
  return policy.conversationAudience === 'requester';
}

export function commandInteractionPolicy(input: CommandInteractionPolicy): CommandInteractionPolicy {
  return commandInteractionPolicySchema.parse(input);
}
