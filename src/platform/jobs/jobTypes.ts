export const JOB_TYPES = [
  'flowSession.expire',
  'flowSession.complete',
  'flowPrompt.expire',
  'flowPrompt.reconcile',
  'eventAnnouncement.sync',
  'workflow.reconcile',
  'outbox.send',
  'crew.assist',
  'group.capabilityCheck',
  'group.communityChild',
  'archive.recover',
  'contacts.refresh',
  'languagePack.prepare',
  'plugin.job',
  'plugin.deferredAction'
] as const;

export type JobType = (typeof JOB_TYPES)[number];

export interface BotJobPayloads {
  'archive.recover': import('../chatArchive/historyRecovery').RecoveryJob;
  'flowSession.expire': { flowSessionId: string };
  'flowSession.complete': { flowSessionId: string };
  'flowPrompt.expire': { flowPromptId: string };
  'flowPrompt.reconcile': { flowPromptId: string };
  'eventAnnouncement.sync': { eventId: string };
  'workflow.reconcile': { runId: string; expectRevision?: number | undefined };
  'outbox.send': { limit?: number };
  'group.communityChild': import('../governance/groups/crewChildCoverage').ChildCoverageRequest;
  'crew.assist': { requestId: string };
  'group.capabilityCheck': { chatId: string };
  'contacts.refresh': Record<string, never>;
  'languagePack.prepare': { revisionId: string };
  'plugin.job': {
    assistance?: import('../../../packages/plugin-sdk/src/jobs').CrewJobAssistance | undefined;
    commandConversation?: import('../../../packages/plugin-sdk/src/command-interaction').CommandConversationContext | undefined;
    pluginId: string;
    jobName: string;
    unitId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    payload: unknown;
  };
  /** 12-09: a plugin action the pace refused, run when it allows it (pluginActionExecutor.ts). */
  'plugin.deferredAction': {
    pluginId: string;
    unitId: string;
    actorIdentityId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    deliveryClass?: import('@prisma/client').OutboxDeliveryClass | undefined;
    action: import('../pluginRuntime/runtime/pluginActionTypes').PluginAction;
    /** Its intent (actionIntents.ts): it replays only while no later action changed the same thing. */
    intent?: string | undefined;
    /** When the action was first refused. */
    deferredAt: string;
  };
}

export type BotJob<T extends JobType = JobType> = T extends JobType
  ? {
      statisticsTraffic?: import('../statistics/context').StatisticsTraffic;
      /** Crew work (paceEnqueue.ts): the crew's own key for it; the job id is its hash. */
      workKey?: string | undefined;
      type: T;
      payload: BotJobPayloads[T];
    }
  : never;
