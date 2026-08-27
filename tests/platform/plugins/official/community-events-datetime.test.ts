import { describe, expect, it } from 'vitest';
import {
  combineEventDateDraftWithTime,
  eventDateDraft,
  formatEventDateTime,
  parseEventDateInput,
  parseEventDateTimeInput,
  parseEventTimeInput
} from '../../../../src/plugins/official/community-events/datetime';
import {
  isNaturalDateParserReadyForLocale,
  readyNaturalDateParserForLocale
} from '../../../../src/platform/naturalDate/chronoLocale';

const now = new Date('2026-06-27T21:20:00.000Z');
const base = {
  timezone: 'Europe/Lisbon',
  locale: 'en',
  now
};

describe('official.community-events datetime parsing', () => {
  it('parses strict local and ISO date/times in the scope timezone', () => {
    expect(parseEventDateTimeInput('2026-07-11 09:30', base)).toMatchObject({
      status: 'ok',
      date: new Date('2026-07-11T08:30:00.000Z')
    });
    expect(parseEventDateTimeInput('2026-07-11T09:30:00+02:00', base)).toMatchObject({
      status: 'ok',
      date: new Date('2026-07-11T07:30:00.000Z')
    });
  });

  it('parses English natural dates and rejects implicit day-level times', () => {
    expect(parseEventDateTimeInput('tomorrow at 19:00', base)).toMatchObject({
      status: 'ok',
      date: new Date('2026-06-28T18:00:00.000Z')
    });
    expect(parseEventDateTimeInput('3 days from now at 18:30', base)).toMatchObject({
      status: 'ok',
      date: new Date('2026-06-30T17:30:00.000Z')
    });
    expect(parseEventDateTimeInput('next friday 20:00', base)).toMatchObject({
      status: 'ok',
      date: new Date('2026-07-03T19:00:00.000Z')
    });
    expect(parseEventDateTimeInput('3 days from now', base)).toMatchObject({
      status: 'missing_time',
      promptDate: 'Tuesday, 30-06-26'
    });
  });

  it('combines a missing-time draft with a later time reply', () => {
    const parsed = parseEventDateTimeInput('3 days from now', base);
    expect(parsed.status).toBe('missing_time');
    if (parsed.status !== 'missing_time') return;

    expect(combineEventDateDraftWithTime(eventDateDraft(parsed), '18:30', base)).toMatchObject({
      status: 'ok',
      date: new Date('2026-06-30T17:30:00.000Z')
    });
  });

  it('uses Portuguese parsing for Portuguese scopes', () => {
    expect(parseEventDateTimeInput('amanha as 19:00', { ...base, locale: 'pt-PT' })).toMatchObject({
      status: 'ok',
      date: new Date('2026-06-28T18:00:00.000Z')
    });
    expect(parseEventDateTimeInput('amanhã às 18h30', { ...base, locale: 'pt-PT' })).toMatchObject({
      status: 'ok',
      date: new Date('2026-06-28T17:30:00.000Z')
    });
    expect(parseEventDateTimeInput('daqui a 3 dias as 18:30', { ...base, locale: 'pt-PT' })).toMatchObject({
      status: 'ok',
      date: new Date('2026-06-30T17:30:00.000Z')
    });
    expect(parseEventDateTimeInput('daqui a 3 dias', { ...base, locale: 'pt-PT' })).toMatchObject({
      status: 'missing_time',
      promptDate: 'terça-feira, 30-06-26'
    });
  });

  it('treats Portuguese proximo weekday phrases as the immediate upcoming weekday', () => {
    const ptBase = {
      ...base,
      locale: 'pt-PT',
      now: new Date('2026-07-29T12:00:00.000Z')
    };
    expect(parseEventDateInput('próximo sábado', ptBase)).toMatchObject({
      status: 'ok',
      date: { year: 2026, month: 8, day: 1 },
      normalized: '2026-08-01'
    });
    expect(parseEventDateInput('proximo sabado', ptBase)).toMatchObject({
      status: 'ok',
      date: { year: 2026, month: 8, day: 1 },
      normalized: '2026-08-01'
    });
    expect(parseEventDateTimeInput('próximo sábado às 20:00', ptBase)).toMatchObject({
      status: 'ok',
      date: new Date('2026-08-01T19:00:00.000Z')
    });
    expect(parseEventDateTimeInput('na próxima terça-feira às 19h30', ptBase)).toMatchObject({
      status: 'ok',
      date: new Date('2026-08-04T18:30:00.000Z')
    });
  });

  it('parses separate event date and time answers', () => {
    expect(parseEventDateInput('3 days from now', base)).toMatchObject({
      status: 'ok',
      date: { year: 2026, month: 6, day: 30 },
      normalized: '2026-06-30'
    });
    expect(parseEventDateInput('3 days from now at 18:30', base)).toMatchObject({
      status: 'invalid',
      reason: 'has_time'
    });
    expect(parseEventTimeInput('18:30')).toMatchObject({
      status: 'ok',
      time: { hour: 18, minute: 30 },
      normalized: '18:30'
    });
  });

  it('can ready the natural-date parser for a locale before parsing user input', () => {
    expect(readyNaturalDateParserForLocale('pt-PT')).toMatchObject({
      ready: true,
      locale: 'pt-PT',
      language: 'pt'
    });
    expect(isNaturalDateParserReadyForLocale('pt-PT')).toBe(true);
    expect(readyNaturalDateParserForLocale('ko')).toMatchObject({
      ready: false,
      reason: 'unsupported_locale'
    });
  });

  it('rejects past and more-than-two-year future event times', () => {
    expect(parseEventDateTimeInput('yesterday at 19:00', base)).toMatchObject({
      status: 'invalid',
      reason: 'past'
    });
    expect(parseEventDateTimeInput('in 3 years at 19:00', base)).toMatchObject({
      status: 'invalid',
      reason: 'too_far'
    });
  });

  it('accepts past event times only when an update explicitly allows them', () => {
    const updateOptions = { ...base, allowPast: true };
    expect(parseEventDateTimeInput('yesterday at 19:00', updateOptions)).toMatchObject({
      status: 'ok',
      date: new Date('2026-06-26T18:00:00.000Z')
    });
    expect(parseEventDateTimeInput('2026-06-27 10:00', updateOptions)).toMatchObject({
      status: 'ok',
      date: new Date('2026-06-27T09:00:00.000Z')
    });
    expect(parseEventDateTimeInput('friday at 20:00', updateOptions)).toMatchObject({
      status: 'ok',
      date: new Date('2026-07-03T19:00:00.000Z')
    });
    expect(parseEventDateTimeInput('in 3 years at 19:00', updateOptions)).toMatchObject({
      status: 'invalid',
      reason: 'too_far'
    });
  });

  it('formats normalized confirmation datetimes', () => {
    expect(formatEventDateTime(new Date('2026-06-30T17:30:00.000Z'), 'Europe/Lisbon'))
      .toBe('Tuesday, 30-06-26 18:30 Europe/Lisbon');
  });
});
