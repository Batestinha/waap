export const JOB_TYPES = [
  'flowSession.expire',
  'flowSession.complete',
  'flowPrompt.expire',
  'flowPrompt.reconcile',
  'eventAnnouncement.sync',
  'workflow.reconcile',
  'outbox.send',
  'group.capabilityCheck',
  'contacts.refresh',
  'languagePack.prepare',
  'plugin.job'
] as const;

export type JobType = (typeof JOB_TYPES)[number];

export interface BotJobPayloads {
  'flowSession.expire': { flowSessionId: string };
  'flowSession.complete': { flowSessionId: string };
  'flowPrompt.expire': { flowPromptId: string };
  'flowPrompt.reconcile': { flowPromptId: string };
  'eventAnnouncement.sync': { eventId: string };
  'workflow.reconcile': { runId: string; expectRevision?: number | undefined };
  'outbox.send': { limit?: number };
  'group.capabilityCheck': { chatId: string };
  'contacts.refresh': Record<string, never>;
  'languagePack.prepare': { revisionId: string };
  'plugin.job': {
    commandConversation?: import('../../../packages/plugin-sdk/src/command-interaction').CommandConversationContext | undefined;
    pluginId: string;
    jobName: string;
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    payload: unknown;
  };
}

export type BotJob<T extends JobType = JobType> = T extends JobType
  ? {
      statisticsTraffic?: import('../statistics/context').StatisticsTraffic;
      type: T;
      payload: BotJobPayloads[T];
    }
  : never;
