import { z } from 'zod';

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


export interface LocalizedDateParts {
  year: number;
  month: number;
  day: number;
}

export interface LocalizedDateTimeParseOptions {
  timezone: string;
  locale: string;
  now?: Date | undefined;
}

export type LocalizedDateTimeParseResult =
  | {
      status: 'ok';
      raw: string;
      date: Date;
      hadExplicitTime: true;
    }
  | {
      status: 'missing_time';
      raw: string;
      date: LocalizedDateParts;
    }
  | {
      status: 'invalid';
      reason: 'empty' | 'unrecognized' | 'unsupported_locale';
    };

export interface ResourceTimezone {
  timezone: string;
  pluginId: string;
  resourceId: string;
}

export interface ScopeClockContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
  groupWid?: string | undefined;
  /** Core API 0.3.78: the Bot Profile the operation runs under (set by the host, e.g. for a private context). */
  botProfileId?: string | undefined;
  resource?: ResourceTimezone | undefined;
}

export type GroupTimezoneResolver = (scopeId: string, groupWid: string) => Promise<ResourceTimezone | undefined>;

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


/** Resolve the first instant on or after a local calendar date. */
export function startOfScopeDate(clock: Pick<ScopeClock, 'localDate'>, date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Use a local date in YYYY-MM-DD format.');
  const midnight = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) {
    throw new Error('Invalid local calendar date.');
  }
  const [year, month, day] = date.split('-').map(Number);
  const target = year! * 10000 + month! * 100 + day!;
  let lo = midnight - 36 * 60 * 60 * 1000;
  let hi = midnight + 36 * 60 * 60 * 1000;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const local = clock.localDate(mid);
    if (local.year * 10000 + local.month * 100 + local.day < target) lo = mid + 1;
    else hi = mid;
  }
  return new Date(lo).toISOString();
}
