import { z } from 'zod';

export const flowOutputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('album'), mediaIds: z.array(z.string().uuid()).min(2).max(10)
    .refine(ids => new Set(ids).size === ids.length, 'Choose distinct staged media IDs.') }).strict(),
  // Retired in Core API 0.3.67: WhatsApp showed it as plain text, never as a table. It still validates, so a plugin
  // built for an older 0.3 keeps working, but the engine sends nothing for it.
  z.object({ kind: z.literal('table'), rows: z.array(z.array(z.string().trim().min(1).max(200).regex(/^[^\r\n]+$/)).min(1).max(8)).min(1).max(32) }).strict()
]);
export type FlowOutput = z.infer<typeof flowOutputSchema>;
export const flowCompletionActionSchema = z.object({
  actionId: z.string().min(1).max(200), version: z.number().int().positive(), input: z.record(z.unknown())
}).strict();
export type FlowCompletionAction = z.infer<typeof flowCompletionActionSchema>;
