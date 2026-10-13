import { z } from 'zod';
import type { ChatArchiveAuthorIdentity } from './chatArchiveService';
import { comparePollVoteRevisions } from '../transport/pollVoteOrdering';

const pollVoteSelectionSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
  ordinal: z.number().int().nonnegative().optional()
}).strict().refine((selection) => selection.id || selection.name || selection.ordinal !== undefined, {
  message: 'A poll vote selection must identify an option.'
});

export const pollVoteStateEventPayloadSchema = z.object({
  version: z.literal(1),
  kind: z.literal('poll_vote'),
  selectedOptions: z.array(pollVoteSelectionSchema)
}).strict();

export const eventResponseStateEventPayloadSchema = z.object({
  version: z.literal(1),
  kind: z.literal('event_response'),
  response: z.enum(['going', 'not_going', 'maybe']),
  guestCount: z.number().int().nonnegative().optional()
}).strict();

export const liveLocationStateEventPayloadSchema = z.object({
  version: z.literal(1),
  kind: z.literal('live_location'),
  location: z.object({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    accuracyMeters: z.number().finite().nonnegative().optional(),
    speedMetersPerSecond: z.number().finite().nonnegative().optional(),
    headingDegrees: z.number().finite().min(0).max(360).optional(),
    sequenceNumber: z.number().int().nonnegative().optional()
  }).strict()
}).strict();

const messageEditRevisionSchema = z.object({
  bodyText: z.string(),
  messageType: z.string().trim().min(1).max(120),
  hasMedia: z.boolean()
}).strict();

export const messageEditStateEventPayloadSchema = z.object({
  version: z.literal(1),
  kind: z.literal('message_edit'),
  before: messageEditRevisionSchema,
  after: messageEditRevisionSchema
}).strict();

export const chatArchiveObjectStatePayloadSchema = z.discriminatedUnion('kind', [
  pollVoteStateEventPayloadSchema,
  eventResponseStateEventPayloadSchema,
  liveLocationStateEventPayloadSchema,
  messageEditStateEventPayloadSchema
]);

export type ChatArchiveObjectStatePayload = z.infer<typeof chatArchiveObjectStatePayloadSchema>;
export type PollVoteStateEventPayload = z.infer<typeof pollVoteStateEventPayloadSchema>;

export type ChatArchiveObjectStateEventKind = 'POLL_VOTE' | 'EVENT_RESPONSE' | 'LIVE_LOCATION' | 'MESSAGE_EDIT';

export interface ChatArchiveObjectStateEvent {
  id: string;
  sourceWaMsgId: string;
  targetWaMsgId: string;
  eventKind: ChatArchiveObjectStateEventKind;
  actorWid?: string | null | undefined;
  actorIdentity?: ChatArchiveAuthorIdentity | undefined;
  payload: ChatArchiveObjectStatePayload;
  occurredAt: Date;
  receivedAt?: Date | null | undefined;
  receiptOrderingReviewRequired?: boolean | undefined;
  removed: boolean;
}

export interface ChatArchivePollVote {
  actorWid: string;
  actorIdentity?: ChatArchiveAuthorIdentity | undefined;
  selectedOptions: PollVoteStateEventPayload['selectedOptions'];
  occurredAt: Date;
  receivedAt?: Date | undefined;
  sourceWaMsgId: string;
}

export interface ChatArchivePollOptionState {
  id?: string | undefined;
  name?: string | undefined;
  ordinal?: number | undefined;
  voteCount: number;
  voterWids: string[];
}

export interface ChatArchivePollState {
  votes: ChatArchivePollVote[];
  options: ChatArchivePollOptionState[];
  totalVoters: number;
  asOf: Date;
}

export interface ChatArchiveEventResponse {
  actorWid: string;
  actorIdentity?: ChatArchiveAuthorIdentity | undefined;
  response: 'going' | 'not_going' | 'maybe';
  guestCount?: number | undefined;
  occurredAt: Date;
  sourceWaMsgId: string;
}

export interface ChatArchiveEventResponseState {
  responses: ChatArchiveEventResponse[];
  going: number;
  notGoing: number;
  maybe: number;
  extraGuests: number;
  asOf: Date;
}

export interface ChatArchiveLiveLocationState {
  actorWid?: string | undefined;
  actorIdentity?: ChatArchiveAuthorIdentity | undefined;
  location: z.infer<typeof liveLocationStateEventPayloadSchema>['location'];
  occurredAt: Date;
  sourceWaMsgId: string;
  asOf: Date;
}

export function parseChatArchiveObjectStatePayload(value: unknown): ChatArchiveObjectStatePayload {
  return chatArchiveObjectStatePayloadSchema.parse(value);
}

export function pollStateAt(
  events: readonly ChatArchiveObjectStateEvent[],
  asOf: Date,
  declaredOptions: ReadonlyArray<{ id?: string | undefined; name?: string | undefined; ordinal?: number | undefined }> = []
): ChatArchivePollState {
  const latestByActor = new Map<string, ChatArchiveObjectStateEvent & { payload: PollVoteStateEventPayload }>();
  for (const event of events) {
    if (
      event.eventKind !== 'POLL_VOTE'
      || event.payload.kind !== 'poll_vote'
      || !event.actorWid
      || event.occurredAt.getTime() > asOf.getTime()
      || (event.receivedAt !== null && event.receivedAt !== undefined
        && event.receivedAt.getTime() > asOf.getTime())
    ) {
      continue;
    }
    const actorKey = archiveObjectStateActorKey(event);
    const existing = latestByActor.get(actorKey);
    if (
      !existing
      || comparePollVoteRevisions(
        archivePollVoteOrder(event),
        archivePollVoteOrder(existing)
      ) > 0
    ) {
      latestByActor.set(actorKey, event as ChatArchiveObjectStateEvent & { payload: PollVoteStateEventPayload });
    }
  }

  const votes = [...latestByActor.values()]
    .filter((event) => !event.removed && event.payload.selectedOptions.length > 0)
    .sort((left, right) => left.occurredAt.getTime() - right.occurredAt.getTime())
    .map((event): ChatArchivePollVote => ({
      actorWid: event.actorWid!,
      ...(event.actorIdentity ? { actorIdentity: event.actorIdentity } : {}),
      selectedOptions: event.payload.selectedOptions,
      occurredAt: event.occurredAt,
      ...(event.receivedAt ? { receivedAt: event.receivedAt } : {}),
      sourceWaMsgId: event.sourceWaMsgId
    }));

  const optionStates = new Map<string, ChatArchivePollOptionState>();
  for (const option of declaredOptions) {
    optionStates.set(pollOptionKey(option), {
      ...option,
      voteCount: 0,
      voterWids: []
    });
  }
  for (const vote of votes) {
    for (const option of vote.selectedOptions) {
      const key = matchingPollOptionKey(option, declaredOptions);
      const state = optionStates.get(key) ?? {
        ...option,
        voteCount: 0,
        voterWids: []
      };
      state.voteCount += 1;
      state.voterWids.push(vote.actorWid);
      optionStates.set(key, state);
    }
  }

  return {
    votes,
    options: [...optionStates.values()].sort(comparePollOptions),
    totalVoters: votes.length,
    asOf
  };
}

function archivePollVoteOrder(
  event: Pick<ChatArchiveObjectStateEvent, 'occurredAt' | 'receivedAt' | 'sourceWaMsgId'>
) {
  return {
    interactedAt: event.occurredAt,
    receivedAt: event.receivedAt ?? undefined,
    sourceWaMsgId: event.sourceWaMsgId
  };
}

export function eventResponseStateAt(
  events: readonly ChatArchiveObjectStateEvent[],
  asOf: Date
): ChatArchiveEventResponseState {
  const latestByActor = new Map<string, ChatArchiveObjectStateEvent & {
    payload: z.infer<typeof eventResponseStateEventPayloadSchema>;
  }>();
  for (const event of events) {
    if (
      event.eventKind !== 'EVENT_RESPONSE'
      || event.payload.kind !== 'event_response'
      || !event.actorWid
      || event.occurredAt.getTime() > asOf.getTime()
    ) {
      continue;
    }
    const actorKey = archiveObjectStateActorKey(event);
    const existing = latestByActor.get(actorKey);
    if (!existing || stateEventIsLater(event, existing)) {
      latestByActor.set(actorKey, event as ChatArchiveObjectStateEvent & {
        payload: z.infer<typeof eventResponseStateEventPayloadSchema>;
      });
    }
  }
  const responses = [...latestByActor.values()]
    .filter((event) => !event.removed)
    .sort(compareStateEvents)
    .map((event): ChatArchiveEventResponse => ({
      actorWid: event.actorWid!,
      ...(event.actorIdentity ? { actorIdentity: event.actorIdentity } : {}),
      response: event.payload.response,
      ...(event.payload.guestCount !== undefined ? { guestCount: event.payload.guestCount } : {}),
      occurredAt: event.occurredAt,
      sourceWaMsgId: event.sourceWaMsgId
    }));
  return {
    responses,
    going: responses.filter((response) => response.response === 'going').length,
    notGoing: responses.filter((response) => response.response === 'not_going').length,
    maybe: responses.filter((response) => response.response === 'maybe').length,
    extraGuests: responses.reduce((total, response) => total + (response.guestCount ?? 0), 0),
    asOf
  };
}

export function liveLocationStateAt(
  events: readonly ChatArchiveObjectStateEvent[],
  asOf: Date
): ChatArchiveLiveLocationState | undefined {
  const candidates = events.filter((event): event is ChatArchiveObjectStateEvent & {
    payload: z.infer<typeof liveLocationStateEventPayloadSchema>;
  } => event.eventKind === 'LIVE_LOCATION'
    && event.payload.kind === 'live_location'
    && !event.removed
    && event.occurredAt.getTime() <= asOf.getTime());
  const latest = candidates.sort((left, right) =>
    -compareStateEvents(left, right)
    || (right.payload.location.sequenceNumber ?? -1) - (left.payload.location.sequenceNumber ?? -1)
  )[0];
  if (!latest) {
    return undefined;
  }
  return {
    ...(latest.actorWid ? { actorWid: latest.actorWid } : {}),
    ...(latest.actorIdentity ? { actorIdentity: latest.actorIdentity } : {}),
    location: latest.payload.location,
    occurredAt: latest.occurredAt,
    sourceWaMsgId: latest.sourceWaMsgId,
    asOf
  };
}

export function archiveObjectStateActorKey(
  event: Pick<ChatArchiveObjectStateEvent, 'actorWid' | 'actorIdentity'>
): string {
  return event.actorIdentity?.identityId
    ? `identity:${event.actorIdentity.identityId}`
    : `unresolved-observation:${event.actorWid ?? ''}`;
}

function matchingPollOptionKey(
  selection: { id?: string | undefined; name?: string | undefined; ordinal?: number | undefined },
  declaredOptions: ReadonlyArray<{ id?: string | undefined; name?: string | undefined; ordinal?: number | undefined }>
): string {
  const normalizedName = selection.name?.trim().toLocaleLowerCase();
  const declared = declaredOptions.find((option) =>
    Boolean(selection.id && option.id === selection.id)
    || (selection.ordinal !== undefined && option.ordinal === selection.ordinal)
    || Boolean(normalizedName && option.name?.trim().toLocaleLowerCase() === normalizedName)
  );
  return pollOptionKey(declared ?? selection);
}

function pollOptionKey(option: { id?: string | undefined; name?: string | undefined; ordinal?: number | undefined }): string {
  if (option.id) {
    return `id:${option.id}`;
  }
  if (option.ordinal !== undefined) {
    return `ordinal:${option.ordinal}`;
  }
  return `name:${option.name?.trim().toLocaleLowerCase() ?? ''}`;
}

function comparePollOptions(left: ChatArchivePollOptionState, right: ChatArchivePollOptionState): number {
  if (left.ordinal !== undefined || right.ordinal !== undefined) {
    return (left.ordinal ?? Number.MAX_SAFE_INTEGER) - (right.ordinal ?? Number.MAX_SAFE_INTEGER);
  }
  return (left.name ?? left.id ?? '').localeCompare(right.name ?? right.id ?? '');
}

function stateEventIsLater(
  candidate: Pick<ChatArchiveObjectStateEvent, 'occurredAt' | 'sourceWaMsgId'>,
  existing: Pick<ChatArchiveObjectStateEvent, 'occurredAt' | 'sourceWaMsgId'>
): boolean {
  return candidate.occurredAt.getTime() > existing.occurredAt.getTime()
    || (
      candidate.occurredAt.getTime() === existing.occurredAt.getTime()
      && candidate.sourceWaMsgId.localeCompare(existing.sourceWaMsgId) > 0
    );
}

function compareStateEvents(
  left: Pick<ChatArchiveObjectStateEvent, 'occurredAt' | 'sourceWaMsgId'>,
  right: Pick<ChatArchiveObjectStateEvent, 'occurredAt' | 'sourceWaMsgId'>
): number {
  return left.occurredAt.getTime() - right.occurredAt.getTime()
    || left.sourceWaMsgId.localeCompare(right.sourceWaMsgId);
}
