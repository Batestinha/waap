import type { ResourceTimezone, ScopeClockContext, GroupTimezoneResolver, ScopeTimezoneResolution, ScopeClock } from '../../../../packages/plugin-sdk/src/clock';
export type { ResourceTimezone, ScopeClockContext, GroupTimezoneResolver, ScopeTimezoneResolution, ScopeClock } from '../../../../packages/plugin-sdk/src/clock';
import { BotProfileKind, type PrismaClient, type BotProfile } from '@prisma/client';
import { parseLocalizedDateTimeInput } from '../../naturalDate/localizedDateTime';
import { readProfilesMode, type ProfilesMode } from '../units/unitResolver';
import { usableProfileWhere } from '../units/sharedProfiles';

import { canonicalTimezone, scopeClockMetadataSchema, type ScopeClockMetadata } from '../../../../packages/plugin-sdk/src/clock';
export { canonicalTimezone, scopeTimezoneSchema, scopeClockMetadataSchema, type ScopeClockMetadata } from '../../../../packages/plugin-sdk/src/clock';

export class ScopeClockResolutionError extends Error {}

export class ScopeClockService {
  private readonly profilesMode: () => Promise<ProfilesMode>;

  constructor(private readonly db: Pick<PrismaClient, 'botProfile'>, private readonly whatsAppAccountId: string, private readonly groupTimezone?: GroupTimezoneResolver,
    profilesMode?: () => Promise<ProfilesMode>) {
    // A database without the switch (a test double) reads as v1.
    this.profilesMode = profilesMode ?? (() => readProfilesMode(db as unknown as Pick<PrismaClient, 'botSetting'>));
  }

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
    // Bot Profiles v2: any profile of the shared library, and this bot's own defaults (never another bot's).
    const shared = (await this.profilesMode()).v2;
    let currentScopeId: string | null = scopeId;
    let configuredTimezone: string | null = null;
    const visited = new Set<string>();
    while (currentScopeId) {
      if (visited.has(currentScopeId)) throw new ScopeClockResolutionError(`Scope tree cycle detected at ${currentScopeId}`);
      visited.add(currentScopeId);
      const scope: Pick<BotProfile, 'id' | 'whatsAppAccountId' | 'parentScopeId' | 'timezone'> | null = await this.db.botProfile.findFirst({
        where: { id: currentScopeId, ...usableProfileWhere(this.whatsAppAccountId, shared) },
        select: { id: true, whatsAppAccountId: true, parentScopeId: true, timezone: true }
      });
      // v2: a shared profile's chain ends where it reaches another bot's own defaults.
      if (!scope && shared && currentScopeId !== scopeId) break;
      if (!scope || (!shared && scope.whatsAppAccountId !== this.whatsAppAccountId)) throw new ScopeClockResolutionError(`Unknown scope: ${currentScopeId}`);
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

  /**
   * Bot Profiles v2: the clock of a unit where this bot uses no Bot Profile. A unit id is no profile id, so the time
   * is this bot's own defaults' (its Global profile), else UTC; the clock still names the unit that was asked for.
   */
  async defaultsClockFor(scopeId: string): Promise<ScopeClock> {
    const defaults = await this.db.botProfile.findFirst({
      where: { whatsAppAccountId: this.whatsAppAccountId, kind: BotProfileKind.GLOBAL, name: 'Global' },
      select: { id: true }
    });
    const resolution = defaults ? await this.resolve(defaults.id) : undefined;
    if (!resolution || resolution.timezoneSource.kind === 'default') {
      return createScopeClock(scopeId, { configuredTimezone: null, effectiveTimezone: 'UTC', timezoneSource: { kind: 'default', scopeId: null } });
    }
    return createScopeClock(scopeId, { configuredTimezone: null, effectiveTimezone: resolution.effectiveTimezone,
      timezoneSource: { kind: 'ancestor', scopeId: resolution.timezoneSource.scopeId } });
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
