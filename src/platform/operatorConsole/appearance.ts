import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { appearanceUnavailable, forwardAppearance, readCentralOperatorProfile, usesCentralAppearance, type AppearanceOptions } from '../integrations/centralAppearance';
import type { OperatorConsolePrincipal } from './authProvider';

export const APPEARANCE_BODY_LIMIT = 512;
export const APPEARANCE_PATH = '/api/v1/operator-console/appearance';
export const profileSchema = z.enum(['phone', 'desktop']);
const phoneSchema = z.object({ theme: z.enum(['light', 'dark', 'system']) });
const desktopSchema = phoneSchema.extend({ density: z.enum(['comfortable', 'compact']) });
const profilesSchema = z.object({ phone: phoneSchema, desktop: desktopSchema }).strict();
type Profile = z.infer<typeof profileSchema>;
type Patch = z.infer<ReturnType<typeof desktopSchema.partial>>;
const defaults = profilesSchema.parse({ phone: { theme: 'system' }, desktop: { theme: 'system', density: 'compact' } });

export function parseAppearancePatch(profile: Profile, body: unknown) {
  return (profile === 'desktop' ? desktopSchema : phoneSchema).partial().strict()
    .refine(fields => Object.keys(fields).length > 0).safeParse(body);
}

export class OperatorAppearanceService {
  constructor(private readonly db: PrismaClient, private readonly options: AppearanceOptions) {}

  accountProfile(principal: OperatorConsolePrincipal, request: FastifyRequest) {
    return readCentralOperatorProfile(this.options, principal, request);
  }

  async get(principal: OperatorConsolePrincipal, request: FastifyRequest) {
    if (usesCentralAppearance(principal.provider)) return this.proxy(principal, request);
    const [account, desktop] = await Promise.all([
      this.db.botSetting.findUnique({ where: { key: this.key(principal, 'account') } }),
      this.db.botSetting.findUnique({ where: { key: this.key(principal, 'desktop') } })
    ]);
    const legacy = desktopSchema.catch(defaults.desktop).parse(desktop?.valueJson);
    const current = desktopSchema.catch({ ...defaults.desktop, density: legacy.density }).parse(account?.valueJson);
    return {
      phone: { theme: current.theme },
      desktop: current
    };
  }

  async patch(principal: OperatorConsolePrincipal, request: FastifyRequest, profile: Profile, fields: Patch) {
    if (usesCentralAppearance(principal.provider)) return this.proxy(principal, request, profile, fields);
    const key = this.key(principal, 'account');
    return this.db.$transaction(async tx => {
      const legacy = await tx.botSetting.findUnique({ where: { key: this.key(principal, 'desktop') } });
      const { density } = desktopSchema.catch(defaults.desktop).parse(legacy?.valueJson);
      const [row] = await tx.$queryRaw<Array<{ valueJson: unknown }>>`
        INSERT INTO "BotSetting" AS current (key, "valueJson", "description", "updatedAt")
        VALUES (${key}, ${JSON.stringify({ ...defaults.desktop, density, ...fields })}::jsonb, 'Operator appearance profile', CURRENT_TIMESTAMP)
        ON CONFLICT (key) DO UPDATE SET
          "valueJson" = current."valueJson" || ${JSON.stringify(fields)}::jsonb, "updatedAt" = CURRENT_TIMESTAMP
        RETURNING "valueJson"
      `;
      await tx.auditLog.create({ data: { action: 'operator_console.appearance.updated',
        targetJson: { operatorId: principal.operatorId },
        metadataJson: { profile, caller: principal.provider, fields: Object.keys(fields).sort() } } });
      return (profile === 'desktop' ? desktopSchema : phoneSchema).parse(row?.valueJson);
    });
  }

  private key(principal: OperatorConsolePrincipal, profile: 'desktop' | 'account') {
    const owner = JSON.stringify([principal.provider, principal.provider === 'oidc' ? this.options.issuer : null, principal.operatorId]);
    return `operator-console.appearance.v1.${createHash('sha256').update(owner).digest('hex')}.${profile}`;
  }

  private async proxy(principal: OperatorConsolePrincipal, request: FastifyRequest, profile?: Profile, patch?: Patch) {
    const value = await forwardAppearance(this.options, principal, request, profile, patch);
    const result = (profile === 'desktop' ? desktopSchema : profile === 'phone' ? phoneSchema : profilesSchema).safeParse(value);
    if (!result.success) throw appearanceUnavailable();
    return result.data;
  }
}
