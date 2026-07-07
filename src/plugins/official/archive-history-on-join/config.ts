import { z } from 'zod';

export const archiveHistoryOnJoinConfigSchema = z.object({
  enabled: z.boolean().default(false),
  sendOnJoin: z.boolean().default(true),
  sendOnAdd: z.boolean().default(true),
  sendOnApproval: z.boolean().default(true),
  ensureArchivePolicy: z.boolean().default(true),
  introText: z.string().default('Here is the archived history for this group.'),
  dedupeTtlSeconds: z.number().int().positive().default(86_400)
}).default({});

export type ArchiveHistoryOnJoinConfig = z.infer<typeof archiveHistoryOnJoinConfigSchema>;

export function parseArchiveHistoryOnJoinConfig(value: unknown): ArchiveHistoryOnJoinConfig {
  return archiveHistoryOnJoinConfigSchema.parse(value);
}
