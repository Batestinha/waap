import { z } from 'zod';

export const moderationPolicySchema = z.enum([
  'off',
  'audit',
  'warn',
  'delete',
  'delete-and-warn',
  'remove-after-warning-limit'
]);

export const moderationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  dryRun: z.boolean().default(true),
  linkPolicy: moderationPolicySchema.default('off'),
  allowedDomains: z.array(z.string().min(1)).default([]),
  blockedDomains: z.array(z.string().min(1)).default([]),
  bannedPhrases: z.array(z.string().min(1)).default([]),
  bannedPhrasePolicy: moderationPolicySchema.default('off'),
  flood: z.object({
    enabled: z.boolean().default(false),
    maxMessages: z.number().int().positive().default(8),
    windowSeconds: z.number().int().positive().default(20),
    policy: z.enum(['audit', 'warn', 'lock', 'remove-after-warning-limit']).default('warn')
  }).default({}),
  mediaPolicy: z.enum(['allow', 'block-stickers', 'block-all-media']).default('allow'),
  mediaViolationPolicy: z.enum(['audit', 'warn', 'delete', 'delete-and-warn']).default('warn'),
  warningLimit: z.number().int().positive().default(3),
  warningTtlDays: z.number().int().positive().default(30),
  raid: z.object({
    enabled: z.boolean().default(false),
    maxJoins: z.number().int().positive().default(10),
    windowSeconds: z.number().int().positive().default(120),
    lockDurationSeconds: z.number().int().positive().default(900),
    revokeInvite: z.boolean().default(false)
  }).default({}),
  notifyAdmins: z.boolean().default(true)
}).default({});

export type ModerationConfig = z.infer<typeof moderationConfigSchema>;

export function parseModerationConfig(value: unknown): ModerationConfig {
  return moderationConfigSchema.parse(value);
}
