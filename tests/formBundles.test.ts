import { describe, expect, it } from 'vitest';
import {
  ASK_ALONE_DATA_KEY,
  FORM_BUNDLE_DATA_KEY,
  planFormBundle,
  replayFormBundle,
  type FormBundle
} from '../src/adminBot/flows/formBundles';
import { recordStepAndAdvance, resolveFlowStepInputForEngine } from '../packages/plugin-sdk/src/flow-input';
import type { FlowDefinition, FlowState, FlowStep } from '../packages/plugin-sdk/src/flow-types';

const t = (key: string) => key;
const choice = (id: string, values: string[], extra: Partial<FlowStep> = {}): FlowStep => ({
  id, kind: 'choice', prompt: id.toUpperCase() + '?', options: values.map((value) => ({ label: value.toUpperCase(), value })), ...extra
});

/** span decides three steps later whether time or end comes next, as Event Manager's creation flow does. */
function trip(steps: Partial<Record<string, Partial<FlowStep>>> = {}): FlowDefinition {
  return {
    t, flowType: 'trip', initialStepId: 'span', context: 'private', timeoutMinutes: 10,
    steps: {
      span: choice('span', ['day', 'multi'], { nextStepId: 'place', ...steps.span }),
      place: choice('place', ['a', 'b', 'c'], { nextStepId: 'style', ...steps.place }),
      style: choice('style', ['sport', 'trad'], {
        nextStepIdForState: (state) => (JSON.stringify(state.data.span) === '["day"]' ? 'time' : 'end'), ...steps.style
      }),
      time: { id: 'time', kind: 'text', prompt: 'Time?' },
      end: { id: 'end', kind: 'text', prompt: 'End date?' }
    }
  };
}
const start = (data: Record<string, unknown> = {}): FlowState => ({ currentStepId: 'span', history: [], data });
const bundleFor = async (definition: FlowDefinition, state: FlowState): Promise<FormBundle> =>
  ({ deliveryKey: 'delivery', ...(await planFormBundle(definition, state))! });

async function oneAtATime(definition: FlowDefinition, state: FlowState, answers: Array<[string, unknown[]]>): Promise<FlowState> {
  let current = state;
  for (const [stepId, values] of answers) {
    const result = recordStepAndAdvance(definition, current, definition.steps[stepId]!, values);
    if (result.status !== 'continue') throw new Error('unexpected ' + result.status);
    current = result.state;
  }
  return current;
}

describe('engine-chosen native forms', () => {
  it('joins the questions every answer leads to, and stops before one that depends on an earlier answer', async () => {
    const planned = await planFormBundle(trip(), start());
    expect(planned?.stepIds).toEqual(['span', 'place', 'style']);
    expect(planned?.fields.map((field) => [field.id, field.label, field.required, field.multiple, field.choices.map((c) => c.title)])).toEqual([
      ['f1', 'SPAN?', true, false, ['DAY', 'MULTI']],
      ['f2', 'PLACE?', true, false, ['A', 'B', 'C']],
      ['f3', 'STYLE?', true, false, ['SPORT', 'TRAD']]
    ]);
  });

  it('does not form a question whose wording depends on an earlier answer', async () => {
    const definition = trip({ place: { promptForState: (state) => `Where for your ${String(state.data.span)} trip?` } });
    expect(await planFormBundle(definition, start())).toBeUndefined();
  });

  it('applies a full submission exactly as separate taps would, checkpoints included', async () => {
    const definition = trip();
    const bundle = await bundleFor(definition, start());
    const result = await replayFormBundle(definition, start(), bundle, { f1: 'c2', f2: 'c1', f3: 'c2' });
    const expected = await oneAtATime(definition, start(), [['span', ['multi']], ['place', ['a']], ['style', ['trad']]]);
    expect(result.status).toBe('continue');
    expect(result.state).toEqual(expected);
    expect(result.state.currentStepId).toBe('end');
  });

  it('keeps the answers before the first missing one and asks the rest one at a time', async () => {
    const definition = trip();
    const bundle = await bundleFor(definition, start());
    const result = await replayFormBundle(definition, start(), bundle, { f1: 'c1', f3: 'c1' });
    expect(result.state.currentStepId).toBe('place');
    expect(result.state.data).toEqual({ span: ['day'], [ASK_ALONE_DATA_KEY]: ['place', 'style'] });
    expect(result.state.navigationStack).toHaveLength(1);
    // The next delivery plans without the steps the person must answer alone.
    expect(await planFormBundle(definition, result.state)).toBeUndefined();
  });

  it('applies nothing when the first answer is missing or not one of the choices', async () => {
    const definition = trip();
    const bundle = await bundleFor(definition, start());
    for (const answers of [{}, { f1: 'c9', f2: 'c1' }, { f1: ['c1', 'c2'], f2: 'c1' }]) {
      const result = await replayFormBundle(definition, start(), bundle, answers);
      expect(result.state.currentStepId).toBe('span');
      expect(result.state.data).toEqual({ [ASK_ALONE_DATA_KEY]: ['span', 'place', 'style'] });
    }
  });

  it('stops at a question that no longer reads as it was shown', async () => {
    const definition = trip();
    const bundle = await bundleFor(definition, start());
    const changed = { ...bundle, shown: [bundle.shown[0]!, 'something else', bundle.shown[2]!] };
    const result = await replayFormBundle(definition, start(), changed, { f1: 'c1', f2: 'c1', f3: 'c1' });
    expect(result.state.currentStepId).toBe('place');
    expect(result.state.data.span).toEqual(['day']);
    expect(result.state.data.place).toBeUndefined();
  });

  it('treats an empty optional field as the step\'s Skip, and never forms a step offering both Skip and Keep', async () => {
    const definition = trip({ place: { navigation: { skip: 'unreserved-symbols' } } });
    const bundle = await bundleFor(definition, start());
    expect(bundle.fields[1]).toMatchObject({ id: 'f2', required: false });
    const result = await replayFormBundle(definition, start(), bundle, { f1: 'c1', f3: 'c1' });
    const skipped = await resolveFlowStepInputForEngine(definition, await oneAtATime(definition, start(), [['span', ['day']]]), '/skip');
    if (skipped.status !== 'continue') throw new Error('skip failed');
    expect(result.state).toEqual(await oneAtATime(definition, skipped.state, [['style', ['sport']]]));
    // An edit flow with a saved place: a blank field would be ambiguous, so the form ends before it.
    const editing = trip({ place: { navigation: { skip: 'unreserved-symbols', keep: { label: 'B', value: ['b'] } } } });
    expect(await planFormBundle(editing, start())).toBeUndefined();
  });

  it('treats an empty field as Keep in an edit flow, exactly as tapping Keep would', async () => {
    const definition = trip({ place: { navigation: { keep: { label: 'B', value: ['b'] } } } });
    const bundle = await bundleFor(definition, start());
    expect(bundle.fields[1]).toMatchObject({ id: 'f2', required: false });
    const result = await replayFormBundle(definition, start(), bundle, { f1: 'c2', f3: 'c1' });
    const kept = await resolveFlowStepInputForEngine(definition, await oneAtATime(definition, start(), [['span', ['multi']]]), '/keep');
    if (kept.status !== 'continue') throw new Error('keep failed');
    expect(result.state).toEqual(await oneAtATime(definition, kept.state, [['style', ['sport']]]));
    expect(result.state.data.place).toEqual(['b']);
  });

  it('ends the form at the questions found so far when a plugin function throws during the dry run', async () => {
    const definition = trip({ style: { promptForState: () => { throw new Error('plugin failure'); } } });
    expect((await planFormBundle(definition, start()))?.stepIds).toEqual(['span', 'place']);
  });

  it('keeps its state in flow data', () => {
    expect(FORM_BUNDLE_DATA_KEY).toBe('__coreFormBundle');
    expect(ASK_ALONE_DATA_KEY).toBe('__coreAskAlone');
  });
});
