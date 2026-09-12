import type { PrismaClient, Scope } from '@prisma/client';
import { z } from 'zod';
import { parseLocalizedDateTimeInput, type LocalizedDateTimeParseResult } from '../../naturalDate/localizedDateTime';

export function canonicalTimezone(value: string): string {
  const timezone = value.trim();
  if (!timezone || /^[+-]/.test(timezone)) throw new Error('Must be a valid IANA timezone');
  try {
    return new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    throw new Error('Must be a valid IANA timezone');
  }
}

export const scopeTimezoneSchema = z.string().trim().min(1).transform((value, ctx) => {
  try {
    return canonicalTimezone(value);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Must be a valid IANA timezone' });
    return z.NEVER;
  }
});

const configPathSchema = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/)
  .refine((value) => !value.split('.').some((part) => ['__proto__', 'prototype', 'constructor'].includes(part)), 'Unsafe configuration path');

export const scopeClockMetadataSchema = z.object({
  timezoneConfigPaths: z.array(configPathSchema).max(32)
    .refine((paths) => new Set(paths).size === paths.length, 'Duplicate timezone configuration path'),
  providesGroupTimezones: z.boolean().optional()
}).strict();

export type ScopeClockMetadata = z.infer<typeof scopeClockMetadataSchema>;

export interface ResourceTimezone {
  timezone: string;
  pluginId: string;
  resourceId: string;
}

export interface ScopeClockContext {
  scopeId?: string | undefined;
  groupWid?: string | undefined;
  resource?: ResourceTimezone | undefined;
}

export type GroupTimezoneResolver = (scopeId: string, groupWid: string) => Promise<ResourceTimezone | undefined>;
export class ScopeClockResolutionError extends Error {}

export interface ScopeTimezoneResolution {
  configuredTimezone: string | null;
  effectiveTimezone: string;
  timezoneSource: { kind: 'scope' | 'ancestor' | 'default' | 'resource'; scopeId: string | null; pluginId?: string; resourceId?: string };
}

export interface ScopeClock extends ScopeTimezoneResolution {
  readonly scopeId: string;
  readonly timezone: string;
  format(instant: Date | number, locale?: string, options?: Intl.DateTimeFormatOptions): string;
  parseLocalDateTime(value: string, locale?: string, now?: Date): LocalizedDateTimeParseResult;
  localDate(instant: Date | number): { year: number; month: number; day: number };
}

export class ScopeClockService {
  constructor(private readonly db: Pick<PrismaClient, 'scope'>, private readonly whatsAppAccountId: string, private readonly groupTimezone?: GroupTimezoneResolver) {}

  async clockFor(scopeId: string, context: ScopeClockContext = {}): Promise<ScopeClock> {
    if (context.scopeId && context.scopeId !== scopeId) throw new ScopeClockResolutionError('Clock context belongs to a different scope');
    const resolution = await this.resolve(scopeId);
    const resource = context.resource ?? (context.groupWid ? await this.groupTimezone?.(scopeId, context.groupWid) : undefined);
    if (resource) {
      if (!resource.pluginId.trim() || !resource.resourceId.trim()) throw new ScopeClockResolutionError('Resource timezone requires its owner and resource identity');
      return createScopeClock(scopeId, {
        ...resolution,
        effectiveTimezone: canonicalTimezone(resource.timezone),
        timezoneSource: { kind: 'resource', scopeId, pluginId: resource.pluginId, resourceId: resource.resourceId }
      });
    }
    return createScopeClock(scopeId, resolution);
  }

  async resolve(scopeId: string): Promise<ScopeTimezoneResolution> {
    let currentScopeId: string | null = scopeId;
    let configuredTimezone: string | null = null;
    const visited = new Set<string>();
    while (currentScopeId) {
      if (visited.has(currentScopeId)) throw new ScopeClockResolutionError(`Scope tree cycle detected at ${currentScopeId}`);
      visited.add(currentScopeId);
      const scope: Pick<Scope, 'id' | 'whatsAppAccountId' | 'parentScopeId' | 'timezone'> | null = await this.db.scope.findFirst({
        where: { id: currentScopeId, whatsAppAccountId: this.whatsAppAccountId },
        select: { id: true, whatsAppAccountId: true, parentScopeId: true, timezone: true }
      });
      if (!scope || scope.whatsAppAccountId !== this.whatsAppAccountId) throw new ScopeClockResolutionError(`Unknown scope: ${currentScopeId}`);
      const timezone = scope.timezone == null ? null : canonicalTimezone(scope.timezone);
      if (scope.id === scopeId) configuredTimezone = timezone;
      if (timezone) {
        return {
          configuredTimezone,
          effectiveTimezone: timezone,
          timezoneSource: { kind: scope.id === scopeId ? 'scope' : 'ancestor', scopeId: scope.id }
        };
      }
      currentScopeId = scope.parentScopeId;
    }
    return { configuredTimezone, effectiveTimezone: 'UTC', timezoneSource: { kind: 'default', scopeId: null } };
  }
}

export function createScopeClock(scopeId: string, resolution: ScopeTimezoneResolution): ScopeClock {
  const timezone = canonicalTimezone(resolution.effectiveTimezone);
  return Object.freeze({
    ...resolution,
    timezoneSource: Object.freeze({ ...resolution.timezoneSource }),
    scopeId,
    timezone,
    format(instant: Date | number, locale = 'en-GB', options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }) {
      return new Intl.DateTimeFormat(locale, { ...options, timeZone: timezone }).format(instant);
    },
    parseLocalDateTime(value: string, locale = 'en', now?: Date) {
      return parseLocalizedDateTimeInput(value, { timezone, locale, now });
    },
    localDate(instant: Date | number) {
      const parts = new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(instant);
      const number = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)!.value);
      return { year: number('year'), month: number('month'), day: number('day') };
    }
  });
}

/** Bind derived defaults on a copy, after configuration inheritance and before validation. */
export function bindScopeClockDefaults(config: Record<string, unknown>, metadata: ScopeClockMetadata, timezone: string): Record<string, unknown> {
  const paths = scopeClockMetadataSchema.parse(metadata).timezoneConfigPaths;
  const result = structuredClone(config);
  for (const path of paths) {
    const parts = path.split('.');
    let parent = result;
    for (const part of parts.slice(0, -1)) {
      if (parent[part] === undefined) parent[part] = {};
      const child = parent[part];
      if (!child || typeof child !== 'object' || Array.isArray(child)) throw new Error(`Invalid timezone configuration parent: ${path}`);
      parent = child as Record<string, unknown>;
    }
    parent[parts.at(-1)!] = canonicalTimezone(timezone);
  }
  return result;
}

/** Do not turn derived defaults into saved overrides, or overwrite historical values during unrelated edits. */
export function preserveStoredScopeClockDefaults(config: Record<string, unknown>, metadata: ScopeClockMetadata | undefined, stored: Record<string, unknown>): Record<string, unknown> {
  if (!metadata?.timezoneConfigPaths.length) return config;
  const result = structuredClone(config);
  for (const path of scopeClockMetadataSchema.parse(metadata).timezoneConfigPaths) {
    const parts = path.split('.');
    let previous: Record<string, unknown> | undefined = stored;
    let target: Record<string, unknown> = result;
    for (const part of parts.slice(0, -1)) {
      const old: unknown = previous?.[part];
      previous = old && typeof old === 'object' && !Array.isArray(old) ? old as Record<string, unknown> : undefined;
      const child = target[part];
      if (!child || typeof child !== 'object' || Array.isArray(child)) target[part] = {};
      target = target[part] as Record<string, unknown>;
    }
    const leaf = parts.at(-1)!;
    if (previous && Object.hasOwn(previous, leaf)) target[leaf] = structuredClone(previous[leaf]);
    else delete target[leaf];
  }
  return result;
}
