import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ptMessages from '../../../../.cache/official-plugin-tests/community-events/locales/pt-PT/official.community-events.json';
import { flowNavigationHelp, initializeFlowNavigationData } from '../../../../packages/plugin-sdk/src/flow-input';
import { CORE_EN_MESSAGES } from '../../../../src/platform/i18n/defaultCatalog';
import corePt from '../../../../language-packs/pt-PT/core.json';
import { resolveFlowStepInput } from '../../../../src/adminBot/flows/flowEngine';
import type { FlowState } from '../../../../src/adminBot/flows/flowTypes';
import type { TranslateFn } from '../../../../src/platform/i18n';
import { parseEventsConfig, type EventProfile } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import { createEventFlowDefinition, eventFlowAnswers, eventInitialFlowData, type EventFlowPrefill } from '../../../../.cache/official-plugin-tests/community-events/src/flow';
import { eventsMessages } from '../../../../.cache/official-plugin-tests/community-events/src/messages';

const now = () => new Date('2026-07-01T00:00:00Z');
const original = parseEventsConfig({}).eventProfiles[0]!;
const profile: EventProfile = {
  ...original,
  questions: original.questions.map(question => question.key === 'style'
    ? { ...question, type: 'choice' as const, choices: [
      { id: 'bouldering', label: 'Bouldering' }, { id: 'sport', label: 'Sport' }, { id: 'trad', label: 'Trad' }
    ] } : question)
};
const dayPrefill: EventFlowPrefill = {
  spanKind: 'day_trip',
  answers: { place: 'Sintra', startDate: '2026-07-18', startTime: '19:30', style: 'Trad' }
};
const multiPrefill: EventFlowPrefill = {
  ...dayPrefill, spanKind: 'multi_day',
  answers: { place: 'Sintra', startDate: '2026-07-18', style: 'Trad' },
  endLocalDate: '2026-07-20', endLocalTime: '18:45'
};

function edit(prefill = dayPrefill, selectedProfile = profile, locale = 'en') {
  const catalog: Record<string, string> = locale === 'pt-PT' ? { ...corePt, ...ptMessages } : { ...CORE_EN_MESSAGES, ...eventsMessages };
  const t: TranslateFn = (key, params) => Object.entries(params ?? {}).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), catalog[key] ?? catalog[key.replace(/^core\./, '')] ?? key
  );
  const initialData = eventInitialFlowData([selectedProfile], prefill, { timezone: 'Europe/Lisbon', locale, now: now() });
  const definition = createEventFlowDefinition({
    t, profiles: [selectedProfile], prefill, initialData, askPrefilledQuestions: true, editFields: ['__all'],
    flowTypePrefix: 'official.community-events.update', timezone: 'Europe/Lisbon', locale, now
  });
  return { definition, initialData: initializeFlowNavigationData(definition, initialData), t };
}

describe('Community Events saved edit answers', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now()); });
  afterEach(() => vi.useRealTimers());

  it.each([
    ['en', dayPrefill], ['en', multiPrefill], ['pt-PT', dayPrefill], ['pt-PT', multiPrefill]
  ] as const)('keeps every saved answer and optional omission using = (%s, %j)', (locale, prefill) => {
    const withOptional: EventProfile = {
      ...profile,
      questions: [...profile.questions, ...(['text', 'date', 'time', 'choice'] as const).map(type => ({
        key: `optional${type}`, prompt: `Optional ${type}`, type, required: false,
        choices: type === 'choice' ? [{ id: 'yes', label: 'Yes' }] : []
      }))]
    };
    const { definition, initialData, t } = edit(prefill, withOptional, locale);
    let state: FlowState = { currentStepId: definition.initialStepId, history: [], data: initialData };
    const expectedLabels: Record<string, string> = {
      'event-span': t(prefill.spanKind === 'multi_day' ? 'official.community-events.span.multiDay' : 'official.community-events.span.dayTrip'),
      'q-climbing-place': 'Sintra', 'q-climbing-startDate': '2026-07-18', 'q-climbing-startTime': '19:30',
      'q-climbing-style': 'Trad', 'end-date-climbing': '2026-07-20', 'end-time-climbing': '18:45'
    };
    for (let index = 0; index < 14 && state.currentStepId !== 'confirm-climbing'; index++) {
      const step = definition.steps[state.currentStepId]!;
      const label = expectedLabels[step.id] ?? t('official.community-events.flow.unset');
      const prompt = flowNavigationHelp(step, state, t);
      expect(prompt).toContain(label);
      expect(prompt).toContain('=');
      expect(step.navigation?.keep?.label).toBe(label);
      const result = resolveFlowStepInput(definition, state, '=');
      expect(result.status, JSON.stringify(result)).toBe('continue');
      state = result.state;
    }
    expect(state.currentStepId).toBe('confirm-climbing');
    const answers = eventFlowAnswers({ state } as never, withOptional, 'Europe/Lisbon', locale)!;
    expect(answers.answers).toEqual(prefill.answers);
    expect(answers.spanKind).toBe(prefill.spanKind);
    expect(answers.endLocalDate).toBe(prefill.endLocalDate);
    expect(answers.endLocalTime).toBe(prefill.endLocalTime);
    expect(resolveFlowStepInput(definition, state, '1').status).toBe('complete');
  });

  it('keeps the original locked choice with = after an answer is changed or revisited, preserving numbered choices', () => {
    const { definition, initialData } = edit();
    const state: FlowState = {
      currentStepId: 'q-climbing-style', history: [], data: { ...initialData, 'q-climbing-style': ['sport'] }
    };
    const step = definition.steps[state.currentStepId]!;
    expect(step.optionsForState?.(state)?.map(option => option.label)).toEqual(['Bouldering', 'Sport', 'Trad']);
    expect(resolveFlowStepInput(definition, state, '=').state.data[state.currentStepId]).toEqual(['trad']);
    expect(resolveFlowStepInput(definition, state, '1').state.data[state.currentStepId]).toEqual(['bouldering']);
    expect(resolveFlowStepInput(definition, state, 'Trad').state.data[state.currentStepId]).toEqual(['trad']);
    const place = { ...state, currentStepId: 'q-climbing-place', data: { ...state.data, 'q-climbing-place': 'Cascais' } };
    expect(definition.steps[place.currentStepId]?.navigation?.keep?.label).toBe('Sintra');
    expect(resolveFlowStepInput(definition, place, '=').state.data[place.currentStepId]).toBe('Sintra');
    expect(resolveFlowStepInput(definition, place, '1').state.data[place.currentStepId]).toBe('1');
  });

  it('retains a historical choice that is no longer in the configured list', () => {
    const { definition, initialData } = edit({ ...dayPrefill, answers: { ...dayPrefill.answers, style: 'Retired style' } });
    const state: FlowState = { currentStepId: 'q-climbing-style', history: [], data: initialData };
    const result = resolveFlowStepInput(definition, state, '=');
    expect(result.status).toBe('continue');
    expect(eventFlowAnswers({ state: result.state } as never, profile, 'Europe/Lisbon')?.answers.style).toBe('Retired style');
  });

  it('validates saved dates and times against other edits instead of bypassing validation', () => {
    const { definition, initialData } = edit(multiPrefill);
    const changed = eventInitialFlowData([profile], {
      ...multiPrefill, answers: { ...multiPrefill.answers, startDate: '2026-07-25' }
    }, { timezone: 'Europe/Lisbon', locale: 'en', now: now() });
    const state: FlowState = { currentStepId: 'end-time-climbing', history: [], data: { ...initialData, ...changed, 'event-span': ['multi_day'] } };
    const result = resolveFlowStepInput(definition, state, '=');
    expect(result.status).toBe('error');
    expect('reply' in result && result.reply).toBe(eventsMessages['official.community-events.flow.endInvalid']);
    expect(result.state.currentStepId).toBe('end-time-climbing');
  });

  it('keeps a normalized date instead of reparsing its old relative wording', () => {
    const { definition, initialData } = edit({ ...dayPrefill, answers: { ...dayPrefill.answers, startDate: 'tomorrow' } });
    vi.setSystemTime(new Date('2026-07-02T00:00:00Z'));
    const state: FlowState = { currentStepId: 'q-climbing-startDate', history: [], data: initialData };
    expect(definition.steps[state.currentStepId]?.navigation?.keep?.label).toBe('2026-07-02');
    expect(resolveFlowStepInput(definition, state, ' = ').state.data[state.currentStepId]).toMatchObject({ normalized: '2026-07-02' });
  });

  it('keeps optional saved answers with = and clears them with -', () => {
    const optional: EventProfile = { ...profile, questions: profile.questions.map(question => ({ ...question, required: false })) };
    const { definition, initialData } = edit(dayPrefill, optional);
    for (const [stepId, saved] of [['q-climbing-place', 'Sintra'], ['q-climbing-startTime', '19:30'], ['q-climbing-style', 'Trad']]) {
      const state: FlowState = { currentStepId: stepId!, history: [], data: initialData };
      const kept = resolveFlowStepInput(definition, state, '=');
      expect(kept.status).toBe('continue');
      expect(JSON.stringify(kept.state.data[stepId!])).toContain(saved === 'Trad' ? 'trad' : saved!);
      const cleared = resolveFlowStepInput(definition, state, '-');
      expect(cleared.status).toBe('continue');
      expect(cleared.state.data[stepId!]).toEqual(stepId === 'q-climbing-style' ? [] : null);
    }
  });
});
