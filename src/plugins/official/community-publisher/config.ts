import { z } from 'zod';

const groupWidSchema = z.string()
  .trim()
  .regex(/^[^\s@]+@g\.us$/i)
  .transform((value) => value.toLowerCase());

export const publisherConfigSchema = z.object({
  enabled: z.boolean().default(false),
  announcementGroupWid: groupWidSchema.nullable().default(null),
  allowMentions: z.boolean().default(true),
  attribution: z.enum(['prefix', 'footer']).default('prefix'),
  defaultTimezone: z.string().min(1).max(80).default('UTC'),
  limits: z.object({
    maxPollOptions: z.number().int().min(2).max(12).default(10),
    maxQuestionLength: z.number().int().positive().max(1000).default(280),
    maxTextLength: z.number().int().positive().max(5000).default(2000),
    maxEventTitleLength: z.number().int().positive().max(300).default(120),
    maxDescriptionLength: z.number().int().positive().max(5000).default(1200),
    maxLocationLength: z.number().int().positive().max(500).default(160)
  }).default({})
}).strict();

export type PublisherConfig = z.infer<typeof publisherConfigSchema>;
export type PublisherAttribution = PublisherConfig['attribution'];

export function parsePublisherConfig(input: unknown): PublisherConfig {
  return publisherConfigSchema.parse(input);
}

export function parseGroupWid(input: string): string | undefined {
  const parsed = groupWidSchema.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}
