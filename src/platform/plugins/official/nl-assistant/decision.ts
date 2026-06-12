import { z } from 'zod';

export const assistantDecisionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('answer'),
    text: z.string().min(1).max(4000)
  }).strict(),
  z.object({
    kind: z.literal('clarify'),
    question: z.string().min(1).max(1000)
  }).strict(),
  z.object({
    kind: z.literal('proposal'),
    summary: z.string().min(1).max(4000),
    proposedCommands: z.array(z.string().regex(/^\/[A-Za-z][A-Za-z0-9_-]*(?:\s+.*)?$/)).max(12),
    requiresConfirmation: z.boolean()
  }).strict(),
  z.object({
    kind: z.literal('refusal'),
    reason: z.string().min(1).max(2000)
  }).strict()
]);

export type AssistantDecision = z.infer<typeof assistantDecisionSchema>;

export function parseAssistantDecision(input: unknown): AssistantDecision {
  return assistantDecisionSchema.parse(input);
}
