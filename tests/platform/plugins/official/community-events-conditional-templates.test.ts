import { describe, expect, it } from 'vitest';
import type { FlowState } from '../../../../src/adminBot/flows/flowTypes';
import {
  parseEventsConfig,
  type EventProfile
} from '../../../../.cache/official-plugin-tests/community-events/src/config';
import {
  createEventFlowDefinition,
  eventFlowAnswersFromRaw,
  eventInitialFlowData
} from '../../../../.cache/official-plugin-tests/community-events/src/flow';
import { materializeEventLifecycle } from '../../../../.cache/official-plugin-tests/community-events/src/materialize';
import { EventConditionalTextConfigurationError } from '../../../../.cache/official-plugin-tests/community-events/src/template';

const now = new Date('2026-08-23T12:00:00.000Z');
const flowT = (key: string, params?: Record<string, unknown>): string => {
  if (key === 'official.community-events.flow.datePrompt') return String(params?.prompt ?? '');
  if (key === 'official.community-events.flow.timePrompt') return String(params?.prompt ?? '');
  if (key === 'official.community-events.flow.optionalPromptSuffix') return 'Reply with any symbol to skip.';
  if (key === 'official.community-events.flow.confirmSummary') return String(params?.profile ?? '');
  if (key === 'official.community-events.flow.confirm') return String(params?.summary ?? '');
  if (key === 'official.community-events.templateConfigurationInvalid') return 'Event configuration invalid.';
  return key;
};

describe('community-events conditional participant text', () => {
  it('allows only prior answers in question prose and the safe common prefix in optional instructions', () => {
    const base = parseEventsConfig({}).eventProfiles[0]!;
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...base,
        questions: base.questions.map((question) => question.key === 'place'
          ? { ...question, prompt: 'Literal legacy prose keeps {souvenir} unchanged.' }
          : question)
      }]
    })).not.toThrow();

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...base,
        questions: base.questions.map((question) => question.key === 'place'
          ? { ...question, prompt: '{{#if style}}Where for {style}?{{/if}}' }
          : question)
      }]
    })).toThrow(/unknown (?:template variable|condition field) \{style\}/i);

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...base,
        questions: base.questions.map((question) => question.key === 'startDate'
          ? { ...question, prompt: '{{#if startDate}}Date: {startDate}{{/if}}' }
          : question)
      }]
    })).toThrow(/unknown (?:template variable|condition field) \{startDate\}/i);

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...base,
        optionalPromptSuffix: '{{#if startTime}}Known time: {startTime}{{/if}}',
        questions: base.questions.map((question) => question.key === 'startTime'
          ? { ...question, required: false }
          : question)
      }]
    })).toThrow(/unknown (?:template variable|condition field) \{startTime\}/i);
  });

  it('constructs a fresh flow before required prior-answer branches can render', () => {
    const base = parseEventsConfig({}).eventProfiles[0]!;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...base,
        questions: base.questions.map((question) => {
          if (question.key === 'startDate') {
            return { ...question, prompt: '{{#if place}}Date for {place}{{/if}}' };
          }
          if (question.key !== 'style') return question;
          return {
            ...question,
            type: 'choice',
            choices: [
              { id: 'social', label: '{{#if startTime}}Social at {startTime}{{/if}}' },
              { id: 'parade', label: '{{#if startTime}}Parade at {startTime}{{/if}}' }
            ]
          };
        })
      }]
    }).eventProfiles[0]!;

    const definition = createEventFlowDefinition({
      t: flowT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now: () => now
    });
    expect(definition.initialStepId).toBe('event-span');
    expect(definition.steps[`q-${profile.id}-startDate`]?.prompt).toBe('startDate');
    expect(definition.steps[`q-${profile.id}-style`]?.options).toEqual([
      { label: 'social', value: 'social' },
      { label: 'parade', value: 'parade' }
    ]);

    const answeredData = eventInitialFlowData([profile], {
      profileId: profile.id,
      answers: {
        place: 'Praia da Califórnia',
        startDate: '2026-08-30',
        startTime: '17:00'
      }
    }, { timezone: 'Europe/Lisbon', locale: 'en', now });
    const state: FlowState = {
      currentStepId: `q-${profile.id}-startDate`,
      history: [],
      data: answeredData
    };
    expect(definition.steps[`q-${profile.id}-startDate`]?.promptForState?.(state))
      .toBe('Date for Praia da Califórnia');
    expect(definition.steps[`q-${profile.id}-style`]?.optionsForState?.(state)).toEqual([
      { label: 'Social at 17:00', value: 'social' },
      { label: 'Parade at 17:00', value: 'parade' }
    ]);
  });

  it('keeps live flows recoverable when current answers make participant text unusable', () => {
    const base = parseEventsConfig({}).eventProfiles[0]!;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...base,
        questions: base.questions.map((question) => {
          if (question.key === 'startDate') {
            return { ...question, prompt: '{{#if place}}Date for {place}{{/if}}' };
          }
          if (question.key !== 'style') return question;
          return {
            ...question,
            type: 'choice',
            choices: [
              { id: 'social', label: '{{#if startTime}}At {startTime}{{else}}Pending{{/if}}' },
              { id: 'parade', label: '{{#if startTime}}At {startTime}{{else}}Pending{{/if}}' }
            ]
          };
        })
      }]
    }).eventProfiles[0]!;
    const definition = createEventFlowDefinition({
      t: flowT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now: () => now
    });
    const state: FlowState = {
      currentStepId: `q-${profile.id}-startDate`,
      history: [],
      data: eventInitialFlowData([profile], { profileId: profile.id, answers: {} }, {
        timezone: 'Europe/Lisbon',
        locale: 'en',
        now
      })
    };

    expect(definition.steps[`q-${profile.id}-startDate`]?.promptForState?.(state))
      .toBe('Event configuration invalid.');
    expect(definition.steps[`q-${profile.id}-style`]?.optionsForState?.(state)).toEqual([
      { label: 'social', value: 'social' },
      { label: 'parade', value: 'parade' }
    ]);
  });

  it('updates prompts and choice labels from earlier answers and materializes ballot text once', () => {
    const profile = conditionalProfile();
    const withoutTimeData = eventInitialFlowData([profile], {
      profileId: profile.id,
      answers: { place: 'Praia da Califórnia', startDate: '2026-08-30' }
    }, { timezone: 'Europe/Lisbon', locale: 'en', now });
    const withTimeData = eventInitialFlowData([profile], {
      profileId: profile.id,
      answers: { place: 'Praia da Califórnia', startDate: '2026-08-30', startTime: '17:00' }
    }, { timezone: 'Europe/Lisbon', locale: 'en', now });

    const withoutTime = createEventFlowDefinition({
      t: flowT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData: withoutTimeData,
      now: () => now
    });
    const withTime = createEventFlowDefinition({
      t: flowT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData: withTimeData,
      now: () => now
    });
    const withoutTimeStyle = withoutTime.steps[`q-${profile.id}-style`]!;
    const withTimeStyle = withTime.steps[`q-${profile.id}-style`]!;

    expect(withoutTimeStyle.prompt).toContain('Style with time pending');
    expect(withoutTimeStyle.options).toEqual([
      { value: 'social', label: 'Social, time TBD' },
      { value: 'parade', label: 'Parade, time TBD' }
    ]);
    expect(withTimeStyle.prompt).toContain('Style at 17:00');
    expect(withTimeStyle.options).toEqual([
      { value: 'social', label: 'Social at 17:00' },
      { value: 'parade', label: 'Parade at 17:00' }
    ]);

    const changedState: FlowState = {
      currentStepId: `q-${profile.id}-style`,
      history: [],
      data: withTimeData
    };
    expect(withoutTimeStyle.promptForState?.(changedState)).toContain('Style at 17:00');
    expect(withoutTimeStyle.optionsForState?.(changedState)?.[0]?.label).toBe('Social at 17:00');

    const noTimeAnswers = eventFlowAnswersFromRaw({
      profile,
      answers: {
        place: 'Praia da Califórnia',
        startDate: '2026-08-30',
        style: 'social'
      },
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now,
      spanKind: 'day_trip'
    })!;
    const timedAnswers = eventFlowAnswersFromRaw({
      profile,
      answers: {
        place: 'Praia da Califórnia',
        startDate: '2026-08-30',
        startTime: '17:00',
        style: 'social'
      },
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now,
      spanKind: 'day_trip'
    })!;
    expect(noTimeAnswers.answers.style).toBe('Social, time TBD');
    expect(timedAnswers.answers.style).toBe('Social at 17:00');

    const noTimeLifecycle = materializeEventLifecycle({
      profile,
      answers: noTimeAnswers,
      timezone: 'Europe/Lisbon',
      locale: 'en',
      creatorDisplayName: 'Diogo Batista'
    });
    const timedLifecycle = materializeEventLifecycle({
      profile,
      answers: timedAnswers,
      timezone: 'Europe/Lisbon',
      locale: 'en',
      creatorDisplayName: 'Diogo Batista'
    });

    expect(noTimeLifecycle.pollQuestion)
      .toBe('Bloco em "Praia da Califórnia": Sun, 30-08-26 Por: Diogo Batista');
    expect(timedLifecycle.pollQuestion)
      .toBe('Bloco em "Praia da Califórnia": Sun, 30-08-26, 17h00 Por: Diogo Batista');
    expect(noTimeLifecycle.pollOptions.map((option) => option.label)).toEqual([
      'Going, time TBD',
      'Not going, time TBD'
    ]);
    expect(timedLifecycle.pollOptions.map((option) => option.label)).toEqual([
      'Going at 17h00',
      'Not going at 17h00'
    ]);
  });

  it('does not reparse participant values and rejects empty, duplicate, or oversized rendered poll labels', () => {
    const profile = conditionalProfile();
    const injectedAnswers = eventFlowAnswersFromRaw({
      profile,
      answers: {
        place: '{{#if startTime}}forged{{else}}literal{{/if}}',
        startDate: '2026-08-30',
        style: 'social'
      },
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now,
      spanKind: 'day_trip'
    })!;
    expect(materializeEventLifecycle({
      profile,
      answers: injectedAnswers,
      timezone: 'Europe/Lisbon',
      locale: 'en',
      creatorDisplayName: 'Diogo'
    }).pollQuestion).toContain('{{#if startTime}}forged{{else}}literal{{/if}}');

    const noTimeAnswers = eventFlowAnswersFromRaw({
      profile,
      answers: { place: 'Praia', startDate: '2026-08-30', style: 'social' },
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now,
      spanKind: 'day_trip'
    })!;
    const emptyProfile = withPollLabels(profile, [
      '{{#if startTime}}Going{{/if}}',
      'Not going'
    ]);
    expect(() => materializeEventLifecycle({
      profile: emptyProfile,
      answers: noTimeAnswers,
      timezone: 'Europe/Lisbon',
      locale: 'en',
      creatorDisplayName: 'Diogo'
    })).toThrow(expect.objectContaining<EventConditionalTextConfigurationError>({
      name: 'EventConditionalTextConfigurationError',
      message: expect.any(String),
      field: 'poll.options.going.label',
      code: 'rendered-empty'
    }));

    const timedAnswers = eventFlowAnswersFromRaw({
      profile,
      answers: {
        place: 'Praia',
        startDate: '2026-08-30',
        startTime: '17:00',
        style: 'social'
      },
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now,
      spanKind: 'day_trip'
    })!;
    const duplicateProfile = withPollLabels(profile, [
      '{{#if startTime}}Same{{else}}Going{{/if}}',
      '{{#if startTime}}Same{{else}}Not going{{/if}}'
    ]);
    expect(() => materializeEventLifecycle({
      profile: duplicateProfile,
      answers: timedAnswers,
      timezone: 'Europe/Lisbon',
      locale: 'en',
      creatorDisplayName: 'Diogo'
    })).toThrow(expect.objectContaining<EventConditionalTextConfigurationError>({
      name: 'EventConditionalTextConfigurationError',
      message: expect.any(String),
      field: 'poll.options',
      code: 'duplicate-rendered-values'
    }));

    const oversizedProfile = withPollLabels(profile, ['{place}', 'Not going']);
    const oversizedAnswers = {
      ...noTimeAnswers,
      answers: { ...noTimeAnswers.answers, place: 'x'.repeat(110) }
    };
    expect(() => materializeEventLifecycle({
      profile: oversizedProfile,
      answers: oversizedAnswers,
      timezone: 'Europe/Lisbon',
      locale: 'en',
      creatorDisplayName: 'Diogo'
    })).toThrow(expect.objectContaining<EventConditionalTextConfigurationError>({
      name: 'EventConditionalTextConfigurationError',
      message: expect.any(String),
      field: 'poll.options',
      code: 'rendered-too-long'
    }));
  });
});

function conditionalProfile(): EventProfile {
  const base = parseEventsConfig({}).eventProfiles[0]!;
  return parseEventsConfig({
    eventProfiles: [{
      ...base,
      questions: base.questions.map((question) => {
        if (question.key === 'startTime') return { ...question, required: false };
        if (question.key !== 'style') return question;
        return {
          ...question,
          type: 'choice',
          prompt: '{{#if startTime}}Style at {startTime}{{else}}Style with time pending{{/if}}',
          choices: [
            {
              id: 'social',
              label: '{{#if startTime}}Social at {startTime}{{else}}Social, time TBD{{/if}}'
            },
            {
              id: 'parade',
              label: '{{#if startTime}}Parade at {startTime}{{else}}Parade, time TBD{{/if}}'
            }
          ]
        };
      }),
      poll: {
        ...base.poll,
        titleTemplate: 'Bloco em "{place}": {weekday}, {dd}-{mm}-{yy}{{#if startTime}}, {hour}h{minute}{{/if}} Por: {creatorDisplayName}',
        options: [
          {
            id: 'going',
            label: '{{#if startTime}}Going at {hour}h{minute}{{else}}Going, time TBD{{/if}}',
            responseClassId: base.poll.options[0]!.responseClassId
          },
          {
            id: 'notGoing',
            label: '{{#if startTime}}Not going at {hour}h{minute}{{else}}Not going, time TBD{{/if}}',
            responseClassId: base.poll.options[1]!.responseClassId
          }
        ]
      }
    }]
  }).eventProfiles[0]!;
}

function withPollLabels(profile: EventProfile, labels: [string, string]): EventProfile {
  return parseEventsConfig({
    eventProfiles: [{
      ...profile,
      poll: {
        ...profile.poll,
        options: profile.poll.options.map((option, index) => ({
          ...option,
          label: labels[index]!
        }))
      }
    }]
  }).eventProfiles[0]!;
}
