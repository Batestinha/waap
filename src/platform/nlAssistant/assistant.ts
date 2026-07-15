import { z } from 'zod';
import type { AssistantConfig } from './config';
import type { AssistantContext } from './context';
import { createAssistantModel, type AssistantModel } from './model';
import type {
  AssistantToolCall,
  AssistantToolDescriptor,
  AssistantToolResult
} from './tools';
import { isAssistantCancellation, throwIfAborted } from './cancellation';
import { ASSISTANT_FINAL_TEXT_MAX_CHARACTERS } from './limits';

const MAX_ASSISTANT_STEPS = 6;

export const assistantToolCallSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(160),
  input: z.unknown().default({})
}).strict();

export const assistantModelTurnSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('final'),
    text: z.string().min(1).max(ASSISTANT_FINAL_TEXT_MAX_CHARACTERS)
  }).strict(),
  z.object({
    kind: z.literal('clarify'),
    question: z.string().min(1).max(1000)
  }).strict(),
  z.object({
    kind: z.literal('refusal'),
    reason: z.string().min(1).max(2000)
  }).strict(),
  z.object({
    kind: z.literal('tool_calls'),
    calls: z.array(assistantToolCallSchema).min(1).max(8)
  }).strict()
]);

export type AssistantModelTurn = z.infer<typeof assistantModelTurnSchema>;

export interface AssistantTurnHistoryEntry {
  turn: AssistantModelTurn;
  results: AssistantToolResult[];
}

export interface AssistantRunInput {
  question: string;
  context: AssistantContext;
  config: AssistantConfig;
  tools: AssistantToolDescriptor[];
  model?: AssistantModel | undefined;
  executeTool(call: AssistantToolCall): Promise<AssistantToolResult>;
  maxSteps?: number | undefined;
  signal?: AbortSignal | undefined;
  cancelledText?: string | undefined;
  beforeFirstModelTurn?: (() => Promise<void>) | undefined;
}

export interface AssistantRunResult {
  kind: 'final' | 'clarify' | 'refusal' | 'stopped' | 'cancelled';
  text: string;
  history: AssistantTurnHistoryEntry[];
}

export async function runAssistant(input: AssistantRunInput): Promise<AssistantRunResult> {
  const model = input.model ?? createAssistantModel(input.config);
  const history: AssistantTurnHistoryEntry[] = [];
  const maxSteps = input.maxSteps ?? MAX_ASSISTANT_STEPS;
  let beforeFirstModelTurnCalled = false;

  try {
    for (let step = 0; step < maxSteps; step += 1) {
      throwIfAborted(input.signal);
      if (!beforeFirstModelTurnCalled) {
        beforeFirstModelTurnCalled = true;
        await input.beforeFirstModelTurn?.();
        throwIfAborted(input.signal);
      }
      const turn = parseAssistantModelTurn(await model.decide({
        question: input.question,
        context: input.context,
        tools: input.tools,
        history,
        ...(input.signal ? { signal: input.signal } : {})
      }));
      throwIfAborted(input.signal);

      if (turn.kind === 'final') {
        history.push({ turn, results: [] });
        return { kind: 'final', text: turn.text, history };
      }
      if (turn.kind === 'clarify') {
        history.push({ turn, results: [] });
        return { kind: 'clarify', text: turn.question, history };
      }
      if (turn.kind === 'refusal') {
        history.push({ turn, results: [] });
        return { kind: 'refusal', text: turn.reason, history };
      }

      const results: AssistantToolResult[] = [];
      for (const call of turn.calls) {
        throwIfAborted(input.signal);
        results.push(await input.executeTool({
          id: call.id,
          name: call.name,
          input: call.input ?? {}
        }));
        throwIfAborted(input.signal);
      }
      history.push({ turn, results });

      if (results.some((result) => result.status === 'needs_approval')) {
        return {
          kind: 'stopped',
          text: renderApprovalPending(results),
          history
        };
      }
    }
  } catch (error) {
    if (isAssistantCancellation(error)) {
      return cancelledResult(input, history);
    }
    throw error;
  }

  return {
    kind: 'stopped',
    text: 'I reached the assistant tool step limit before completing the request.',
    history
  };
}

function cancelledResult(input: AssistantRunInput, history: AssistantTurnHistoryEntry[]): AssistantRunResult {
  return {
    kind: 'cancelled',
    text: input.cancelledText ?? 'Assistant request cancelled.',
    history
  };
}

export function parseAssistantModelTurn(input: unknown): AssistantModelTurn {
  if (isRecord(input)) {
    switch (input.kind) {
      case 'final':
        return assistantModelTurnSchema.parse({ kind: 'final', text: input.text });
      case 'clarify':
        return assistantModelTurnSchema.parse({ kind: 'clarify', question: input.question });
      case 'refusal':
        return assistantModelTurnSchema.parse({ kind: 'refusal', reason: input.reason });
      case 'tool_calls':
        return assistantModelTurnSchema.parse({ kind: 'tool_calls', calls: input.calls });
      default:
        break;
    }
  }
  return assistantModelTurnSchema.parse(input);
}

function renderApprovalPending(results: AssistantToolResult[]): string {
  const pending = results.filter((result) => result.status === 'needs_approval');
  if (pending.length === 0) {
    return 'Approval is required before continuing.';
  }
  const summaries = pending
    .map((result) => {
      if (isRecord(result.content) && typeof result.content.summary === 'string') {
        return `- ${result.content.summary}`;
      }
      return `- ${result.name}`;
    })
    .join('\n');
  return ['Approval is required before continuing. No changes have been applied.', summaries].join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
