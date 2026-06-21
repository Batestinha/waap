import type { ScheduledEventInput } from '../../../platform/transport/transportTypes';
import { tokenizeArgs } from '../../../adminBot/router/commandParser';
import {
  COMMUNITY_PUBLISHER_CAPABILITIES,
  type CommunityPublisherCapability
} from './manifest';

export type ParsedPublishRequest =
  | { kind: 'poll'; question: string; options: string[] }
  | { kind: 'event'; event: ScheduledEventInput }
  | { kind: 'text'; text: string };

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

export function parseCapabilityList(args: string[]): CommunityPublisherCapability[] | undefined {
  const raw = args.join(',').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  const expanded = raw.includes('all')
    ? [...COMMUNITY_PUBLISHER_CAPABILITIES]
    : raw;
  const valid = expanded.filter(isCommunityPublisherCapability);
  return valid.length === expanded.length && valid.length > 0
    ? [...new Set(valid)]
    : undefined;
}

export function parsePollArgs(args: string[]): ParseResult<{ question: string; options: string[] }> {
  const raw = args.join(' ').trim();
  if (!raw) {
    return { ok: false, reason: 'missing-poll' };
  }

  if (raw.includes('|')) {
    const parts = raw.split('|').map((part) => part.trim()).filter(Boolean);
    if (parts.length < 3) {
      return { ok: false, reason: 'missing-options' };
    }
    const [question, ...options] = parts;
    return question
      ? { ok: true, value: { question, options } }
      : { ok: false, reason: 'missing-question' };
  }

  const [question, ...options] = args.map((arg) => arg.trim()).filter(Boolean);
  if (!question || options.length < 2) {
    return { ok: false, reason: 'missing-options' };
  }
  return { ok: true, value: { question, options } };
}

export function parseTextArgs(args: string[]): ParseResult<string> {
  const text = args.join(' ').trim();
  return text ? { ok: true, value: text } : { ok: false, reason: 'missing-text' };
}

export function parseEventArgs(args: string[], defaultTimezone: string): ParseResult<ScheduledEventInput> {
  const optionStart = args.findIndex((arg) => arg.includes('='));
  const titleArgs = optionStart >= 0 ? args.slice(0, optionStart) : args;
  const optionArgs = optionStart >= 0 ? args.slice(optionStart) : [];
  const title = titleArgs.join(' ').trim();
  if (!title) {
    return { ok: false, reason: 'missing-title' };
  }

  const options = keyValueOptions(optionArgs);
  const startsAtValue = options.get('starts') ?? options.get('start') ?? options.get('startsAt');
  if (!startsAtValue) {
    return { ok: false, reason: 'missing-start' };
  }
  const startsAt = parseDate(startsAtValue);
  if (!startsAt) {
    return { ok: false, reason: 'invalid-start' };
  }
  const endsAtValue = options.get('ends') ?? options.get('end') ?? options.get('endsAt');
  const endsAt = endsAtValue ? parseDate(endsAtValue) : undefined;
  if (endsAtValue && !endsAt) {
    return { ok: false, reason: 'invalid-end' };
  }

  return {
    ok: true,
    value: {
      title,
      ...(options.get('description') ? { description: options.get('description') } : {}),
      ...(options.get('location') ? { location: options.get('location') } : {}),
      startsAt,
      ...(endsAt ? { endsAt } : {}),
      timezone: options.get('timezone') ?? options.get('tz') ?? defaultTimezone
    }
  };
}

export function parseMentionPublish(body: string, defaultTimezone: string): ParseResult<ParsedPublishRequest> {
  const withoutMentions = body.replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!withoutMentions) {
    return { ok: false, reason: 'empty' };
  }
  const match = withoutMentions.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  const kind = match?.[1]?.toLowerCase();
  const rawArgs = match?.[2]?.trim() ?? '';
  if (kind === 'poll') {
    const parsed = parsePollArgs(rawArgs.includes('|') ? [rawArgs] : tokenizeArgs(rawArgs));
    return parsed.ok ? { ok: true, value: { kind: 'poll', ...parsed.value } } : parsed;
  }
  if (kind === 'event') {
    const parsed = parseEventArgs(tokenizeArgs(rawArgs), defaultTimezone);
    return parsed.ok ? { ok: true, value: { kind: 'event', event: parsed.value } } : parsed;
  }
  if (kind === 'text') {
    const parsed = parseTextArgs(tokenizeArgs(rawArgs));
    return parsed.ok ? { ok: true, value: { kind: 'text', text: parsed.value } } : parsed;
  }
  return { ok: false, reason: 'unknown-kind' };
}

function keyValueOptions(args: string[]): Map<string, string> {
  const options = new Map<string, string>();
  for (const arg of args) {
    const separator = arg.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = arg.slice(0, separator).trim();
    const value = arg.slice(separator + 1).trim();
    if (key && value) {
      options.set(key, value);
    }
  }
  return options;
}

function parseDate(value: string): Date | undefined {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function isCommunityPublisherCapability(value: string): value is CommunityPublisherCapability {
  return (COMMUNITY_PUBLISHER_CAPABILITIES as readonly string[]).includes(value);
}
