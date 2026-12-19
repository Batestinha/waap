import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { ChatArchiveService } from './chatArchiveService';
import type { NormalizedMessage, TransportAdapter } from '../transport/transportTypes';
import { archiveMessageKey } from './chatArchiveMessageKey';
import { enqueueJob, JOB_PRIORITIES, type BotJobQueue } from '../jobs/queue';

// A job may resume in a different process after the journal has rotated.
// Keep a transport cursor only, never the text or attachments.
type Cursor = { messageId: string; fromMe: boolean; senderWid?: string | undefined; at: number };
function cursor(message: NormalizedMessage): Cursor {
  return { messageId: message.id, fromMe: message.fromMe, senderWid: message.authorWid || message.senderWid,
    at: message.timestamp.getTime() };
}
type WindowStart = { session: string; from: number };
type Window = WindowStart & { until: number };
type DiscoveryPage = Window & { kind: 'discover'; cursor?: string };
export type RecoveryJob =
  | (WindowStart & { kind: 'discover'; until?: never; cursor?: never })
  | DiscoveryPage
  | (Window & { kind: 'repair'; chatId: string; missingId?: string; before?: Cursor });
type Dependencies = {
  db: PrismaClient;
  binding: string;
  session: string;
  queue: BotJobQueue;
  archive: Pick<ChatArchiveService, 'archiveMessageIfEligible' | 'knownArchiveKeys'>;
  transport: Pick<TransportAdapter, 'getArchiveRecoveryMessages' | 'getChatMessages' | 'prepareChatHistoryForArchive' | 'downloadMedia'>;
};

export async function scheduleRecovery(queue: BotJobQueue, job: RecoveryJob) {
  const key = createHash('sha256')
    .update(JSON.stringify(job.until === undefined ? { ...job, queuedAt: Date.now() } : job))
    .digest('hex');
  await enqueueJob(queue, 'archive.recover', job, {
    jobId: 'archive-repair-' + key, delay: job.kind === 'discover' ? 60_000 : 15_000,
    priority: JOB_PRIORITIES.maintenance, attempts: 3
  });
}

async function discover(deps: Dependencies, job: DiscoveryPage) {
  const { from, until, cursor } = job;
  const page = await deps.transport.getArchiveRecoveryMessages?.({ from, until, ...(cursor ? { cursor } : {}) })
    .catch(() => undefined);
  if (!page) return 'inbound-record-unavailable';
  if (page.messages.length) {
    const byChat = new Map<string, typeof page.messages>();
    for (const message of page.messages) {
      const messages = byChat.get(message.chatId) ?? [];
      messages.push(message);
      byChat.set(message.chatId, messages);
    }
    // Only inspect conversations with existing archive content.
    const recorded = await deps.db.waChat.findMany({
      where: { runtimeBindingId: deps.binding, chatId: { in: [...byChat.keys()] }, lastMessageAt: { not: null } },
      select: { chatId: true }
    });
    for (const { chatId } of recorded) {
      const messages = byChat.get(chatId)!;
      const known = await deps.archive.knownArchiveKeys(chatId, messages);
      for (const message of messages) {
        const key = archiveMessageKey(chatId, message.id);
        if (known.has(key)) continue;
        const at = message.timestamp.getTime();
        await scheduleRecovery(deps.queue, { kind: 'repair', session: job.session, chatId, missingId: message.id,
          from: at, until: Math.max(until, at) });
        known.add(key);
      }
    }
  }
  if (page.nextCursor) await scheduleRecovery(deps.queue, { kind: 'discover', session: job.session, from, until, cursor: page.nextCursor });
}

export async function recoverHistory(deps: Dependencies, job: RecoveryJob) {
  // The initial job includes receipts during the readiness delay. Cursor pages carry the same end.
  const until = job.kind === 'discover' && job.cursor === undefined ? job.until ?? Date.now() : job.until;
  if (job.session !== deps.session || until === undefined || !Number.isFinite(job.from) || !Number.isFinite(until) || job.from > until) return;
  const report = async (outcome: string, recovered = 0, duplicates = 0, skipped = 0) => {
    await deps.db.auditLog.create({ data: {
      action: 'chat.archive.recovery',
      targetJson: { runtimeBindingId: deps.binding, ...(job.kind === 'repair' ? { chatId: job.chatId } : {}) },
      metadataJson: { outcome, recovered, duplicates, skipped, from: job.from, until }
    } });
  };
  try {
    if (job.kind === 'discover') {
      const outcome = await discover(deps, { ...job, until });
      if (outcome) await report(outcome);
      return;
    }
    const { chatId, missingId } = job;
    if (job.before && (!Number.isFinite(job.before.at) || job.before.at <= job.from || job.before.at > job.until)) return;
    const key = (id: string) => archiveMessageKey(chatId, id);
    const read = async () => (await deps.transport.getChatMessages(chatId, { limit: 2000 }))
      .filter(m => m.chatId === chatId && m.timestamp.getTime() <= (job.before?.at ?? job.until))
      .sort((a,b) => a.timestamp.getTime() - b.timestamp.getTime());
    let recovered = 0, duplicates = 0, skipped = 0;
    const seen = new Set<string>();
    const persist = async (page: NormalizedMessage[]) => {
      for (let offset = 0; offset < page.length; offset += 50) {
        const batch = page.slice(offset, offset + 50).filter(m => m.timestamp.getTime() >= job.from &&
          (!missingId || key(m.id) === key(missingId)) && !seen.has(key(m.id)));
        if (!batch.length) continue;
        const known = await deps.archive.knownArchiveKeys(chatId, batch);
        for (const message of batch) {
          const id = key(message.id);
          if (seen.has(id)) continue;
          seen.add(id);
          if (known.has(id)) { duplicates++; continue; }
          if (message.privacy?.viewOnce || message.privacy?.disappearing) { skipped++; continue; }
          const result = await deps.archive.archiveMessageIfEligible(message, {
            downloadMedia: id => deps.transport.downloadMedia(id)
          });
          if (result.archived) recovered++;
          else skipped++;
        }
      }
    };
    if (missingId && (await deps.archive.knownArchiveKeys(chatId, [{ id: missingId, timestamp: new Date(job.from) }])).has(key(missingId))) {
      return await report('already-covered', 0, 1);
    }
    const local = await read();
    await persist(local);
    // If more history arrived between jobs, commit it before advancing again.
    const anchor = local[0] && (!job.before || local[0].timestamp.getTime() < job.before.at)
      ? cursor(local[0]) : job.before;
    const finish = (status: string) => report(status, recovered, duplicates, skipped);
    if (missingId && seen.has(key(missingId))) return await finish(skipped ? 'excluded' : 'covered');
    if (!anchor) return await finish('no-anchor');
    // Do not infer a gap from silence. An observed missed write, or a truncated
    // history response within a known outage, is required to contact the primary.
    if (!missingId && !job.before && (local.length < 2000 || !local.some(m => m.isHistoryMessage))) {
      return await finish('local-only');
    }
    if (anchor.at <= job.from) return await finish(missingId ? 'unavailable' : 'boundary');
    const sync = await deps.transport.prepareChatHistoryForArchive(chatId, {
      syncMessageCount: 50, syncWaitMs: 3000, exactAnchor: true,
      oldestMessage: { chatId, messageId: anchor.messageId, timestamp: new Date(anchor.at),
        senderWid: anchor.senderWid, fromMe: anchor.fromMe }
    });
    if (!sync.historySync?.started) return await finish('unavailable');
    const page = await read();
    // WhatsApp timestamps have second precision. Persist distinct same-second
    // siblings even when the previous page ended in the middle of that second.
    await persist(page.filter(m => m.timestamp.getTime() === anchor.at));
    if (missingId && seen.has(key(missingId))) return await finish(skipped ? 'excluded' : 'covered');
    const earlier = page.filter(m => m.timestamp.getTime() < anchor.at);
    if (!earlier.length) return await finish('no-progress');
    await persist(earlier);
    if (missingId && seen.has(key(missingId))) return await finish(skipped ? 'excluded' : 'covered');
    const before = cursor(earlier[0]!);
    if (before.at <= job.from) return await finish(missingId ? 'unavailable' : 'boundary');
    // Each continuation is a durable checkpoint. A replay after a crash rechecks stored keys.
    await scheduleRecovery(deps.queue, { ...job, before });
    await finish('continued');
  } catch (error) {
    await report('failed');
    throw error;
  }
}
