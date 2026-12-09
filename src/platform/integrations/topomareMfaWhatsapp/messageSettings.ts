import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';

export const workspaceOtpMessageSettingsSchema = z.object({
  otpCodeSeparate: z.boolean().default(false),
  otpLoginExplanation: z.string().trim().max(400).default(''),
  otpRegistrationExplanation: z.string().trim().max(400).default(''),
  otpRecoveryExplanation: z.string().trim().max(400).default('')
});

/** Private OTP delivery belongs to the account, including accounts whose only
 * configured scope is a community. Never pick an arbitrary conflicting scope. */
export async function resolveWorkspaceOtpMessageSettings(input: {
  db: Pick<PrismaClient, 'botProfile'>;
  whatsAppAccountId: string;
  /** The workspace-registration owner (host.workspace-registration.v1), whose settings hold the OTP texts. */
  pluginId: string;
  resolveConfig(pluginId: string, scopeId: string): Promise<{ config: Record<string, unknown> }>;
}): Promise<z.infer<typeof workspaceOtpMessageSettingsSchema>> {
  const pluginId = input.pluginId;
  const scopes = await input.db.botProfile.findMany({
    where: { whatsAppAccountId: input.whatsAppAccountId, OR: [
      { kind: 'GLOBAL' },
      { pluginInstances: { some: { pluginId, enabled: true } } }
    ] },
    select: { id: true, kind: true }
  });
  const global = scopes.find(scope => scope.kind === 'GLOBAL');
  const selected = global ? [global] : scopes;
  const selectedSettings = await Promise.all(selected.map(async scope => {
    const { config } = await input.resolveConfig(pluginId, scope.id);
    const participating = pluginId === 'official.workspace-connector' || config.websiteAccountAccess;
    if (scope.kind !== 'GLOBAL' && (!config.enabled || !participating)) return undefined;
    const parsed = workspaceOtpMessageSettingsSchema.parse(config);
    return parsed.otpCodeSeparate ? parsed : workspaceOtpMessageSettingsSchema.parse({});
  }));
  const settings = selectedSettings.filter(value => value !== undefined);
  if (settings.some(value => JSON.stringify(value) !== JSON.stringify(settings[0]))) {
    throw new Error('Private OTP settings must match across enabled Integration Manager scopes when there is no Global scope.');
  }
  return settings[0] ?? workspaceOtpMessageSettingsSchema.parse({});
}
