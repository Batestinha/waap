export const JOB_TYPES = [
  'decisionPoll.reconcile',
  'outbox.send',
  'group.capabilityCheck',
  'contacts.refresh'
] as const;

export type JobType = (typeof JOB_TYPES)[number];

export interface BotJobPayloads {
  'decisionPoll.reconcile': { decisionPollId: string };
  'outbox.send': { limit?: number };
  'group.capabilityCheck': { chatId: string };
  'contacts.refresh': Record<string, never>;
}

export type BotJob<T extends JobType = JobType> = T extends JobType
  ? {
      type: T;
      payload: BotJobPayloads[T];
    }
  : never;
