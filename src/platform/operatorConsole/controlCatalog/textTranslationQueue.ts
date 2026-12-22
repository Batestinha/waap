import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { JobRecordStatus, type Prisma } from '@prisma/client';
import { logger } from '../../logging/logger';

/**
 * 12-09: translations of saved text run in the background, once editing has paused. Settings save as the operator
 * types, and each save used to translate its changed text before it stored anything: one edit of an Event Manager
 * group description made 9 saves, 10 translations and 8 refused attempts in 2.5 minutes. Now a save stores the text
 * and queues its field ids here. They are translated together once nothing has changed for QUIET_MS, or at the latest
 * MAX_WAIT_MS after the first one. A failed translation retries on its own with a growing pause. The queue lives in
 * JobRecord rows, so a console restart resumes it.
 */
export const TEXT_TRANSLATION_QUIET_MS = 30_000;
export const TEXT_TRANSLATION_MAX_WAIT_MS = 120_000;
export const TEXT_TRANSLATION_JOB_TYPE = 'configured-text-translation';
/** Pauses after the 1st, 2nd, … failed attempt; the last one repeats. */
export const TEXT_TRANSLATION_RETRY_MS = [60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000] as const;

export type TextTranslationTarget =
  | { kind: 'plugin-profile-config'; controlId: string; runtimeBindingId: string; pluginId: string; profileId: string }
  | { kind: 'message-catalog'; controlId: string; runtimeBindingId: string; namespace: string; profileId?: string | undefined };

export interface TextTranslationJob {
  target: TextTranslationTarget;
  fieldIds: string[];
  /** When the oldest untranslated change was saved. */
  firstPendingAt?: string | undefined;
  dueAt?: string | undefined;
  attempts: number;
  lastError?: string | undefined;
  lastTranslatedAt?: string | undefined;
}

export interface TextTranslationStatus {
  pending: number;
  dueAt?: string | undefined;
  attempts: number;
  lastError?: string | undefined;
  lastTranslatedAt?: string | undefined;
}

export interface TextTranslationJobStore {
  load(id: string): Promise<TextTranslationJob | undefined>;
  save(id: string, job: TextTranslationJob): Promise<void>;
  pending(): Promise<Array<{ id: string; job: TextTranslationJob }>>;
}

/**
 * Translate the target's listed fields. Call `commit` with the ids that are done while holding the target's lock,
 * in the same critical section that stores the translations, so a save in between can never be marked done.
 */
export type TextTranslationRunner = (target: TextTranslationTarget, fieldIds: string[],
  commit: (done: string[]) => Promise<void>) => Promise<void>;

export function textTranslationKey(target: TextTranslationTarget): string {
  return target.kind === 'plugin-profile-config'
    ? `plugin:${target.pluginId}:${target.profileId}`
    : `catalog:${target.runtimeBindingId}:${target.namespace}:${target.profileId ?? ''}`;
}

export class TextTranslationQueue {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private stopped = false;

  constructor(private readonly options: {
    store: TextTranslationJobStore;
    run: TextTranslationRunner;
    quietMs?: number | undefined;
    maxWaitMs?: number | undefined;
    now?: (() => number) | undefined;
  }) {
    this.quietMs = options.quietMs ?? TEXT_TRANSLATION_QUIET_MS;
    this.maxWaitMs = options.maxWaitMs ?? TEXT_TRANSLATION_MAX_WAIT_MS;
    this.now = options.now ?? Date.now;
  }

  /** Serialize saves and translation commits of one stored text set. Hold it only around database work. */
  async withLock<T>(target: TextTranslationTarget, work: () => Promise<T>): Promise<T> {
    const key = textTranslationKey(target);
    const previous = this.locks.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(work);
    const tail = result.catch(() => undefined);
    this.locks.set(key, tail);
    void tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
    return result;
  }

  /** Called inside the target's lock, after the save that changed these fields was stored. */
  async schedule(target: TextTranslationTarget, fieldIds: readonly string[]): Promise<void> {
    if (!fieldIds.length) return;
    const id = jobId(target);
    const now = this.now();
    const job = await this.options.store.load(id) ?? { target, fieldIds: [], attempts: 0 };
    const first = job.fieldIds.length && job.firstPendingAt ? Date.parse(job.firstPendingAt) : now;
    // A failing translation keeps its pause: more typing must not turn into more refused requests.
    const backoff = job.attempts && job.dueAt ? Date.parse(job.dueAt) : 0;
    const due = Math.max(Math.min(now + this.quietMs, first + this.maxWaitMs), backoff);
    const next: TextTranslationJob = { ...job, target, fieldIds: [...new Set([...job.fieldIds, ...fieldIds])],
      firstPendingAt: new Date(first).toISOString(), dueAt: new Date(due).toISOString() };
    await this.options.store.save(id, next);
    this.arm(id, due);
  }

  /**
   * The operator left the editor, or asked for translations now. Leaving skips the rest of the quiet period but
   * keeps a retry pause; only an explicit "Try now" (retryNow) ends that pause too.
   */
  async flush(target: TextTranslationTarget, options: { retryNow?: boolean | undefined } = {}): Promise<TextTranslationStatus> {
    const id = jobId(target);
    await this.withLock(target, async () => {
      const job = await this.options.store.load(id);
      if (!job?.fieldIds.length || job.attempts && !options.retryNow) return;
      await this.options.store.save(id, { ...job, dueAt: new Date(this.now()).toISOString() });
      this.arm(id, this.now());
    });
    return this.status(target);
  }

  async status(target: TextTranslationTarget): Promise<TextTranslationStatus> {
    const job = await this.options.store.load(jobId(target));
    return { pending: job?.fieldIds.length ?? 0, attempts: job?.attempts ?? 0,
      ...(job?.fieldIds.length && job.dueAt ? { dueAt: job.dueAt } : {}),
      ...(job?.fieldIds.length && job.lastError ? { lastError: job.lastError } : {}),
      ...(job?.lastTranslatedAt ? { lastTranslatedAt: job.lastTranslatedAt } : {}) };
  }

  /** Resume translations a previous console process left waiting. */
  async start(): Promise<number> {
    this.stopped = false;
    const jobs = await this.options.store.pending();
    for (const { id, job } of jobs) this.arm(id, job.dueAt ? Date.parse(job.dueAt) : this.now());
    return jobs.length;
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Tests: run every job that is due now and wait for it. */
  async runDue(): Promise<void> {
    for (const { id, job } of await this.options.store.pending()) {
      if (!job.dueAt || Date.parse(job.dueAt) <= this.now()) await this.fire(id);
    }
  }

  private arm(id: string, dueAtMs: number): void {
    if (this.stopped) return;
    const existing = this.timers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.fire(id);
    }, Math.max(0, dueAtMs - this.now()));
    timer.unref?.();
    this.timers.set(id, timer);
  }

  private async fire(id: string): Promise<void> {
    const running = this.running.get(id);
    if (running) {
      // One translation at a time per text set; the one after it picks up what this save added.
      await running;
      return this.fire(id);
    }
    const work = this.attempt(id);
    this.running.set(id, work);
    try { await work; } finally { this.running.delete(id); }
  }

  private async attempt(id: string): Promise<void> {
    const job = await this.options.store.load(id);
    if (!job?.fieldIds.length) return;
    const dueAt = job.dueAt ? Date.parse(job.dueAt) : 0;
    if (dueAt > this.now()) return this.arm(id, dueAt);
    let committed = false;
    try {
      await this.options.run(job.target, job.fieldIds, async done => {
        committed = true;
        const latest = await this.options.store.load(id) ?? job;
        const remaining = latest.fieldIds.filter(field => !done.includes(field));
        await this.options.store.save(id, { ...latest, fieldIds: remaining, attempts: 0, lastError: undefined,
          ...(remaining.length ? {} : { firstPendingAt: undefined, dueAt: undefined }),
          lastTranslatedAt: new Date(this.now()).toISOString() });
      });
      if (!committed) throw new Error('The translation was not stored.');
    } catch (error) {
      if (!committed) {
        const latest = await this.options.store.load(id) ?? job;
        const attempts = latest.attempts + 1;
        const pause = TEXT_TRANSLATION_RETRY_MS[Math.min(attempts, TEXT_TRANSLATION_RETRY_MS.length) - 1]!;
        const due = this.now() + pause;
        await this.options.store.save(id, { ...latest, attempts, lastError: translationFailure(error), dueAt: new Date(due).toISOString() });
        logger.warn({ target: textTranslationKey(job.target), attempts, retryInMs: pause, err: error }, 'Saved text translation failed; retrying later');
        this.arm(id, due);
        return;
      }
      // Stored and marked done; only a follow-up (such as telling the plugin) failed.
      logger.warn({ target: textTranslationKey(job.target), err: error }, 'Saved text was translated, but a follow-up failed');
    }
    // Fields whose source changed again during this attempt stay; the save that changed them set their time.
    const after = await this.options.store.load(id);
    if (after?.fieldIds.length) this.arm(id, Math.max(after.dueAt ? Date.parse(after.dueAt) : 0, this.now() + this.quietMs));
  }
}

function jobId(target: TextTranslationTarget): string {
  return 'text-translation-' + createHash('sha256').update(textTranslationKey(target)).digest('hex').slice(0, 40);
}

/** What the operator sees: the language that failed, never provider details. */
function translationFailure(error: unknown): string {
  const locale = error && typeof error === 'object' && 'targetLocale' in error && typeof error.targetLocale === 'string' ? error.targetLocale : '';
  if (locale) return `No AI account translated it to ${locale}.`;
  const status = error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : undefined;
  return status === 409 ? 'The text changed while it was being translated.' : 'The translation could not be stored.';
}

function storedJob(payload: Prisma.JsonValue): TextTranslationJob {
  const job = payload as unknown as TextTranslationJob;
  const target = job.target as TextTranslationTarget & { unitId?: string; scopeId?: string };
  const { unitId, scopeId, ...current } = target;
  const profileId = current.profileId ?? unitId ?? scopeId;
  if (current.kind === 'plugin-profile-config' && !profileId) throw new Error('Missing translation profile.');
  return { ...job, target: { ...current, ...(profileId ? { profileId } : {}) } };
}

export class PrismaTextTranslationJobStore implements TextTranslationJobStore {
  constructor(private readonly db: PrismaClient) {}

  async load(id: string): Promise<TextTranslationJob | undefined> {
    const row = await this.db.jobRecord.findUnique({ where: { id } });
    return row && row.type === TEXT_TRANSLATION_JOB_TYPE ? storedJob(row.payloadJson) : undefined;
  }

  async save(id: string, job: TextTranslationJob): Promise<void> {
    const payloadJson = JSON.parse(JSON.stringify(job)) as Prisma.InputJsonObject;
    const status = job.fieldIds.length ? JobRecordStatus.PENDING : JobRecordStatus.COMPLETED;
    const data = { payloadJson, status, attempts: job.attempts, lastError: job.lastError ?? null };
    await this.db.jobRecord.upsert({ where: { id }, create: { id, type: TEXT_TRANSLATION_JOB_TYPE, ...data }, update: data });
  }

  async pending(): Promise<Array<{ id: string; job: TextTranslationJob }>> {
    const rows = await this.db.jobRecord.findMany({ where: { type: TEXT_TRANSLATION_JOB_TYPE, status: JobRecordStatus.PENDING }, orderBy: { createdAt: 'asc' } });
    return rows.map(row => ({ id: row.id, job: storedJob(row.payloadJson) }));
  }
}

/** For tests and databases without the job table. */
export class MemoryTextTranslationJobStore implements TextTranslationJobStore {
  readonly jobs = new Map<string, TextTranslationJob>();

  async load(id: string): Promise<TextTranslationJob | undefined> {
    const job = this.jobs.get(id);
    return job ? structuredClone(job) : undefined;
  }

  async save(id: string, job: TextTranslationJob): Promise<void> {
    this.jobs.set(id, JSON.parse(JSON.stringify(job)) as TextTranslationJob);
  }

  async pending(): Promise<Array<{ id: string; job: TextTranslationJob }>> {
    return [...this.jobs].filter(([, job]) => job.fieldIds.length).map(([id, job]) => ({ id, job: structuredClone(job) }));
  }
}
