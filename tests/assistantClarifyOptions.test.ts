import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assistantDeveloperPrompt, OpenAiAssistantModel } from '../src/platform/nlAssistant/model';
import { runAssistant } from '../src/platform/nlAssistant/assistant';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { buildAssistantContext } from '../src/platform/nlAssistant/context';
import {
  assistantClarifyFormAnswerText, assistantClarifyFormFields, assistantClarifyQuestionsFitForm, assistantClarifyQuestionsText,
  assistantClarifyReplyText
} from '../src/platform/nlAssistant/clarifyOptions';

const config = parseAssistantConfig({});

async function clarify(options: unknown, extra: Record<string, unknown> = {}) {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
    output_text: JSON.stringify({ kind: 'clarify', text: null, question: 'Which crag?', options, reason: null, calls: null, ...extra })
  })));
  const context = await buildAssistantContext({ scopeId: 'scope-1', actorWid: 'person@c.us', assistantConfig: config,
    permission: { allowed: true, reasons: [] } });
  const result = await runAssistant({ config, model: new OpenAiAssistantModel({ apiKey: 'test', fetchFn }), context,
    question: 'Organise Saturday', tools: [], executeTool: async () => { throw new Error('Unexpected tool call'); } });
  return { result, posted: JSON.parse(String(fetchFn.mock.calls[0]![1]?.body)) };
}

describe('a clarifying question with likely answers', () => {
  it('asks the model for options and keeps them with the question', async () => {
    const { result, posted } = await clarify(['Sintra', ' Cascais ']);
    expect(posted.text.format.schema.required).toContain('options');
    expect(posted.input[0].content).toContain('list them in options');
    expect(result).toMatchObject({ kind: 'clarify', text: 'Which crag?', options: ['Sintra', 'Cascais'],
      history: [{ turn: { kind: 'clarify', question: 'Which crag?', options: ['Sintra', 'Cascais'] } }] });
  });

  it('leaves the question open when the options are missing, single, repeated or too long', async () => {
    for (const options of [null, ['Sintra'], ['Sintra', 'sintra'], ['Sintra', 'x'.repeat(61)]]) {
      const { result } = await clarify(options);
      expect(result).toMatchObject({ kind: 'clarify', text: 'Which crag?' });
      expect(result).not.toHaveProperty('options');
    }
  });

  it('keeps an image for each option, and drops images that do not match the options one for one', async () => {
    const { result, posted } = await clarify(['Sintra', 'Cascais'], { optionImages: ['false_a@c.us_1', 'false_a@c.us_2'] });
    expect(posted.text.format.schema.required).toEqual(expect.arrayContaining(['optionImages', 'questions']));
    expect(result).toMatchObject({ kind: 'clarify', options: ['Sintra', 'Cascais'], optionImages: ['false_a@c.us_1', 'false_a@c.us_2'] });
    for (const optionImages of [['false_a@c.us_1'], ['false_a@c.us_1', 'false_a@c.us_1'], null]) {
      const { result: dropped } = await clarify(['Sintra', 'Cascais'], { optionImages });
      expect(dropped).toMatchObject({ options: ['Sintra', 'Cascais'] });
      expect(dropped).not.toHaveProperty('optionImages');
    }
    const { result: noOptions } = await clarify(null, { optionImages: ['false_a@c.us_1', 'false_a@c.us_2'] });
    expect(noOptions).not.toHaveProperty('optionImages');
  });

  it('keeps several questions asked together, and drops a malformed set without failing the turn', async () => {
    const questions = [{ question: 'Which day?', options: ['Saturday', 'Sunday'] }, { question: 'Which crag?', options: ['Sintra', 'Cascais'] }];
    const { result } = await clarify(null, { question: 'A few details:', questions });
    expect(result).toMatchObject({ kind: 'clarify', text: 'A few details:', questions,
      history: [{ turn: { kind: 'clarify', questions } }] });
    for (const malformed of [[questions[0]], [questions[0], questions[0]], [{ question: 'Which day?', options: ['Saturday'] }, questions[1]]]) {
      const { result: dropped } = await clarify(null, { question: 'A few details:', questions: malformed });
      expect(dropped).toMatchObject({ kind: 'clarify', text: 'A few details:' });
      expect(dropped).not.toHaveProperty('questions');
    }
  });

  it('turns questions into form fields and reads a submitted form back as questions and answers', () => {
    const questions = [{ question: 'Which day?', options: ['Saturday', 'Sunday'] }, { question: 'Which crag?', options: ['Sintra', 'Cascais'] }];
    const fields = assistantClarifyFormFields(questions);
    expect(fields).toEqual([
      { id: 'q1', label: 'Which day?', required: false, multiple: false, choices: [{ id: 'q1o1', title: 'Saturday' }, { id: 'q1o2', title: 'Sunday' }] },
      { id: 'q2', label: 'Which crag?', required: false, multiple: false, choices: [{ id: 'q2o1', title: 'Sintra' }, { id: 'q2o2', title: 'Cascais' }] }
    ]);
    // WABP's own Skip choice reads as blank.
    expect(assistantClarifyFormAnswerText(fields, { q1: 'q1o2', q2: 'skip' })).toBe('Which day?: Sunday\nWhich crag?: —');
    expect(assistantClarifyQuestionsText(questions)).toBe('1. Which day?\n• Saturday\n• Sunday\n\n2. Which crag?\n• Sintra\n• Cascais');
    expect(assistantClarifyQuestionsFitForm(questions)).toBe(true);
    expect(assistantClarifyQuestionsFitForm([...questions, { question: 'Who?', options: Array.from({ length: 10 }, (_, i) => `P${i}`) }])).toBe(false);
  });

  it('tells the model to keep open questions open', async () => {
    const context = await buildAssistantContext({ scopeId: 'scope-1', actorWid: 'person@c.us', assistantConfig: config,
      permission: { allowed: true, reasons: [] } });
    expect(assistantDeveloperPrompt({ context, question: 'Hi', history: [], tools: [] }))
      .toContain('Leave options null for open questions');
  });
});

describe('a clarifying question sent as text', () => {
  it('keeps its likely answers, and every question with its own', () => {
    expect(assistantClarifyReplyText('Which crag?', { kind: 'clarify', options: ['Sintra', 'Cascais'] }))
      .toBe('Which crag?\n\n• Sintra\n• Cascais');
    expect(assistantClarifyReplyText('Two quick questions first:', { kind: 'clarify', options: ['ignored', 'too'],
      questions: [{ question: 'Which day?', options: ['Saturday', 'Sunday'] }, { question: 'Which crag?', options: ['Sintra', 'Cascais'] }] }))
      .toBe('Two quick questions first:\n\n1. Which day?\n• Saturday\n• Sunday\n\n2. Which crag?\n• Sintra\n• Cascais');
  });

  it('is wired so every assistant run, private and group, can read its chat\'s latest messages', () => {
    // Device check 12-06: the private run's runtime lacked the resolver, so it never saw photos sent to it.
    const sources = ['src/runtime/accountRuntime/main.ts', '.cache/official-plugin-tests/legacy-assistant/hooks.ts']
      .map((file) => readFileSync(path.resolve(file), 'utf8'));
    const calls = sources.flatMap((source) => source.split('askAssistant({').slice(1)
      .map((rest) => rest.slice(0, Math.max(0, rest.indexOf('translateResolvedLocale')))));
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toContain('resolveAmbientConversation:');
      expect(call).toContain('resolveQuoteThread');
    }
  });

  it('leaves other replies, and an empty question, as they are', () => {
    expect(assistantClarifyReplyText('Done.', { kind: 'final', options: ['a', 'b'] })).toBe('Done.');
    expect(assistantClarifyReplyText('Which crag?', { kind: 'clarify' })).toBe('Which crag?');
    expect(assistantClarifyReplyText(' ', { kind: 'clarify', options: ['a', 'b'] })).toBe(' ');
  });
});
