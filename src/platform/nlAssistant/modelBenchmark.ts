import { AI_MODEL_TIERS, type AiModelTier } from '../../../packages/plugin-sdk/src/ai';
import type { AssistantClassificationRequest, AssistantClassificationResponse } from './model';

export const MODEL_BENCHMARK_VERSION = 'wabp-routing-1';
export const BENCHMARK_CALL_LIMIT = 3;
export const BENCHMARK_OUTPUT_TOKENS = 1024;
const groups: Array<{ tier: AiModelTier; prompt: string; expected: string[] }> = [
  { tier: 'fast', prompt: 'Extract the final poll options in display order, preserving spelling. Draft: Porto / Braga / Faro. The organiser removed Faro, put Évora first and appended Viseu. Someone suggested Beja but it was never adopted. Return only the final option labels.',
    expected: ['Évora', 'Porto', 'Braga', 'Viseu'] },
  { tier: 'balanced', prompt: 'Summarize this event as four strings in this order: final day of week in English, start in HH:MM, venue, status of equipment in one English word. Initial: Friday 18:30 at North Hall, equipment confirmed. Organizer correction: Saturday at 19:15; venue stays. Supplier: equipment now pending. Guest suggestion: South Hall at 20:00. No organizer acceptance.',
    expected: ['Saturday', '19:15', 'North Hall', 'pending'] },
  { tier: 'frontier', prompt: 'Reconcile the final event schedule. Original starts in minutes from noon: A=0 B=20 C=35 D=60. Dependencies: B starts at least 15 min after A; C starts 10 min after B or later; D starts 25 min after C or later. A signed revision moves A to 18 min after noon; preserve original starts or move them forward the least possible. A guest proposed B=60, never signed. Signed hall restriction: C starts only on whole ten-minute boundaries. Signed venue revision: D moves to Blue Room only if C starts after 12:45; otherwise D stays in Green Room. Give A,B,C,D start times in HH:MM followed by the final room for D.',
    expected: ['12:18', '12:33', '12:50', '13:15', 'Blue Room'] }
];

export async function evaluateModelConfiguration(
  classify: (input: AssistantClassificationRequest) => Promise<AssistantClassificationResponse>,
  signal: AbortSignal, ceiling: AiModelTier = 'frontier'
) {
  const cases: Array<{ tier: AiModelTier; correct: boolean; valid: boolean; durationMs: number; inputTokens?: number; outputTokens?: number }> = [];
  let tier: AiModelTier | null = null;
  let previousPassed = true;
  for (const group of groups) {
    signal.throwIfAborted();
    const started = Date.now();
    const response = await classify({ schemaName: 'wabp_routing_benchmark', system: 'Return a JSON object with the requested strings in its answers array.',
      data: group.prompt, schema: { type: 'object', additionalProperties: false, properties: { answers: { type: 'array', items: { type: 'string' } } }, required: ['answers'] },
      inputBytes: 16_384, outputTokens: BENCHMARK_OUTPUT_TOKENS, signal });
    let value: unknown;
    try { value = JSON.parse(response.text); } catch { /* Invalid output fails this case. */ }
    const answers = value && typeof value === 'object' && 'answers' in value && Object.keys(value).length === 1 ? value.answers : undefined;
    const valid = Array.isArray(answers) && answers.every(a => typeof a === 'string');
    const correct = valid && JSON.stringify(answers) === JSON.stringify(group.expected);
    const durationMs = Date.now() - started;
    cases.push({ tier: group.tier, valid, correct, durationMs,
      ...(response.inputTokens !== undefined && { inputTokens: response.inputTokens }), ...(response.outputTokens !== undefined && { outputTokens: response.outputTokens }) });
    previousPassed = previousPassed && correct;
    if (previousPassed && AI_MODEL_TIERS.indexOf(group.tier) <= AI_MODEL_TIERS.indexOf(ceiling)) tier = group.tier;
  }
  return { version: MODEL_BENCHMARK_VERSION, tier, cases, measuredAt: new Date().toISOString() };
}
