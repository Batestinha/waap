import type { PluginDataStore } from '../../../platform/pluginRuntime/manager/pluginDataStore';

export const PUBLISHER_POLL_CLOSE_JOB = 'community-publisher.poll.close';
export const PUBLISHER_OUTING_CLEANUP_JOB = 'community-publisher.outing.cleanup';

export type PublisherPollStatus = 'open' | 'closed' | 'failed';

export interface PublisherPollOuting {
  enabled: boolean;
  dateAt?: string | undefined;
  location?: string | undefined;
  attendingOptionNumber?: number | undefined;
  timezone?: string | undefined;
  communityGroupWid?: string | undefined;
  groupWid?: string | undefined;
  groupTitle?: string | undefined;
  participantWids?: string[] | undefined;
  lifecycleStatus?: 'pending' | 'active' | 'skipped' | 'cleanup_completed' | 'failed' | undefined;
  groupCreatedAt?: string | undefined;
  archiveEnsuredAt?: string | undefined;
  eventRequestedAt?: string | undefined;
  cleanupAt?: string | undefined;
  cleanupStatus?: 'pending' | 'completed' | 'failed' | undefined;
  cleanupError?: string | undefined;
}

export interface PublisherPollTallyOption {
  number: number;
  label: string;
  votes: number;
  voterWids: string[];
}

export interface PublisherPollTally {
  totalVoters: number;
  options: PublisherPollTallyOption[];
}

export interface PublisherPollRecord {
  id: string;
  scopeId: string;
  announcementGroupWid: string;
  actorWid: string;
  actorLabel?: string | undefined;
  sourceChatId: string;
  sourceMessageId?: string | undefined;
  flowSessionId?: string | undefined;
  pollWaMsgId: string;
  question: string;
  attributedQuestion: string;
  options: string[];
  deadlineAt: string;
  outing: PublisherPollOuting;
  status: PublisherPollStatus;
  createdAt: string;
  updatedAt: string;
  closedAt?: string | undefined;
  tally?: PublisherPollTally | undefined;
}

export interface PublisherPollDraftMetadata {
  flowSessionId: string;
  scopeId: string;
  actorWid: string;
  actorLabel?: string | undefined;
  sourceChatId: string;
  sourceMessageId?: string | undefined;
  createdAt: string;
}

const pollKey = (pollId: string) => `publisher-poll:${pollId}`;
const pollIndexKey = (scopeId: string) => `publisher-poll-index:${scopeId}`;
const draftKey = (flowSessionId: string) => `publisher-poll-draft:${flowSessionId}`;

export async function savePublisherPoll(dataStore: PluginDataStore, record: PublisherPollRecord): Promise<void> {
  await dataStore.set(pollKey(record.id), record, record.scopeId);
  const ids = new Set(await listPublisherPollIds(dataStore, record.scopeId));
  ids.add(record.id);
  await dataStore.set(pollIndexKey(record.scopeId), [...ids].sort(), record.scopeId);
}

export async function getPublisherPoll(
  dataStore: PluginDataStore,
  scopeId: string,
  pollId: string
): Promise<PublisherPollRecord | undefined> {
  return dataStore.get<PublisherPollRecord>(pollKey(pollId), scopeId);
}

export async function updatePublisherPoll(
  dataStore: PluginDataStore,
  scopeId: string,
  pollId: string,
  patch: Partial<PublisherPollRecord>
): Promise<PublisherPollRecord | undefined> {
  const existing = await getPublisherPoll(dataStore, scopeId, pollId);
  if (!existing) {
    return undefined;
  }
  const next = {
    ...existing,
    ...patch,
    updatedAt: new Date().toISOString()
  };
  await savePublisherPoll(dataStore, next);
  return next;
}

export async function listPublisherPollIds(dataStore: PluginDataStore, scopeId: string): Promise<string[]> {
  return await dataStore.get<string[]>(pollIndexKey(scopeId), scopeId) ?? [];
}

export async function savePublisherPollDraft(
  dataStore: PluginDataStore,
  draft: PublisherPollDraftMetadata
): Promise<void> {
  await dataStore.set(draftKey(draft.flowSessionId), draft, draft.scopeId);
}

export async function getPublisherPollDraft(
  dataStore: PluginDataStore,
  scopeId: string,
  flowSessionId: string
): Promise<PublisherPollDraftMetadata | undefined> {
  return dataStore.get<PublisherPollDraftMetadata>(draftKey(flowSessionId), scopeId);
}
