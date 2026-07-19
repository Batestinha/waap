import { z } from 'zod';

export const newcomerGuideExposureModes = ['available', 'selected', 'all-except'] as const;

export const onboardingConfigSchema = z.object({
  enabled: z.boolean().default(false),
  welcome: z.object({
    enabled: z.boolean().default(true),
    message: z.string().default('Welcome, {user}. Please read the group rules.')
  }).default({}),
  rules: z.object({
    enabled: z.boolean().default(true),
    text: z.string().default(''),
    requireAcceptance: z.boolean().default(false),
    acceptancePhrase: z.string().default('I agree')
  }).default({}),
  captcha: z.object({
    enabled: z.boolean().default(false),
    ttlSeconds: z.number().int().positive().default(300),
    removeOnTimeout: z.boolean().default(false)
  }).default({}),
  probation: z.object({
    enabled: z.boolean().default(false),
    durationSeconds: z.number().int().positive().default(86_400)
  }).default({}),
  newcomerGuide: z.object({
    enabled: z.boolean().default(false),
    delivery: z.enum(['private', 'group']).default('private'),
    maxEntries: z.number().int().positive().max(50).default(20),
    exposureMode: z.enum(newcomerGuideExposureModes).default('available'),
    includeCommands: z.array(z.string().trim().min(1)).default([]),
    excludeCommands: z.array(z.string().trim().min(1)).default([]),
    includeFamilies: z.array(z.string().trim().min(1)).default([]),
    excludeFamilies: z.array(z.string().trim().min(1)).default([]),
    includeDangerous: z.boolean().default(false)
  }).default({}),
  membershipRequests: z.object({
    autoApprove: z.boolean().default(false),
    autoReject: z.boolean().default(false),
    rejectKnownBlocked: z.boolean().default(true)
  }).default({}),
  joinLog: z.object({
    enabled: z.boolean().default(true)
  }).default({})
}).default({});

export type OnboardingConfig = z.infer<typeof onboardingConfigSchema>;

export function parseOnboardingConfig(value: unknown): OnboardingConfig {
  return onboardingConfigSchema.parse(value);
}
