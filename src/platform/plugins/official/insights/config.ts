import { z } from 'zod';

export const insightsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  collect: z.object({
    messages: z.boolean().default(true),
    participants: z.boolean().default(true),
    perUserActivity: z.boolean().default(true)
  }).default({}),
  privacy: z.object({
    storeMessageText: z.boolean().default(false),
    hashUserIds: z.boolean().default(false)
  }).default({}),
  reports: z.object({
    weeklyEnabled: z.boolean().default(false),
    weeklyDay: z.string().default('mon'),
    weeklyTime: z.string().default('09:00')
  }).default({})
}).strict();

export type InsightsConfig = z.infer<typeof insightsConfigSchema>;

export function parseInsightsConfig(input: unknown): InsightsConfig {
  return insightsConfigSchema.parse(input);
}
