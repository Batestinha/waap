import { z } from 'zod';
import type { AssistantConfig } from './config';
import type { AssistantReasoningEffort } from './reasoningEffort';
import type { AssistantModelContext } from './context';
import { createAssistantModel, type AssistantModel } from './model';
import {
  assistantClarifyOptionImagesSchema, assistantClarifyOptionsSchema, assistantClarifyQuestionsSchema, type AssistantClarifyQuestion
} from './clarifyOptions';
import { assistantReplyDeliverySchema, type AssistantReplyDelivery } from './replyDelivery';
import type {
  AssistantToolCall,
  AssistantToolDescriptor,
  AssistantToolResult
} from './tools';
import { ASSISTANT_RESPONSE_DISPATCHED_FIELD } from './tools';
import { isAssistantCancellation, throwIfAborted } from './cancellation';
import { ASSISTANT_FINAL_TEXT_MAX_CHARACTERS } from './limits';
import { logger } from '../logging/logger';
import { assistantReplyChartSchema, parseAssistantReplyChart, type AssistantReplyChart } from './replyChart';
import { applyReplyStyle, requestsPlainReply } from './replyStyle';
import { assistantErrorDetails, measureAssistantStage } from './diagnostics';

const MAX_ASSISTANT_STEPS = 32;

export const assistantToolCallSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(160),
  input: z.unknown().default({})
}).strict();

export const assistantModelTurnSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('final'),
    text: z.string().min(1).max(ASSISTANT_FINAL_TEXT_MAX_CHARACTERS),
    chart: assistantReplyChartSchema.optional(),
    /** One native message sent after the text. */
    delivery: assistantReplyDeliverySchema.optional()
  }).strict(),
  z.object({
    kind: z.literal('clarify'),
    question: z.string().min(1).max(1000),
    /** Likely answers; the person may still type their own. WABP shows them as buttons, a list or text. */
    options: assistantClarifyOptionsSchema.optional(),
    /** An image message from the conversation for each option, in order; WABP may show them as a carousel. */
    optionImages: assistantClarifyOptionImagesSchema.optional(),
    /** Several questions with likely answers asked at once; WABP may show them as one form. */
    questions: assistantClarifyQuestionsSchema.optional()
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
  context: AssistantModelContext;
  config: AssistantConfig;
  tools: AssistantToolDescriptor[];
  model?: AssistantModel | undefined;
  executeTool(call: AssistantToolCall): Promise<AssistantToolResult>;
  maxSteps?: number | undefined;
  signal?: AbortSignal | undefined;
  cancelledText?: string | undefined;
  beforeFirstModelTurn?: (() => Promise<void>) | undefined;
  history?: AssistantTurnHistoryEntry[] | undefined;
  onHistory?: ((history: AssistantTurnHistoryEntry[]) => Promise<void>) | undefined;
  continueAfterDispatch?: boolean | undefined;
  /** Return after a saved model turn so a durable worker can resume later. */
  yieldAtStepLimit?: boolean | undefined;
  modelTurnTimeoutMs?: number | undefined;
  diagnostics?: { workflowId: string; inputMessageId: string; attempt: number } | undefined;
}

export interface AssistantRunResult {
  kind: 'final' | 'clarify' | 'refusal' | 'pending_approval' | 'tool_response_dispatched' | 'continuing' | 'stopped' | 'cancelled';
  text: string;
  chart?: AssistantReplyChart | undefined;
  /** A clarifying question's likely answers. */
  options?: string[] | undefined;
  /** An image message for each likely answer, in order. */
  optionImages?: string[] | undefined;
  /** Several questions with likely answers, asked at once. */
  questions?: AssistantClarifyQuestion[] | undefined;
  /** A final reply's native message, sent after its text. */
  delivery?: AssistantReplyDelivery | undefined;
  history: AssistantTurnHistoryEntry[];
}

export async function runAssistant(input: AssistantRunInput): Promise<AssistantRunResult> {
  const model = input.model ?? createAssistantModel(input.config);
  const history: AssistantTurnHistoryEntry[] = [...(input.history ?? [])];
  const maxSteps = Math.min(128, input.maxSteps ?? input.config.maxWorkflowTurns ?? MAX_ASSISTANT_STEPS);
  let lastProgress = '';
  let repeatedAttempts = 0;
  const seenProgress = new Set<string>();
  let beforeFirstModelTurnCalled = false;
  const style = 'replyStyle' in input.context ? input.context.replyStyle : undefined;

  try {
    for (let step = 0; step < maxSteps; step += 1) {
      throwIfAborted(input.signal);
      if (!beforeFirstModelTurnCalled) {
        beforeFirstModelTurnCalled = true;
        await input.beforeFirstModelTurn?.();
        throwIfAborted(input.signal);
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort(input.signal?.reason);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      let rejectTimeout: ((reason: Error) => void) | undefined;
      const timedOut = new Promise<never>((_resolve, reject) => { rejectTimeout = reject; });
      const timeout = setTimeout(() => {
        const reason = new Error('Assistant model turn timed out');
        rejectTimeout?.(reason);
        controller.abort(reason);
      }, input.modelTurnTimeoutMs ?? model.turnBudgetMs ?? input.config.model.turnTimeoutSeconds * 1000);
      let rawTurn: unknown;
      const startedAt = Date.now();
      let requestedReasoningEffort: AssistantReasoningEffort | undefined;
      let providerMetadata: { requestId?: string | undefined; httpStatus?: number } = {};
      const diagnosticContext = { ...input.diagnostics, stage: 'model_turn', turn: history.length + 1,
        provider: input.config.model.provider, reasoningEffort: input.config.model.reasoningEffort,
        model: 'model' in model && typeof model.model === 'string' ? model.model : undefined,
        timeoutMs: input.modelTurnTimeoutMs ?? model.turnBudgetMs ?? input.config.model.turnTimeoutSeconds * 1000 };
      try {
        rawTurn = await Promise.race([model.decide({
        question: input.question,
        context: input.context,
        tools: input.tools,
        history,
        signal: controller.signal,
        onReasoningEffort: (effort) => { requestedReasoningEffort = effort; },
        onResponseMetadata: (metadata) => { providerMetadata = metadata; }
        }), timedOut]);
        if (controller.signal.aborted) throw controller.signal.reason;
        logger.info({ ...diagnosticContext, ...providerMetadata, requestedReasoningEffort, durationMs: Date.now() - startedAt }, 'Assistant model turn completed');
      } catch (error) {
        logger.warn({ ...diagnosticContext, ...providerMetadata, requestedReasoningEffort, durationMs: Date.now() - startedAt,
          error: assistantErrorDetails(error) }, 'Assistant model turn failed');
        throw error;
      } finally {
        clearTimeout(timeout);
        input.signal?.removeEventListener('abort', onAbort);
      }
      const turn = parseAssistantModelTurn(rawTurn);
      throwIfAborted(input.signal);

      if (turn.kind === 'final') {
        const text = applyReplyStyle(turn.text, input.question, style);
        const chart = style?.visuals === 'prefer' && !requestsPlainReply(input.question) ? turn.chart : undefined;
        // Persist the ordinary text; a chart or native message belongs only to the immediate reply.
        history.push({ turn: { kind: 'final', text }, results: [] });
        return { kind: 'final', text, ...(chart ? { chart } : {}), ...(turn.delivery ? { delivery: turn.delivery } : {}), history };
      }
      if (turn.kind === 'clarify') {
        const question = applyReplyStyle(turn.question, input.question, style);
        const asked = {
          ...(turn.options ? { options: turn.options } : {}),
          ...(turn.optionImages ? { optionImages: turn.optionImages } : {}),
          ...(turn.questions ? { questions: turn.questions } : {})
        };
        history.push({ turn: { kind: 'clarify', question, ...asked }, results: [] });
        return { kind: 'clarify', text: question, ...asked, history };
      }
      if (turn.kind === 'refusal') {
        history.push({ turn, results: [] });
        return { kind: 'refusal', text: turn.reason, history };
      }

      const results: AssistantToolResult[] = [];
      for (const call of turn.calls) {
        throwIfAborted(input.signal);
        results.push(await measureAssistantStage('plugin', { ...input.diagnostics, operation: call.name }, () => input.executeTool({
          id: call.id,
          name: call.name,
          input: call.input ?? {}
        })));
        throwIfAborted(input.signal);
        if (results.at(-1)?.status === 'needs_approval') break;
      }
      history.push({ turn, results });
      await input.onHistory?.(history);

      if (results.some((result) => result.status === 'needs_approval')) {
        return {
          kind: 'pending_approval',
          text: '',
          history
        };
      }
      if (!input.continueAfterDispatch && results.some(toolResultDispatchedAssistantResponse)) {
        return {
          kind: 'tool_response_dispatched',
          text: '',
          history
        };
      }
      const progress = JSON.stringify(results.map(({ name, status, content }) => ({ name, status, content })));
      repeatedAttempts = progress === lastProgress || seenProgress.has(progress) || results.every((result) => result.status === 'error' || result.status === 'denied')
        ? repeatedAttempts + 1 : 0;
      seenProgress.add(progress);
      lastProgress = progress;
      if (repeatedAttempts >= 3) return { kind: 'stopped', text: 'The task is paused because three attempts made no progress.', history };
    }
  } catch (error) {
    if (isAssistantCancellation(error)) {
      return cancelledResult(input, history);
    }
    throw error;
  }

  return input.yieldAtStepLimit
    ? { kind: 'continuing', text: '', history }
    : { kind: 'stopped', text: 'I reached the assistant tool step limit before completing the request.', history };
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
        const chart = parseAssistantReplyChart(input.chart);
        return assistantModelTurnSchema.parse({ kind: 'final', text: input.text, ...(chart ? { chart } : {}),
          ...(input.delivery !== undefined ? { delivery: input.delivery } : {}) });
      case 'clarify':
        return assistantModelTurnSchema.parse({ kind: 'clarify', question: input.question,
          ...(input.options !== undefined ? { options: input.options } : {}),
          // Images that do not match the options one for one are dropped; the question still goes out.
          ...(Array.isArray(input.optionImages) && Array.isArray(input.options) && input.optionImages.length === input.options.length
            ? { optionImages: input.optionImages } : {}),
          ...(input.questions !== undefined ? { questions: input.questions } : {}) });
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function toolResultDispatchedAssistantResponse(result: AssistantToolResult): boolean {
  return result.status === 'ok'
    && isRecord(result.content)
    && result.content[ASSISTANT_RESPONSE_DISPATCHED_FIELD] === true;
}
