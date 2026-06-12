import { z } from 'zod';

export const schedulerConfigSchema = z.object({
  enabled: z.boolean().default(false),
  timezone: z.string().default('UTC'),
  quietHours: z.object({
    enabled: z.boolean().default(false),
    start: z.string().default('22:00'),
    end: z.string().default('07:00'),
    lockGroup: z.boolean().default(false)
  }).default({}),
  limits: z.object({
    maxSchedulesPerScope: z.number().int().positive().default(50),
    maxMessageLength: z.number().int().positive().default(2000)
  }).default({})
}).strict();

export type SchedulerConfig = z.infer<typeof schedulerConfigSchema>;

export function parseSchedulerConfig(input: unknown): SchedulerConfig {
  return schedulerConfigSchema.parse(input);
}
