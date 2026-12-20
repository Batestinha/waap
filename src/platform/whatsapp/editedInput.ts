import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { NormalizedMessage } from '../transport/transportTypes';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';

export type InputRoute = 'unused' | 'assistant' | 'command' | 'consumed';
export interface LiveInput {
  id: string;
  token: string;
  route: InputRoute;
  actorId?: string;
  sessionId?: string;
  promptId?: string;
  namespace?: string;
  page?: number;
  previous?: LiveInput;
  replaced?: boolean;
  answerKey?: string;
}
export const liveInput = new AsyncLocalStorage<LiveInput>();

const windowMs = 900_000;
function textKey(message: NormalizedMessage) {
  if (message.fromMe || message.isHistoryMessage || message.isEditedAfterReceivedAsHistory || message.isForwarded
    || message.hasMedia || message.media || message.reaction || !['chat', 'text'].includes(message.type)
    || !message.senderWid || !message.chatId || !message.id || !message.body.trim()) return;
  // The protocol target's fromMe flag can be relative to the editing device.
  const stanza = parseSerializedWhatsAppMessageId(message.id)?.stanzaId ?? message.id;
  return JSON.stringify([message.chatId, message.senderWid, message.authorWid, stanza]);
}

interface Entry {
  at: number;
  last: number;
  digest: string;
  input: LiveInput;
  ready: Promise<void>;
}
function digest(body: string) { return createHash('sha256').update(body.trim()).digest('hex'); }

// Only inputs actually handled here can be corrected. No retained text, archive replay or
// guessing what an earlier process did after a restart. Serialize revisions per original.
export class LiveInputWindow {
  private entries = new Map<string, Entry>();

  async original(message: NormalizedMessage, run: () => Promise<void>) {
    const key = textKey(message);
    if (!key || message.archive?.mutation || (message.archive && message.archive.disposition !== 'user_content')) return run();
    const at = message.timestamp.getTime();
    for (const [id, entry] of this.entries) {
      if (this.entries.size < 8192 && Date.now() - entry.at <= windowMs) break;
      this.entries.delete(id);
    }
    const input: LiveInput = { id: message.id, token: randomUUID(), route: 'consumed' };
    const entry: Entry = { at, last: at - 1, digest: digest(message.body), input, ready: Promise.resolve() };
    this.entries.set(key, entry);
    entry.ready = Promise.resolve().then(() => liveInput.run(input, run)).catch(error => {
      this.entries.delete(key);
      throw error;
    });
    return entry.ready;
  }

  async edit(message: NormalizedMessage, now: Date, run: (message: NormalizedMessage) => Promise<boolean>) {
    const key = textKey(message);
    const mutation = message.archive?.mutation;
    const source = message.archive?.sourceEventId;
    if (!key || mutation?.kind !== 'edit' || !source || message.archive?.disposition !== 'user_content') return false;
    const entry = this.entries.get(key);
    const time = Date.parse(mutation.occurredAt);
    if (!entry || !Number.isFinite(time) || !Number.isFinite(entry.at) || time < entry.at ||
      time > now.getTime() + 30_000 || now.getTime() - entry.at > windowMs) return false;
    let processed = false;
    const operation = entry.ready.then(async () => {
      if (this.entries.get(key) !== entry || time <= entry.last || !entry.input.actorId) return;
      entry.last = time;
      const hash = digest(message.body);
      if (hash === entry.digest) return;
      entry.digest = hash;
      const previous = entry.input;
      const input: LiveInput = { id: previous.id, token: randomUUID(), route: 'consumed', previous };
      processed = await liveInput.run(input, () => run({ ...message, id: previous.id }));
      if (input.replaced) {
        delete input.previous;
        delete input.replaced;
        entry.input = input;
      }

    });
    entry.ready = operation;
    try { await operation; } catch (error) {
      this.entries.delete(key);
      throw error;
    }
    return processed;
  }
}

export async function withdrawProposal(db: PrismaClient, runtimeBindingId: string, actorIdentityId: string,
  chatId: string, sourceKey: string): Promise<'absent' | 'withdrawn' | 'blocked'> {
  return db.$transaction(async tx => {
    const run = await tx.workflowRun.findUnique({
      where: { runtimeBindingId_source_sourceKey: { runtimeBindingId, source: 'assistant', sourceKey } },
      select: { id: true, actorIdentityId: true, chatId: true, revision: true }
    });
    if (!run) return 'absent';
    if (run.actorIdentityId !== actorIdentityId || run.chatId !== chatId) return 'blocked';
    const changed = await tx.workflowRun.updateMany({
      where: { id: run.id, revision: run.revision, status: { in: ['preparing', 'awaiting_approval', 'awaiting_input'] },
        approvals: { none: {} }, nodes: { none: {} } },
      data: { status: 'cancelled', revision: { increment: 1 } }
    });
    if (!changed.count) return 'blocked';
    await tx.flowPrompt.updateMany({ where: { subjectType: 'AssistantTask', subjectId: run.id,
      status: { in: ['PENDING_DELIVERY', 'OPEN', 'LOCKED'] } }, data: { status: 'CANCELLED' } });
    return 'withdrawn';
  });
}
