import { enqueueJob, JOB_PRIORITIES, type BotJobQueue } from './queue';

export const CONTACT_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

/** Refreshes contacts at start and every 10 minutes (a timer adds the job; the job id keeps it single). */
const timers = new Map<string, ReturnType<typeof setInterval>>();

export async function scheduleContactRefresh(queue: BotJobQueue): Promise<() => void> {
  const add = (jobId: string) => enqueueJob(queue, 'contacts.refresh', {}, {
    jobId, removeOnComplete: true, priority: JOB_PRIORITIES.maintenance
  });
  await add('contacts.refresh.startup');
  clearInterval(timers.get(queue.name));
  const timer = setInterval(() => { void add('contacts.refresh.periodic').catch(() => undefined); }, CONTACT_REFRESH_INTERVAL_MS);
  timer.unref();
  timers.set(queue.name, timer);
  return () => { clearInterval(timer); timers.delete(queue.name); };
}
