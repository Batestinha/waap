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
  scopeId?: string | undefined;
  groupWid?: string | undefined;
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

