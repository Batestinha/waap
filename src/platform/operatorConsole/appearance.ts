import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  createOperatorConsoleCentralFetch, readCookie, TOPOMARE_CSRF_COOKIE, TOPOMARE_CSRF_HEADER, TOPOMARE_SESSION_COOKIE
} from './auth';
import type { OperatorConsolePrincipal } from './authProvider';

export const APPEARANCE_BODY_LIMIT = 512;
export const APPEARANCE_PATH = '/api/v1/operator-console/appearance';
export const APPEARANCE_PROXY_HEADER = 'x-topomare-appearance-proxy';
export const appearanceTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const profileSchema = z.enum(['phone', 'desktop']);
const phoneSchema = z.object({ skin: z.enum(['m3', 'breeze', 'adwaita']), theme: z.enum(['light', 'dark', 'system']) }).strict();
const desktopSchema = phoneSchema.extend({ density: z.enum(['comfortable', 'compact']) });
const profilesSchema = z.object({ phone: phoneSchema, desktop: desktopSchema }).strict();
type Profile = z.infer<typeof profileSchema>;
type Patch = z.infer<ReturnType<typeof desktopSchema.partial>>;
const defaults = profilesSchema.parse({ phone: { skin: 'm3', theme: 'dark' }, desktop: { skin: 'm3', theme: 'dark', density: 'compact' } });

export function parseAppearancePatch(profile: Profile, body: unknown) {
  return (profile === 'desktop' ? desktopSchema : phoneSchema).partial()
    .refine(fields => Object.keys(fields).length > 0).safeParse(body);
}

const unavailable = () => Object.assign(new Error('Appearance synchronization is unavailable.'), { statusCode: 503 });
const centralFetch = createOperatorConsoleCentralFetch();

export class OperatorAppearanceService {
  constructor(private readonly db: PrismaClient, private readonly options: {
    issuer?: string | undefined;
    centralSessionUrl?: string | undefined;
    proxyToken?: string | undefined;
    fetch?: typeof fetch | undefined;
  }) {}

  async get(principal: OperatorConsolePrincipal, request: FastifyRequest) {
    if (principal.provider === 'topomare-session') return this.proxy(principal, request);
    const [phone, desktop] = await Promise.all([
      this.db.botSetting.findUnique({ where: { key: this.key(principal, 'phone') } }),
      this.db.botSetting.findUnique({ where: { key: this.key(principal, 'desktop') } })
    ]);
    return {
      phone: phoneSchema.catch(defaults.phone).parse(phone?.valueJson),
      desktop: desktopSchema.catch(defaults.desktop).parse(desktop?.valueJson)
    };
  }

  async patch(principal: OperatorConsolePrincipal, request: FastifyRequest, profile: Profile, fields: Patch) {
    if (principal.provider === 'topomare-session') return this.proxy(principal, request, profile, fields);
    const key = this.key(principal, profile);
    return this.db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<Array<{ valueJson: unknown }>>`
        INSERT INTO "BotSetting" AS current (key, "valueJson", "description", "updatedAt")
        VALUES (${key}, ${JSON.stringify({ ...defaults[profile], ...fields })}::jsonb, 'Operator appearance profile', CURRENT_TIMESTAMP)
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

  private key(principal: OperatorConsolePrincipal, profile: Profile) {
    const owner = JSON.stringify([principal.provider, principal.provider === 'oidc' ? this.options.issuer : null, principal.operatorId]);
    return `operator-console.appearance.v1.${createHash('sha256').update(owner).digest('hex')}.${profile}`;
  }

  private async proxy(principal: OperatorConsolePrincipal, request: FastifyRequest, profile?: Profile, patch?: Patch) {
    const { centralSessionUrl, proxyToken } = this.options;
    if (!centralSessionUrl || !proxyToken || principal.topomareUserId !== principal.operatorId) throw unavailable();
    const session = appearanceTokenSchema.safeParse(readCookie(request.headers.cookie, TOPOMARE_SESSION_COOKIE));
    if (!session.success) throw unavailable();
    const target = new URL(centralSessionUrl);
    target.pathname = profile ? `/v1/auth/appearance/${profile}` : '/v1/auth/appearance';
    const headers = new Headers({ host: new URL(principal.origin).host, accept: 'application/json',
      [APPEARANCE_PROXY_HEADER]: proxyToken, cookie: `${TOPOMARE_SESSION_COOKIE}=${session.data}` });
    if (profile) {
      const csrf = appearanceTokenSchema.safeParse(readCookie(request.headers.cookie, TOPOMARE_CSRF_COOKIE));
      const header = request.headers[TOPOMARE_CSRF_HEADER];
      if (!csrf.success || typeof header !== 'string' || request.headers.origin !== principal.origin) {
        throw Object.assign(new Error('CSRF validation failed.'), { statusCode: 403 });
      }
      headers.set('cookie', `${headers.get('cookie')}; ${TOPOMARE_CSRF_COOKIE}=${csrf.data}`);
      headers.set(TOPOMARE_CSRF_HEADER, header);
      headers.set('origin', principal.origin);
      headers.set('content-type', 'application/json');
    }
    let response: Response;
    try {
      response = await (this.options.fetch ?? centralFetch)(target, { method: profile ? 'PATCH' : 'GET', headers,
        ...(profile ? { body: JSON.stringify(patch) } : {}), signal: AbortSignal.timeout(5_000) });
    } catch { throw unavailable(); }
    if (response.status === 401 || response.status === 403) {
      throw Object.assign(new Error('Appearance access denied.'), { statusCode: response.status });
    }
    if (!response.ok) throw unavailable();
    const value = await response.json().catch(() => undefined);
    const result = (profile === 'desktop' ? desktopSchema : profile === 'phone' ? phoneSchema : profilesSchema).safeParse(value);
    if (!result.success) throw unavailable();
    return result.data;
  }
}
