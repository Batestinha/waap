import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveFlowStepInput } from '../../../../src/adminBot/flows/flowEngine';
import type { FlowState } from '../../../../src/adminBot/flows/flowTypes';
import type { TranslateFn } from '../../../../src/platform/i18n';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import { createEventFlowDefinition, eventFlowAnswers, eventInitialFlowData } from '../../../../.cache/official-plugin-tests/community-events/src/flow';
import { eventsMessages } from '../../../../.cache/official-plugin-tests/community-events/src/messages';

const t: TranslateFn = (key, params) => Object.entries(params ?? {}).reduce(
  (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
  eventsMessages[key as keyof typeof eventsMessages] ?? key
);
const now = () => new Date('2026-07-01T00:00:00Z');

describe('Community Events duration-first editing', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now()); });
  afterEach(() => vi.useRealTimers());

  it.each([
    ['day_trip', 'day_trip'], ['day_trip', 'multi_day'],
    ['multi_day', 'day_trip'], ['multi_day', 'multi_day']
  ] as const)('reviews a stored %s event after choosing %s first', (storedSpan, selectedSpan) => {
    const original = parseEventsConfig({}).eventProfiles[0]!;
    const profile = {
      ...original, startsAtTimeQuestionKey: 'meetingTime',
      questions: original.questions.map(question => question.key === original.startsAtTimeQuestionKey
        ? { ...question, key: 'meetingTime', required: true } : question)
    };
    const prefill = {
      answers: { place: 'Sintra', startDate: '2026-07-18', meetingTime: '19:30', style: 'Bouldering' },
      spanKind: storedSpan,
      ...(storedSpan === 'multi_day' ? { endLocalDate: '2026-07-20', endLocalTime: '23:59' } : {})
    };
    const initialData = eventInitialFlowData([profile], prefill, { timezone: 'Europe/Lisbon', locale: 'en', now: now() });
    const definition = createEventFlowDefinition({
      t, profiles: [profile], prefill, initialData, askPrefilledQuestions: true, editFields: ['__all'],
      flowTypePrefix: 'official.community-events.update', timezone: 'Europe/Lisbon', locale: 'en', now
    });
    let state: FlowState = { currentStepId: definition.initialStepId, history: [], data: initialData };
    const answer = (value: string) => {
      const result = resolveFlowStepInput(definition, state, value);
      expect(result.status, JSON.stringify(result)).toBe('continue');
      state = result.state;
    };

    expect(state.currentStepId).toBe('event-span');
    expect(definition.steps[state.currentStepId]?.prompt).toContain(t('official.community-events.flow.spanKind'));
    answer(selectedSpan === 'day_trip' ? '1' : '2');
    expect(state.currentStepId).toBe('q-climbing-place');
    expect(definition.steps[state.currentStepId]?.promptForState?.(state)).toContain(profile.questions[0]!.prompt);
    answer('Cascais');
    expect(state.currentStepId).toBe('q-climbing-startDate');
    answer('2026-07-21');
    if (selectedSpan === 'day_trip') {
      expect(state.currentStepId).toBe('q-climbing-meetingTime');
      answer('09:30');
    }
    expect(state.currentStepId).toBe('q-climbing-style');
    answer('Trad');
    if (selectedSpan === 'multi_day') {
      // Existing end values are reviewed too; creation-only poll routing is not asked.
      expect(state.currentStepId).toBe('end-date-climbing');
      answer('2026-07-23');
      answer('-');
    }
    expect(state.currentStepId).toBe('confirm-climbing');
    expect(state.history).toEqual([
      'event-span', 'q-climbing-place', 'q-climbing-startDate',
      ...(selectedSpan === 'day_trip' ? ['q-climbing-meetingTime'] : []), 'q-climbing-style',
      ...(selectedSpan === 'multi_day' ? ['end-date-climbing', 'end-time-climbing'] : [])
    ]);
    expect(resolveFlowStepInput(definition, state, '1').status).toBe('complete');
    const answers = eventFlowAnswers({ state } as never, profile, 'Europe/Lisbon', 'en')!;
    expect(answers).toMatchObject({ spanKind: selectedSpan, localDate: '2026-07-21', answers: { place: 'Cascais', style: 'Trad' } });
    if (selectedSpan === 'multi_day') {
      expect(answers.localTime).toBeUndefined();
      expect(answers.answers).not.toHaveProperty('meetingTime');
      expect(answers.endLocalDate).toBe('2026-07-23');
      expect(answers.endLocalTime).toBe('23:59');
    } else {
      expect(answers.localTime).toBe('09:30');
    }
  });
});
