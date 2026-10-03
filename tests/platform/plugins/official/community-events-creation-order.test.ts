import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveFlowStepInput } from '../../../../src/adminBot/flows/flowEngine';
import type { FlowState } from '../../../../src/adminBot/flows/flowTypes';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import { createEventFlowDefinition, eventFlowAnswers, eventInitialFlowData, restoreEventFlowDefinition } from '../../../../.cache/official-plugin-tests/community-events/src/flow';
import { eventsMessages } from '../../../../.cache/official-plugin-tests/community-events/src/messages';
import { materializeEventLifecycle } from '../../../../.cache/official-plugin-tests/community-events/src/materialize';

const t = (key: string, params?: Record<string, unknown>) => (eventsMessages[key as keyof typeof eventsMessages] ?? key)
  .replace(/\{(\w+)\}/g, (token, name: string) => String(params?.[name] ?? token));
const now = () => new Date('2026-07-01T00:00:00Z');

describe('Community Events legacy duration-first creation', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now()); });
  afterEach(() => { vi.useRealTimers(); });
  it.each(['poll', 'unplanned'] as const)('asks duration before profile selection and skips required start time for the %s route', (phase) => {
    const first = parseEventsConfig({}).eventProfiles[0]!;
    // A saved rename updates the question and every authored template together.
    const renamed: typeof first = JSON.parse(JSON.stringify(first).replace(/\bstartTime\b/g, 'meetingTime'));
    const profile = { ...renamed, id: 'second', questions: renamed.questions.map(q => q.key === 'meetingTime' ? { ...q, required: true } : q) };
    const profiles = [first, profile];
    let definition = createEventFlowDefinition({ flowVersion: 1, t, profiles, timezone: 'Europe/Lisbon', locale: 'pt-PT', now });
    let state: FlowState = { currentStepId: definition.initialStepId, history: [], data: eventInitialFlowData(profiles, undefined) };
    const answer = (value: string) => {
      const result = resolveFlowStepInput(definition, state, value);
      expect(result.status, JSON.stringify(result)).toBe('continue');
      state = result.state;
    };
    expect(state.currentStepId).toBe('event-span');
    answer('2');
    expect(state.currentStepId).toBe('event-poll-phase');
    answer(phase === 'poll' ? '1' : '2');
    expect(state.currentStepId).toBe('profile');
    answer('2');
    expect(state.currentStepId).toBe('q-second-place');
    answer('Sintra');
    answer('2026-07-18');
    expect(state.currentStepId).toBe('q-second-style');
    definition = restoreEventFlowDefinition({ flowVersion: 1, flowType: definition.flowType, t, profiles, timezone: 'Europe/Lisbon', locale: 'pt-PT', initialData: JSON.parse(JSON.stringify(state.data)) });
    expect(definition.initialStepId).toBe('q-second-style');
    answer('Bloco');
    expect(state.currentStepId).toBe('end-date-second');
    answer('2026-07-20');
    answer('-');
    expect(state.currentStepId).toBe('confirm-second');
    expect(state.history).not.toContain('q-second-meetingTime');
    const answers = eventFlowAnswers({ flowType: definition.flowType, state } as never, profile, 'Europe/Lisbon', 'pt-PT')!;
    expect(answers).toMatchObject({ spanKind: 'multi_day', pollPhase: phase, localDate: '2026-07-18', endLocalDate: '2026-07-20' });
    expect(answers.localTime).toBeUndefined();
    expect(answers.answers).not.toHaveProperty('meetingTime');
    expect(answers.startsAt.toISOString()).toBe('2026-07-17T23:00:00.000Z');
    const materialized = materializeEventLifecycle({ profile, answers, timezone: 'Europe/Lisbon', locale: 'pt-PT', creatorDisplayName: 'Operator' });
    expect(materialized.localTime).toBeUndefined();
  });

  it('uses the fixed location timezone without adding a timezone question', () => {
    const source = parseEventsConfig({}).eventProfiles[0]!;
    const profile = { ...source, location: { source: 'fixed' as const, label: 'Tokyo', latitude: 35, longitude: 139, timezone: 'Asia/Tokyo' } };
    const prefill = { answers: { place: 'Tokyo', startDate: '2026-07-18', startTime: '09:30', style: 'Bouldering' }, spanKind: 'day_trip' as const, pollPhase: 'poll' as const };
    const data = eventInitialFlowData([profile], prefill, { timezone: 'Europe/Lisbon', locale: 'en', now: now() });
    const definition = createEventFlowDefinition({ flowVersion: 1, t, profiles: [profile], timezone: 'Europe/Lisbon', initialData: data, now });
    expect(definition.steps).not.toHaveProperty('event-timezone');
    const result = eventFlowAnswers({ flowType: definition.flowType, state: { data } } as never, profile, 'Europe/Lisbon')!;
    expect(result.startsAt.toISOString()).toBe('2026-07-18T00:30:00.000Z');
    const restored = restoreEventFlowDefinition({ flowVersion: 1, flowType: definition.flowType, t, profiles: [profile], timezone: 'America/New_York', initialData: structuredClone(data) });
    expect(restored.steps).not.toHaveProperty('event-timezone');
  });

  it.each([undefined, '19:30'])('restores a legacy multi-day selection with its existing start time %s', (startTime) => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const data = eventInitialFlowData([profile], {
      answers: { place: 'Sintra', startDate: '2026-07-18', style: 'Bloco', ...(startTime ? { startTime } : {}) },
      spanKind: 'multi_day', pollPhase: 'poll', endLocalDate: '2026-07-20', endLocalTime: '23:59'
    }, { timezone: 'Europe/Lisbon', locale: 'pt-PT', now: now() });
    const definition = restoreEventFlowDefinition({ flowVersion: 1,
      flowType: 'official.community-events.create.legacy', t, profiles: [profile],
      timezone: 'Europe/Lisbon', locale: 'pt-PT', initialData: JSON.parse(JSON.stringify(data))
    });
    expect(definition.initialStepId).toBe('confirm-climbing');
    const answers = eventFlowAnswers({ state: { currentStepId: definition.initialStepId, history: [], data } } as never, profile, 'Europe/Lisbon', 'pt-PT');
    expect(answers?.spanKind).toBe('multi_day');
    expect(answers?.localTime).toBe(startTime);
  });

  it('keeps the start-time question for day trips and ignores a prefilled time after selecting multiple days', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const initialData = eventInitialFlowData([profile], { answers: { place: 'Sintra', startDate: '2026-07-18', style: 'Bloco' } }, { timezone: 'Europe/Lisbon', locale: 'pt-PT', now: now() });
    const definition = createEventFlowDefinition({ flowVersion: 1, t, profiles: [profile], initialData, timezone: 'Europe/Lisbon', locale: 'pt-PT', now });
    expect(definition.initialStepId).toBe('event-span');
    const original: FlowState = { currentStepId: definition.initialStepId, history: [], data: initialData };
    const dayTrip = resolveFlowStepInput(definition, original, '1');
    expect(dayTrip.state.currentStepId).toBe('event-poll-phase');
    const dayTripPhase = resolveFlowStepInput(definition, dayTrip.state, '1');
    expect(dayTripPhase.state.currentStepId).toBe('q-climbing-startTime');
    const multiDay = resolveFlowStepInput(definition, original, '2');
    const phase = resolveFlowStepInput(definition, multiDay.state, '1');
    expect(phase.state.currentStepId).toBe('end-date-climbing');
    const date = resolveFlowStepInput(definition, phase.state, '2026-07-20');
    const time = resolveFlowStepInput(definition, date.state, '-');
    const prefilledTime = eventInitialFlowData([profile], { answers: { startTime: '19:30' } }, { timezone: 'Europe/Lisbon', locale: 'pt-PT' });
    const answers = eventFlowAnswers({ state: { ...time.state, data: { ...time.state.data, ...prefilledTime } } } as never, profile, 'Europe/Lisbon', 'pt-PT');
    expect(answers?.localTime).toBeUndefined();
    expect(answers?.answers).not.toHaveProperty('startTime');
  });

  it.each(['poll', 'unplanned'] as const)('offers and restores the %s route for day trips before profile selection', (phase) => {
    const first = parseEventsConfig({}).eventProfiles[0]!;
    const profile = { ...first, id: 'second' };
    const profiles = [first, profile];
    let definition = createEventFlowDefinition({ flowVersion: 1, t, profiles, timezone: 'Europe/Lisbon', locale: 'pt-PT', now });
    let state: FlowState = { currentStepId: definition.initialStepId, history: [], data: eventInitialFlowData(profiles, undefined) };
    const answer = (value: string) => {
      const result = resolveFlowStepInput(definition, state, value);
      expect(result.status, JSON.stringify(result)).toBe('continue');
      state = result.state;
    };
    answer('1');
    expect(state.currentStepId).toBe('event-poll-phase');
    expect(definition.steps[state.currentStepId]?.options?.map(option => option.value)).toEqual(['poll', 'unplanned']);
    answer(phase === 'poll' ? '1' : '2');
    expect(state.currentStepId).toBe('profile');
    definition = restoreEventFlowDefinition({ flowVersion: 1, flowType: definition.flowType, t, profiles, timezone: 'Europe/Lisbon', locale: 'pt-PT', initialData: JSON.parse(JSON.stringify(state.data)) });
    expect(definition.initialStepId).toBe('profile');
    answer('2');
    answer('Sintra');
    answer('2026-07-18');
    expect(state.currentStepId).toBe('q-second-startTime');
    answer('09:30');
    answer('Bloco');
    expect(state.currentStepId).toBe('confirm-second');
    expect(definition.steps[state.currentStepId]?.promptForState?.(state))
      .toContain(t(`official.community-events.flow.pollPhase.${phase}`));
    expect(eventFlowAnswers({ state } as never, profile, 'Europe/Lisbon', 'pt-PT'))
      .toMatchObject({ spanKind: 'day_trip', pollPhase: phase, localDate: '2026-07-18', localTime: '09:30' });
    expect(state.history).not.toContain('end-date-second');
  });
});


describe('Community Events final publication choice', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now()); });
  afterEach(() => vi.useRealTimers());
  it.each(['day_trip', 'multi_day'] as const)('collects all %s details without an early mode question, including after recovery', span => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const definition = createEventFlowDefinition({ t, profiles: [profile], timezone: 'Europe/Lisbon', now });
    expect(definition.steps).not.toHaveProperty('event-poll-phase');
    let state: FlowState = { currentStepId: definition.initialStepId, history: [], data: eventInitialFlowData([profile], undefined) };
    const answers = span === 'multi_day' ? ['2', 'Sintra', '2026-07-18', 'Bouldering', '2026-07-20', '.', '1'] : ['1', 'Sintra', '2026-07-18', '09:30', 'Bouldering', '1'];
    for (const answer of answers) {
      const restored = restoreEventFlowDefinition({ flowType: definition.flowType, t, profiles: [profile], timezone: 'Europe/Lisbon', initialData: JSON.parse(JSON.stringify(state.data)) });
      expect(restored.steps).not.toHaveProperty('event-poll-phase');
      const resolution = resolveFlowStepInput(restored, state, answer);
      expect(['continue', 'complete'], JSON.stringify(resolution)).toContain(resolution.status);
      state = resolution.state;
    }
    expect(state.history.at(-1)).toBe('confirm-climbing');
    expect(eventFlowAnswers({ state } as never, profile, 'Europe/Lisbon')?.pollPhase).toBeUndefined();
  });
});
