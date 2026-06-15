import { FlowSessionStatus, Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
import { parseNumberedChoices } from './choiceParser';
import { renderStepPrompt } from './menuRenderer';
import type { FlowDefinition, FlowInputResolution, FlowState, FlowStep } from './flowTypes';

export class FlowEngine {
  private readonly definitions = new Map<string, FlowDefinition>();

  constructor(
    private readonly transport: TransportAdapter,
    private readonly db: PrismaClient = prisma
  ) {}

  register(definition: FlowDefinition): void {
    this.definitions.set(definition.flowType, definition);
  }

  async startFlow(input: {
    definition: FlowDefinition;
    message: NormalizedMessage;
    scopeId?: string | undefined;
    conversationChatId?: string | undefined;
    conversationContext?: 'private' | 'group' | undefined;
  }): Promise<string> {
    assertContext(input.definition, input.message);
    this.register(input.definition);
    const state: FlowState = {
      currentStepId: input.definition.initialStepId,
      history: [],
      data: {}
    };
    const step = input.definition.steps[input.definition.initialStepId];
    if (!step) {
      throw new Error(`Flow ${input.definition.flowType} has no initial step ${input.definition.initialStepId}`);
    }

    const data: Prisma.FlowSessionUncheckedCreateInput = {
      flowType: input.definition.flowType,
      chatId: input.conversationChatId ?? input.message.chatId,
      originChatId: input.message.chatId,
      originContext: input.message.context === 'private' ? 'PRIVATE' : 'GROUP',
      conversationChatId: input.conversationChatId ?? input.message.chatId,
      conversationContext: (input.conversationContext ?? input.message.context) === 'private' ? 'PRIVATE' : 'GROUP',
      identityId: input.message.senderWid,
      stateJson: state as unknown as Prisma.InputJsonValue,
      expiresAt: new Date(Date.now() + input.definition.timeoutMinutes * 60_000),
      ...(input.scopeId ? { scopeId: input.scopeId } : {})
    };
    const session = await this.db.flowSession.create({ data });

    await this.replaceMenuOptions(session.id, step);
    await this.sendStep(input.conversationChatId ?? input.message.chatId, step);
    return session.id;
  }

  async hasActiveFlow(message: NormalizedMessage): Promise<boolean> {
    const session = await this.findActiveSession(message);
    return Boolean(session);
  }

  async handleFlowInput(message: NormalizedMessage, input: string): Promise<void> {
    const session = await this.findActiveSession(message);
    if (!session) {
      return;
    }

    const definition = this.definitions.get(session.flowType);
    if (!definition) {
      await this.transport.sendText(message.chatId, 'Flow definition is not loaded. Try again later.');
      return;
    }

    const state = parseFlowState(session.stateJson);
    const resolution = resolveFlowStepInput(definition, state, input, message);

    if (resolution.status === 'continue') {
      await this.db.flowSession.update({
        where: { id: session.id },
        data: {
          stateJson: resolution.state as unknown as Prisma.InputJsonValue
        }
      });
      await this.replaceMenuOptions(session.id, resolution.nextStep);
      await this.transport.sendText(message.chatId, resolution.reply);
      return;
    }

    await this.db.flowSession.update({
      where: { id: session.id },
      data: {
        status:
          resolution.status === 'cancelled'
            ? FlowSessionStatus.CANCELLED
            : resolution.status === 'complete'
              ? FlowSessionStatus.COMPLETED
              : FlowSessionStatus.ACTIVE,
        stateJson: resolution.state as unknown as Prisma.InputJsonValue
      }
    });
    await this.transport.sendText(message.chatId, resolution.reply);
  }

  private async findActiveSession(message: NormalizedMessage) {
    const session = await this.db.flowSession.findFirst({
      where: {
        chatId: message.chatId,
        identityId: message.senderWid,
        status: FlowSessionStatus.ACTIVE
      },
      orderBy: { updatedAt: 'desc' }
    });
    if (!session) {
      return null;
    }
    if (session.expiresAt < new Date()) {
      await this.db.flowSession.update({
        where: { id: session.id },
        data: { status: FlowSessionStatus.EXPIRED }
      });
      await this.transport.sendText(message.chatId, 'Flow expired. Start again when ready.');
      return null;
    }
    return session;
  }

  private async replaceMenuOptions(flowSessionId: string, step: FlowStep): Promise<void> {
    await this.db.menuOption.deleteMany({ where: { flowSessionId } });
    if (!step.options?.length) {
      return;
    }
    await this.db.menuOption.createMany({
      data: step.options.map((option, index) => ({
        flowSessionId,
        optionNumber: index + 1,
        label: option.label,
        valueJson: option.value as Prisma.InputJsonValue
      }))
    });
  }

  private async sendStep(chatId: string, step: FlowStep): Promise<void> {
    if (step.kind === 'poll_menu' && step.options?.length) {
      await this.transport.sendPoll(
        chatId,
        step.prompt,
        step.options.map((option) => option.label),
        { allowMultipleAnswers: (step.maxSelections ?? 1) > 1 }
      );
    }
    await this.transport.sendText(chatId, renderStepPrompt(step));
  }
}

export function resolveFlowStepInput(
  definition: FlowDefinition,
  state: FlowState,
  input: string,
  message?: NormalizedMessage
): FlowInputResolution {
  const step = definition.steps[state.currentStepId];
  if (!step) {
    return { status: 'error', state, reply: `Unknown flow step ${state.currentStepId}.` };
  }

  if (step.privateOnly && message?.context === 'group') {
    return { status: 'error', state, reply: 'This step must be completed in a private chat.' };
  }
  if (step.groupOnly && message?.context === 'private') {
    return { status: 'error', state, reply: 'This step must be completed in a group chat.' };
  }

  const normalized = input.trim();
  const lowered = normalized.toLowerCase();
  if (lowered === 'cancel') {
    return { status: 'cancelled', state, reply: 'Flow cancelled.' };
  }
  if (lowered === 'back') {
    const previousStepId = state.history.at(-1);
    if (!previousStepId) {
      return { status: 'error', state, reply: 'Already at the first step.' };
    }
    const nextState = {
      ...state,
      currentStepId: previousStepId,
      history: state.history.slice(0, -1)
    };
    return continueToStep(definition, nextState, previousStepId);
  }

  if (step.kind === 'menu' || step.kind === 'poll_menu') {
    const options = step.options ?? [];
    const parsed = parseNumberedChoices(normalized, {
      optionCount: options.length,
      minSelections: step.minSelections,
      maxSelections: step.maxSelections
    });
    if (!parsed.ok) {
      return { status: 'error', state, reply: parsed.errors.join('\n') };
    }
    if (parsed.kind === 'command') {
      if (parsed.command === 'cancel') {
        return { status: 'cancelled', state, reply: 'Flow cancelled.' };
      }
      if (parsed.command === 'back') {
        return { status: 'error', state, reply: 'Already at the first step.' };
      }
      const values = parsed.command === 'all' ? options.map((option) => option.value) : [];
      return recordStepAndAdvance(definition, state, step, values);
    }
    const values = parsed.selections.map((selection) => options[selection - 1]?.value);
    return recordStepAndAdvance(definition, state, step, values);
  }

  if (step.kind === 'confirmation') {
    if (normalized !== 'CONFIRM') {
      return { status: 'error', state, reply: 'Type CONFIRM to continue, or cancel.' };
    }
    return recordStepAndAdvance(definition, state, step, true);
  }

  return recordStepAndAdvance(definition, state, step, normalized);
}

function recordStepAndAdvance(
  definition: FlowDefinition,
  state: FlowState,
  step: FlowStep,
  value: unknown
): FlowInputResolution {
  const nextState: FlowState = {
    currentStepId: step.nextStepId ?? step.id,
    history: [...state.history, step.id],
    data: {
      ...state.data,
      [step.id]: value
    }
  };

  if (!step.nextStepId) {
    return { status: 'complete', state: nextState, reply: 'Flow complete.' };
  }

  return continueToStep(definition, nextState, step.nextStepId);
}

function continueToStep(definition: FlowDefinition, state: FlowState, stepId: string): FlowInputResolution {
  const nextStep = definition.steps[stepId];
  if (!nextStep) {
    return { status: 'error', state, reply: `Unknown next step ${stepId}.` };
  }
  return {
    status: 'continue',
    state,
    reply: renderStepPrompt(nextStep),
    nextStep
  };
}

function parseFlowState(value: unknown): FlowState {
  const state = value as Partial<FlowState>;
  return {
    currentStepId: String(state.currentStepId ?? ''),
    history: Array.isArray(state.history) ? state.history.map(String) : [],
    data: typeof state.data === 'object' && state.data !== null ? (state.data as Record<string, unknown>) : {}
  };
}

function assertContext(definition: FlowDefinition, message: NormalizedMessage): void {
  if (definition.context === 'private' && message.context !== 'private') {
    throw new Error('This flow must be started in a private chat.');
  }
  if (definition.context === 'group' && message.context !== 'group') {
    throw new Error('This flow must be started in a group chat.');
  }
}
