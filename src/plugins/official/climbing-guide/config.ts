import { z } from 'zod';

export const climbingGuideConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxResults: z.number().int().min(1).max(20).default(5),
  showCoordinates: z.boolean().default(true),
  attributionFooter: z.boolean().default(true),
  allowOnlineImports: z.boolean().default(false),
  maxImportBytes: z.number().int().min(1024).max(5 * 1024 * 1024).default(512 * 1024)
}).strict();

export type ClimbingGuideConfig = z.infer<typeof climbingGuideConfigSchema>;

export function parseClimbingGuideConfig(input: unknown): ClimbingGuideConfig {
  return climbingGuideConfigSchema.parse(input);
}
