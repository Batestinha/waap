import { randomUUID } from 'node:crypto';

export class AssistantCancelledError extends Error {
  constructor(message = 'Assistant request cancelled.') {
    super(message);
    this.name = 'AssistantCancelledError';
  }
}

export function throwIfAborted(signal?: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  throw new AssistantCancelledError(typeof reason === 'string' ? reason : undefined);
}

export function isAssistantCancellation(error: unknown): boolean {
  return error instanceof AssistantCancelledError ||
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError');
}

export interface AssistantRunRegistration {
  runtimeBindingId: string;
  chatId: string;
  actorWids: string[];
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  source: string;
  question: string;
  startedAt?: Date | undefined;
}

export interface AssistantRunHandle {
  id: string;
  signal: AbortSignal;
}

export interface AssistantRunSnapshot {
  id: string;
  runtimeBindingId: string;
  chatId: string;
  actorWids: string[];
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  source: string;
  questionPreview: string;
  startedAt: Date;
  cancelled: boolean;
}

interface AssistantRunEntry extends AssistantRunSnapshot {
  controller: AbortController;
}

export class AssistantRunRegistry {
  private readonly runs = new Map<string, AssistantRunEntry>();

  start(input: AssistantRunRegistration): AssistantRunHandle {
    const controller = new AbortController();
    const id = randomUUID();
    const entry: AssistantRunEntry = {
      id,
      controller,
      runtimeBindingId: input.runtimeBindingId,
      chatId: input.chatId,
      actorWids: uniqueNonEmpty(input.actorWids),
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      source: input.source,
      questionPreview: input.question.trim().slice(0, 160),
      startedAt: input.startedAt ?? new Date(),
      cancelled: false
    };
    this.runs.set(id, entry);
    return { id, signal: controller.signal };
  }

  finish(id: string): void {
    this.runs.delete(id);
  }

  cancel(input: {
    runtimeBindingId: string;
    chatId: string;
    actorWids: string[];
    reason?: string | undefined;
  }): AssistantRunSnapshot[] {
    const actorWids = new Set(uniqueNonEmpty(input.actorWids));
    const cancelled: AssistantRunSnapshot[] = [];
    for (const entry of this.runs.values()) {
      if (entry.runtimeBindingId !== input.runtimeBindingId || entry.chatId !== input.chatId) {
        continue;
      }
      if (!entry.actorWids.some((wid) => actorWids.has(wid))) {
        continue;
      }
      entry.cancelled = true;
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new AssistantCancelledError(input.reason));
      }
      cancelled.push(snapshot(entry));
    }
    return cancelled;
  }

  activeFor(input: {
    runtimeBindingId: string;
    chatId: string;
    actorWids: string[];
  }): AssistantRunSnapshot[] {
    const actorWids = new Set(uniqueNonEmpty(input.actorWids));
    return [...this.runs.values()]
      .filter((entry) =>
        entry.runtimeBindingId === input.runtimeBindingId &&
        entry.chatId === input.chatId &&
        entry.actorWids.some((wid) => actorWids.has(wid))
      )
      .map(snapshot);
  }
}

function snapshot(entry: AssistantRunEntry): AssistantRunSnapshot {
  return {
    id: entry.id,
    runtimeBindingId: entry.runtimeBindingId,
    chatId: entry.chatId,
    actorWids: [...entry.actorWids],
    scopeId: entry.scopeId,
    ...(entry.groupId ? { groupId: entry.groupId } : {}),
    ...(entry.groupWid ? { groupWid: entry.groupWid } : {}),
    source: entry.source,
    questionPreview: entry.questionPreview,
    startedAt: entry.startedAt,
    cancelled: entry.cancelled
  };
}

function uniqueNonEmpty(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
