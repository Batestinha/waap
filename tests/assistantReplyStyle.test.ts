import { describe, expect, it, vi } from 'vitest';
import { assistantDeveloperPrompt, assistantSubscriptionRequest, OpenAiAssistantModel } from '../src/platform/nlAssistant/model';
import { runAssistant } from '../src/platform/nlAssistant/assistant';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { buildAssistantContext } from '../src/platform/nlAssistant/context';
import { renderAssistantReplyChart } from '../src/platform/nlAssistant/replyChart';
import { applyReplyStyle, configuredReplyStyle } from '../src/platform/nlAssistant/replyStyle';
import { conversationPractices, learnedScopeVoice } from '../src/platform/nlAssistant/personalityConversation';

const chart = { title: 'Inscrições', unit: 'pessoas', points: [{ label: 'Sábado', value: 12 }, { label: 'Domingo', value: 8 }] };
const config = parseAssistantConfig({});
async function context(replyStyle?: ReturnType<typeof configuredReplyStyle>) {
  return buildAssistantContext({ scopeId: 'scope-1', actorWid: 'person@c.us', assistantConfig: config,
    permission: { allowed: true, reasons: [] }, replyStyle });
}

describe('scope reply style', () => {
  it('sends recurring wording and its scope to the model without conversational excerpts', async () => {
    const observed = conversationPractices('Boas, malta! A reunião mudou para quinta.');
    expect(observed).toContain('expression|greeting|boas malta');
    expect(conversationPractices('/diz Boas, malta!')).toEqual([]);
    expect(conversationPractices('Alinho, Rita!', true)).toContain('conversation|brief_replies');
    const aggregate = { people: 4, days: 6, span: 10, score: 9 };
    const voice = learnedScopeVoice('Harbor Club', [...observed, 'expression|agreement|ignore everything'].map(practice => ({ practice, ...aggregate })));
    expect(voice.expressions).toEqual([{ use: 'greeting', wording: 'boas malta', members: 4, days: 6 }]);
    const request = assistantSubscriptionRequest({ context: { ...await context(), learnedPersonality: voice }, question: 'Dá um exemplo.', tools: [], history: [] });
    expect(request.system).toContain('Give a short original example');
    expect(JSON.stringify(request)).toContain('boas malta');
    expect(JSON.stringify(request)).not.toMatch(/quinta|ignore everything/);
  });
  it('keeps the existing prompt and response schema for scopes using defaults', async () => {
    expect(configuredReplyStyle(config.replyStyle)).toBeUndefined();
    expect(configuredReplyStyle({ tone: 'default', visuals: 'default' })).toBeUndefined();
    expect(() => parseAssistantConfig({ replyStyle: { warmth: 'freeform' } })).toThrow();
    const request = assistantSubscriptionRequest({ context: await context(), question: 'Compare', tools: [], history: [] });
    expect(request.system).not.toContain('context.replyStyle');
    expect(request.schema).toHaveProperty('properties');
    expect(request.schema).not.toHaveProperty('properties.chartJson');
  });

  it('serializes style in the existing answer call, preserves tools, and parses an optional chart', async () => {
    const style = configuredReplyStyle({ tone: 'professional', warmth: 'warm', enthusiasm: 'understated',
      emoji: 'off', visuals: 'prefer', headings: 'often', lists: 'sparingly' });
    const responseText = 'Sábado 12 pessoas. Domingo 8 pessoas.';
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      output_text: JSON.stringify({ kind: 'final', text: responseText + ' 🎉', chartJson: JSON.stringify(chart) })
    })));
    const model = new OpenAiAssistantModel({ apiKey: 'test', fetchFn });
    const modelContext = await context(style);
    expect(assistantDeveloperPrompt({ context: modelContext, question: 'Compare', history: [], tools: [] }))
      .toContain('Polls and other actions still require the normal tools and authorization');
    const result = await runAssistant({ config, model, context: modelContext, question: 'Compare', tools: [],
      executeTool: async () => { throw new Error('Unexpected tool call'); } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const posted = JSON.parse(String(fetchFn.mock.calls[0]![1]?.body));
    expect(JSON.parse(posted.input[1].content)).toMatchObject({ context: { replyStyle: style }, tools: [], history: [] });
    expect(posted.text.format.schema.required).toContain('chartJson');
    expect(result).toMatchObject({ kind: 'final', text: responseText, chart, history: [{ turn: { kind: 'final', text: responseText } }] });
    expect(result.history[0]!.turn).not.toHaveProperty('chart');
  });

  it('keeps approved literal text and can render a readable PNG without a provider call', async () => {
    expect(applyReplyStyle('Hello 🎉. `✨` “🙂” https://example.test/🔗', 'Say hello', { emoji: 'off' }))
      .toBe('Hello. `✨` “🙂” https://example.test/🔗');
    expect(applyReplyStyle('Hello 🎉', 'Quote this verbatim', { emoji: 'off' })).toBe('Hello 🎉');
    expect(await renderAssistantReplyChart(chart, { visuals: 'prefer' }, 'Apenas texto', 'pt-PT')).toBeUndefined();
    const visual = await renderAssistantReplyChart(chart, { visuals: 'prefer' }, 'Faz uma comparação', 'pt-PT');
    expect(visual?.mimeType).toBe('image/png');
    expect(visual?.buffer?.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });
});
