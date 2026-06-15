import { enqueueJob, type BotJobQueue } from './queue';

export const CONTACT_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

export async function scheduleContactRefresh(queue: BotJobQueue): Promise<void> {
  await enqueueJob(queue, 'contacts.refresh', {}, {
    jobId: 'contacts.refresh.startup',
    removeOnComplete: 10
  });
  await enqueueJob(queue, 'contacts.refresh', {}, {
    jobId: 'contacts.refresh.periodic',
    repeat: { every: CONTACT_REFRESH_INTERVAL_MS },
    removeOnComplete: 10
  });
}
