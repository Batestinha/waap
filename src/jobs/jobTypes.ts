export const JOB_TYPES = [
  'poll.finalize',
  'decisionPoll.reconcile',
  'calendar.regenerate',
  'piwigo.upload',
  'outbox.send',
  'group.capabilityCheck'
] as const;

export type JobType = (typeof JOB_TYPES)[number];

export interface BotJobPayloads {
  'poll.finalize': { pollId: string };
  'decisionPoll.reconcile': { decisionPollId: string };
  'calendar.regenerate': { scopeId: string };
  'piwigo.upload': { uploadId: string };
  'outbox.send': { limit?: number };
  'group.capabilityCheck': { chatId: string };
}

export type BotJob<T extends JobType = JobType> = T extends JobType
  ? {
      type: T;
      payload: BotJobPayloads[T];
    }
  : never;
