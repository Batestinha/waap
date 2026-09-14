import { describe, expect, it } from 'vitest';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import { renderEventTemplate } from '../../../../.cache/official-plugin-tests/community-events/src/flow';
import {
  renameEventTemplateToken,
  renderEventTemplateText,
  validateEventTemplateText
} from '../../../../.cache/official-plugin-tests/community-events/src/template';

describe('Community Events conditional templates', () => {
  it('includes formatted local end dates only for the selected multi-day option', () => {
    const base = parseEventsConfig({}).eventProfiles[0]!;
    const template = '{dd}-{mm}-{yy}{{#if isMultiDay}}{{#if endDate}} até {endDd}-{endMm}-{endYy}, {endHour}h{endMinute}{{/if}}{{else}} (dia){{/if}}';
    const profile = parseEventsConfig({ eventProfiles: [{
      ...base,
      poll: { ...base.poll, titleTemplate: template },
      group: { ...base.group, titleTemplate: template },
      calendar: { ...base.calendar, titleTemplate: template, descriptionTemplate: template }
    }] }).eventProfiles[0]!;
    const common = {
      template, profile, answers: {}, startsAt: new Date('2026-08-23T16:00:00Z'),
      timezone: 'Europe/Lisbon', locale: 'pt-PT', creatorDisplayName: 'Diogo'
    };
    expect(renderEventTemplate({ ...common, spanKind: 'multi_day', endsAt: new Date('2026-08-25T23:30:00Z') }))
      .toBe('23-08-26 até 26-08-26, 00h30');
    expect(renderEventTemplate({ ...common, spanKind: 'day_trip', endsAt: new Date('2026-08-23T19:00:00Z') }))
      .toBe('23-08-26 (dia)');
    expect(renderEventTemplate({ ...common, spanKind: 'multi_day' })).toBe('23-08-26');
    expect(renderEventTemplate({ ...common })).toBe('23-08-26 (dia)');
  });

  it('renders the requested Portuguese title with and without an optional start time', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const template = "{style} em '{place}': {weekday}, {dd}-{mm}-{yy}{{#if startTime}}, {hour}h{minute}{{/if}} Por: {creatorDisplayName}";
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        questions: baseProfile.questions.map((question) => question.key === 'startTime'
          ? { ...question, required: false }
          : question),
        poll: { ...baseProfile.poll, titleTemplate: template }
      }]
    }).eventProfiles[0]!;
    const startsAt = new Date('2026-08-23T16:00:00.000Z');
    const common = {
      template,
      profile,
      startsAt,
      timezone: 'Europe/Lisbon',
      locale: 'pt-PT',
      creatorDisplayName: 'Diogo Batista'
    };

    expect(renderEventTemplate({
      ...common,
      answers: { style: 'Bloco', place: 'Praia da Califórnia' }
    })).toBe("Bloco em 'Praia da Califórnia': dom, 23-08-26 Por: Diogo Batista");

    expect(renderEventTemplate({
      ...common,
      answers: { style: 'Bloco', place: 'Praia da Califórnia', startTime: '17:00' }
    })).toBe("Bloco em 'Praia da Califórnia': dom, 23-08-26, 17h00 Por: Diogo Batista");
  });

  it('supports nested conditions and one optional else branch', () => {
    const template = '{{#if startTime}}at {startTime}{{#if place}} in {place}{{else}} somewhere{{/if}}{{else}}time undecided{{/if}}';

    expect(renderEventTemplateText(template, { startTime: '17:00', place: 'Sesimbra' }))
      .toBe('at 17:00 in Sesimbra');
    expect(renderEventTemplateText(template, { startTime: '17:00' }))
      .toBe('at 17:00 somewhere');
    expect(renderEventTemplateText(template, {}))
      .toBe('time undecided');
  });

  it('parses authored source before inserting answer text', () => {
    const participantText = '{{#if startTime}}injected{{else}}rewritten{{/if}}';
    expect(renderEventTemplateText('{place}{{#if startTime}}, {startTime}{{/if}}', {
      place: participantText
    })).toBe(participantText);
  });

  it.each([
    ['{{#if startTime}}missing close', 'unclosed'],
    ['{{else}}orphan', 'unexpected'],
    ['{{/if}}', 'unexpected'],
    ['{{#if answers.startTime}}invalid{{/if}}', 'invalid template directive'],
    ['{{format startTime}}', 'invalid template directive'],
    ['{answers.startTime}', 'invalid template variable']
  ])('rejects malformed or expressive syntax: %s', (template, expectedMessage) => {
    expect(validateEventTemplateText(template, ['startTime', 'place'])).toEqual([
      expect.objectContaining({ message: expect.stringMatching(new RegExp(expectedMessage.replace('invalid template directive', 'directive|predicate|condition|else|closing').replace('invalid template variable', 'variable|brace'), 'i')) })
    ]);
  });

  it('validates condition variables against each template surface allow-list', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        poll: {
          ...baseProfile.poll,
          titleTemplate: '{{#if groupJoinUrl}}Join {groupJoinUrl}{{else}}No link{{/if}}'
        }
      }]
    })).toThrow(/unknown (?:template variable|condition field) \{groupJoinUrl\}/i);
  });

  it('renames variables in conditions and both branches without interpreting text values', () => {
    expect(renameEventTemplateToken(
      '{{#if startTime}}{startTime}{{else}}{{#if place}}{place}{{/if}}{{/if}}',
      'startTime',
      'departureTime'
    )).toBe('{{#if departureTime}}{departureTime}{{else}}{{#if place}}{place}{{/if}}{{/if}}');
  });
});
