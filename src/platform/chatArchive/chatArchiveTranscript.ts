import { createHash } from 'node:crypto';
import { isOverlappingArchiveArrival } from './chatArchiveLiveWindow';
import {
  chatArchiveMessageTypeLabel,
  formatChatArchiveAuthor,
  type ChatArchiveAuthorIdentity,
  type ChatArchiveMediaSummary,
  type ChatArchiveSearchResult
} from './chatArchiveService';
import {
  archiveObjectStateActorKey,
  type ChatArchiveObjectStateEvent,
  type ChatArchivePollState,
  type PollVoteStateEventPayload
} from './chatArchiveObjectState';
import { comparePollVoteRevisions } from '../transport/pollVoteOrdering';
import type { ChatArchiveObjectView } from './chatArchiveObjectView';
import {
  classifyChatArchiveRow,
  isChatArchiveRowVisible,
  normalizeChatArchiveMessageType
} from './chatArchiveVisibility';

export interface ChatArchiveTranscript {
  messages: ChatArchiveTranscriptMessage[];
}

export interface ChatArchiveTranscriptMessage {
  archiveContent?: ChatArchiveSearchResult['archiveContent'];
  formState?: import('../whatsappControls/formReply').FormState | undefined;
  nativeContent?: import('../whatsappControls/nativeContent').NativeContent;
  /** Presentation-only annotation for a single-match search export. */
  archiveSearchMatch?: boolean | undefined;
  /** Server-side identity for grouping; the HTML renderer emits only a hash. */
  speakerIdentityId?: string | undefined;
  id: string;
  timestamp: Date;
  kind: 'message' | 'reaction-event' | 'object-state-event';
  direction: 'incoming' | 'outgoing' | 'system';
  author: ChatArchiveTranscriptIdentity;
  type: string;
  typeLabel: string;
  text: string;
  reply?: {
    messageId: string;
    author?: ChatArchiveTranscriptIdentity | undefined;
    text: string;
    typeLabel?: string | undefined;
    hasMedia: boolean;
    unavailable: boolean;
  } | undefined;
  reactions: Array<{
    emoji: string;
    reactors: ChatArchiveTranscriptIdentity[];
  }>;
  /** Bubble is already on an earlier page. The live edge must not insert a second copy. */
  liveRefresh?: boolean | undefined;
  liveArrival?: boolean | undefined;
  /** Replace the bubble already on screen. Chips and edited text come from this copy. */
  contentSync?: boolean | undefined;
  /** The reaction lines in this delta are the full current set for this message. */
  reactionSync?: boolean | undefined;
  reactionEvent?: {
    reactor: ChatArchiveTranscriptIdentity;
    /** Short hash of the person. Never a phone number or WhatsApp address. */
    personToken?: string | undefined;
    /** Stable line identity: person plus the rendered target, not the WhatsApp stanza. */
    lineKey?: string | undefined;
    /** Equals the target bubble's data-archive-message-id. */
    lineTargetId?: string | undefined;
    target: {
      messageId: string;
      author: ChatArchiveTranscriptIdentity;
      text: string;
      typeLabel: string;
      hasMedia: boolean;
      objectView?: ChatArchiveObjectView | undefined;
    };
    emoji: string;
  } | undefined;
  objectStateEvent?: {
    event: ChatArchiveObjectStateEvent;
    actor: ChatArchiveTranscriptIdentity;
    pollTransition?: 'voted' | 'changed' | 'cleared' | undefined;
    target: {
      messageId: string;
      author: ChatArchiveTranscriptIdentity;
      text: string;
      typeLabel: string;
      hasMedia: boolean;
      objectView?: ChatArchiveObjectView | undefined;
    };
  } | undefined;
  media: ChatArchiveMediaSummary[];
  payload?: ChatArchiveSearchResult['payload'];
  pollState?: ChatArchivePollState | undefined;
  objectView?: ChatArchiveObjectView | undefined;
}

export interface ChatArchiveTranscriptIdentity {
  avatarIdentityId?: string | undefined;
  name: string;
  reference?: string | undefined;
  avatarDataUrl?: string | undefined;
}

export const CHAT_ARCHIVE_POLL_VOTE_HYSTERESIS_MS = 30_000;

export function buildChatArchiveTranscript(
  messages: ChatArchiveSearchResult[],
  options: {
    avatarDataUrls?: Map<string, string> | undefined;
    since?: Date | undefined;
    until?: Date | undefined;
    /**
     * Live delta only. A reaction or object-state change keeps the current
     * bubble, and a reaction in the window emits the person's current emoji
     * rather than one line per stanza. Ordinary exports leave this unset.
     */
    liveEventTargets?: boolean | undefined;
    viewerIdentityIds?: ReadonlySet<string> | undefined;
    embeddedOwnMessageIds?: ReadonlySet<string> | undefined;
    privateViewerPerspective?: boolean | undefined;
  } = {}
): ChatArchiveTranscript {
  const transcriptMessages = messages.flatMap((message) => {
    if (!isChatArchiveRowVisible(message)) {
      return [];
    }
    const archivedMessage = transcriptMessage(
      message,
      options.avatarDataUrls,
      options.viewerIdentityIds,
      options.privateViewerPerspective,
      options.embeddedOwnMessageIds
    );
    const liveSince = options.liveEventTargets === true ? options.since : undefined;
    const live = liveSince !== undefined;
    const arrival = message.firstArchivedAt && { timestamp: message.timestamp, firstArchivedAt: message.firstArchivedAt };
    const liveArrival = liveSince && arrival && isOverlappingArchiveArrival(arrival, liveSince)
      && (!options.until || message.timestamp < options.until);
    const messageInWindow = timestampInTranscriptWindow(message.timestamp, options);
    const reactionsTouched = message.reactions.some((reaction) => timestampInTranscriptWindow(reaction.timestamp, options))
      || (live && message.reactionsChangedAt !== undefined && timestampInTranscriptWindow(message.reactionsChangedAt, options));
    const stateInWindow = (message.objectStateEvents ?? [])
      .some((event) => timestampInTranscriptWindow(event.occurredAt, options));
    const touched = reactionsTouched || stateInWindow;
    const reactionEvents = (live && reactionsTouched
      ? message.reactions.filter((reaction) => !reaction.removed && Boolean(reaction.emoji))
      : message.reactions
        .filter((reaction) => !reaction.removed && Boolean(reaction.emoji))
        .filter((reaction) => timestampInTranscriptWindow(reaction.timestamp, options)))
      .map((reaction): ChatArchiveTranscriptMessage => {
        const reactor = transcriptIdentity(
          reaction.reactorWid,
          reaction.reactorIdentity,
          false,
          options.avatarDataUrls
        );
        return {
          id: reaction.sourceMessageId,
          timestamp: reaction.timestamp,
          kind: 'reaction-event',
          direction: 'system',
          author: reactor,
          type: 'reaction',
          typeLabel: 'reaction',
          text: reaction.emoji,
          reactions: [],
          reactionEvent: {
            reactor,
            personToken: chatArchiveReactionPersonToken(
              reaction.reactorIdentity?.identityId || reaction.reactorWid
            ),
            target: {
              messageId: message.waMsgId,
              author: archivedMessage.author,
              text: archivedMessage.text,
              typeLabel: archivedMessage.typeLabel,
              hasMedia: message.hasMedia
            },
            emoji: reaction.emoji
          },
          media: []
        };
      });
    const hidePollVoters = archivedMessage.objectView?.kind === 'poll'
      && archivedMessage.objectView.hideParticipantName;
    const latestPollVoteByActor = new Map<string, ChatArchiveObjectStateEvent>();
    const objectStateEvents = coalescePollVoteBursts(
      [...(message.objectStateEvents ?? [])].sort(compareArchivedStateEvents),
      options.until
    )
      .flatMap((event): ChatArchiveTranscriptMessage[] => {
        const pollTransition = pollVoteTransition(event, latestPollVoteByActor);
        if (event.eventKind === 'POLL_VOTE' && event.actorWid) {
          latestPollVoteByActor.set(archiveObjectStateActorKey(event), event);
        }
        if (!timestampInTranscriptWindow(event.occurredAt, options)) {
          return [];
        }
        const visibleEvent = event.eventKind === 'POLL_VOTE' && hidePollVoters
          ? anonymizedPollEvent(event)
          : event;
        const actor = event.eventKind === 'POLL_VOTE' && hidePollVoters
          ? { name: 'Anonymous voter' }
          : transcriptIdentity(event.actorWid, event.actorIdentity, false, options.avatarDataUrls);
        const editBefore = event.payload.kind === 'message_edit'
          ? event.payload.before
          : undefined;
        return [{
          id: visibleEvent.sourceWaMsgId,
          timestamp: event.occurredAt,
          kind: 'object-state-event',
          direction: 'system',
          author: actor,
          type: objectStateEventType(event),
          typeLabel: objectStateEventType(event),
          text: objectStateEventText(event),
          reactions: [],
          objectStateEvent: {
            event: visibleEvent,
            actor,
            ...(pollTransition ? { pollTransition } : {}),
            target: {
              messageId: message.waMsgId,
              author: archivedMessage.author,
              text: editBefore?.bodyText ?? archivedMessage.text,
              typeLabel: editBefore
                ? chatArchiveMessageTypeLabel(editBefore.messageType)
                : archivedMessage.typeLabel,
              hasMedia: editBefore?.hasMedia ?? message.hasMedia,
              ...(event.eventKind === 'POLL_VOTE' && archivedMessage.objectView?.kind === 'poll'
                ? { objectView: archivedMessage.objectView }
                : {})
            }
          },
          media: []
        }];
      });
    const includeBubble = messageInWindow || liveArrival || (live && touched);
    return [
      ...(includeBubble ? [{
        ...archivedMessage,
        ...(liveArrival ? { liveArrival: true } : {}),
        ...(live && touched && !messageInWindow && !liveArrival ? { liveRefresh: true } : {}),
        ...(live && touched ? { contentSync: true } : {}),
        ...(live && reactionsTouched ? { reactionSync: true } : {})
      }] : []),
      ...reactionEvents,
      ...objectStateEvents
    ];
  });
  return {
    messages: transcriptMessages.sort((left, right) =>
      left.timestamp.getTime() - right.timestamp.getTime()
      || transcriptKindOrder(left.kind) - transcriptKindOrder(right.kind)
      || compareTranscriptObjectStateEvents(left, right)
      || left.id.localeCompare(right.id)
    )
  };
}

function coalescePollVoteBursts(
  events: readonly ChatArchiveObjectStateEvent[],
  until: Date | undefined
): ChatArchiveObjectStateEvent[] {
  const visibleAtCutoff = until
    ? events.filter((event) => event.occurredAt < until)
    : [...events];
  const passthrough: ChatArchiveObjectStateEvent[] = [];
  const pollVotesByActor = new Map<string, ChatArchiveObjectStateEvent[]>();

  for (const event of visibleAtCutoff) {
    if (event.eventKind !== 'POLL_VOTE' || event.payload.kind !== 'poll_vote' || !event.actorWid) {
      passthrough.push(event);
      continue;
    }
    const actorKey = archiveObjectStateActorKey(event);
    const actorEvents = pollVotesByActor.get(actorKey) ?? [];
    actorEvents.push(event);
    pollVotesByActor.set(actorKey, actorEvents);
  }

  const settledPollVotes: ChatArchiveObjectStateEvent[] = [];
  for (const actorEvents of pollVotesByActor.values()) {
    let previousState: ChatArchiveObjectStateEvent | undefined;
    let burstFinal: ChatArchiveObjectStateEvent | undefined;

    const settleBurst = (): void => {
      if (!burstFinal) {
        return;
      }
      if (!samePollVoteState(previousState, burstFinal)) {
        settledPollVotes.push(burstFinal);
      }
      previousState = burstFinal;
      burstFinal = undefined;
    };

    for (const event of actorEvents) {
      if (
        burstFinal
        && event.occurredAt.getTime() - burstFinal.occurredAt.getTime()
          > CHAT_ARCHIVE_POLL_VOTE_HYSTERESIS_MS
      ) {
        settleBurst();
      }
      burstFinal = event;
    }
    settleBurst();
  }

  return [...passthrough, ...settledPollVotes].sort(compareArchivedStateEvents);
}

/** Stable person token for a reaction line. The seed never appears in HTML. */
export function chatArchiveReactionPersonToken(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

/** Person plus the rendered target. A later emoji replaces this line. */
export function chatArchiveReactionLineKey(personToken: string, targetId: string): string {
  const target = /^[A-Za-z0-9_-]{1,80}$/u.test(targetId)
    ? targetId
    : createHash('sha256').update(targetId).digest('hex').slice(0, 20);
  return `r_${personToken}_${target}`;
}

function timestampInTranscriptWindow(
  timestamp: Date,
  window: { since?: Date | undefined; until?: Date | undefined }
): boolean {
  return (!window.since || timestamp >= window.since)
    && (!window.until || timestamp < window.until);
}

export function isArchiveViewerMessage(
  message: Pick<ChatArchiveSearchResult, 'fromMe' | 'authorIdentity'>,
  viewerIdentityIds: ReadonlySet<string> | undefined,
  privateViewerPerspective?: boolean
): boolean {
  const authorId = message.authorIdentity?.identityId;
  if (viewerIdentityIds && authorId) return viewerIdentityIds.has(authorId);
  // A verified 1:1 archive can identify legacy counterpart rows without a stable sender record.
  if (privateViewerPerspective) return !message.fromMe;
  return viewerIdentityIds === undefined && message.fromMe;
}

function transcriptMessage(
  message: ChatArchiveSearchResult,
  avatarDataUrls: Map<string, string> | undefined,
  viewerIdentityIds: ReadonlySet<string> | undefined,
  privateViewerPerspective: boolean | undefined,
  embeddedOwnMessageIds: ReadonlySet<string> | undefined
): ChatArchiveTranscriptMessage {
  const hidePollVoters = message.payload?.kind === 'poll' && message.payload.poll.hideParticipantName;
  const archiveDisposition = classifyChatArchiveRow(message).disposition;
  const outgoing = embeddedOwnMessageIds
    ? embeddedOwnMessageIds.has(message.searchDocumentId)
    : isArchiveViewerMessage(message, viewerIdentityIds, privateViewerPerspective);
  return {
    id: message.waMsgId,
    timestamp: message.timestamp,
    kind: 'message',
    direction: archiveDisposition === 'semantic_system'
      ? 'system'
      : outgoing ? 'outgoing' : 'incoming',
    author: transcriptIdentity(message.authorWid, message.authorIdentity, outgoing, avatarDataUrls),
    ...(message.authorIdentity?.identityId ? { speakerIdentityId: message.authorIdentity.identityId } : {}),
    type: message.messageType,
    typeLabel: chatArchiveMessageTypeLabel(message.messageType),
    text: displayMentions(message.bodyText, message.mentions),
    ...(message.archiveContent ? { archiveContent: message.archiveContent } : {}),
    ...(message.formState ? {formState:message.formState}:{}),
    ...(message.nativeContent ? {nativeContent:message.nativeContent}:{}),
    ...(message.replyTo
      ? {
          reply: {
            messageId: message.replyTo.messageId,
            ...(message.replyTo.authorWid || message.replyTo.authorIdentity
              ? {
                  author: transcriptIdentity(
                    message.replyTo.authorWid ?? undefined,
                    message.replyTo.authorIdentity,
                    false,
                    avatarDataUrls
                  )
                }
              : {}),
            text: displayMentions(archiveReplyText(message.replyTo), []),
            ...(message.replyTo.messageType
              ? { typeLabel: chatArchiveMessageTypeLabel(message.replyTo.messageType) }
              : {}),
            hasMedia: message.replyTo.hasMedia === true,
            unavailable: message.replyTo.bodyText === null
              && message.replyTo.messageType === null
              && message.replyTo.hasMedia === null
          }
        }
      : {}),
    reactions: groupReactions(message),
    media: message.media ?? [],
    ...(message.payload !== undefined ? { payload: message.payload } : {}),
    ...(message.pollState
      ? { pollState: hidePollVoters ? anonymizedPollState(message.pollState) : message.pollState }
      : {}),
    ...(message.objectView && message.objectView.kind !== 'unsupported'
      ? { objectView: message.objectView }
      : {})
  };
}

function archiveReplyText(reply: NonNullable<ChatArchiveSearchResult['replyTo']>): string {
  const bodyText = reply.bodyText ?? '';
  if (!reply.messageType || !/^\[[^\]\r\n]+\]$/.test(bodyText.trim())) {
    return bodyText;
  }
  const bodyToken = normalizeChatArchiveMessageType(bodyText.slice(1, -1));
  const messageType = normalizeChatArchiveMessageType(reply.messageType);
  if (reply.hasMedia && (bodyToken === messageType || bodyToken === 'media')) {
    return '';
  }
  const disposition = classifyChatArchiveRow({
    messageType: reply.messageType,
    bodyText,
    hasMedia: false
  }).disposition;
  return disposition === 'technical_hidden' || disposition === 'unsupported_diagnostic'
    ? ''
    : bodyText;
}

function anonymizedPollState(state: ChatArchivePollState): ChatArchivePollState {
  return {
    ...state,
    votes: [],
    options: state.options.map((option) => ({ ...option, voterWids: [] }))
  };
}

function anonymizedPollEvent(event: ChatArchiveObjectStateEvent): ChatArchiveObjectStateEvent {
  const publicEventId = `anonymous:${createHash('sha256')
    .update(`${event.id}\0${event.sourceWaMsgId}`)
    .digest('hex')}`;
  return {
    id: publicEventId,
    sourceWaMsgId: publicEventId,
    targetWaMsgId: event.targetWaMsgId,
    eventKind: event.eventKind,
    actorWid: null,
    payload: event.payload,
    occurredAt: event.occurredAt,
    receivedAt: event.receivedAt,
    receiptOrderingReviewRequired: event.receiptOrderingReviewRequired,
    removed: event.removed
  };
}

function compareArchivedStateEvents(
  left: ChatArchiveObjectStateEvent,
  right: ChatArchiveObjectStateEvent
): number {
  if (left.eventKind !== 'POLL_VOTE' || right.eventKind !== 'POLL_VOTE') {
    return left.occurredAt.getTime() - right.occurredAt.getTime()
      || left.sourceWaMsgId.localeCompare(right.sourceWaMsgId);
  }
  return comparePollVoteRevisions({
    interactedAt: left.occurredAt,
    receivedAt: left.receivedAt ?? undefined,
    sourceWaMsgId: left.sourceWaMsgId
  }, {
    interactedAt: right.occurredAt,
    receivedAt: right.receivedAt ?? undefined,
    sourceWaMsgId: right.sourceWaMsgId
  });
}

function compareTranscriptObjectStateEvents(
  left: ChatArchiveTranscriptMessage,
  right: ChatArchiveTranscriptMessage
): number {
  const leftEvent = left.objectStateEvent?.event;
  const rightEvent = right.objectStateEvent?.event;
  return leftEvent && rightEvent ? compareArchivedStateEvents(leftEvent, rightEvent) : 0;
}

function transcriptKindOrder(kind: ChatArchiveTranscriptMessage['kind']): number {
  return kind === 'message' ? 0 : kind === 'reaction-event' ? 1 : 2;
}

function objectStateEventType(event: ChatArchiveObjectStateEvent): string {
  switch (event.eventKind) {
    case 'POLL_VOTE':
      return 'poll vote';
    case 'EVENT_RESPONSE':
      return 'event response';
    case 'LIVE_LOCATION':
      return 'live location update';
    case 'MESSAGE_EDIT':
      return 'message edit';
  }
}

function objectStateEventText(event: ChatArchiveObjectStateEvent): string {
  switch (event.payload.kind) {
    case 'poll_vote':
      return pollVoteEventText(event.payload, event.removed);
    case 'event_response':
      return event.payload.guestCount === undefined
        ? event.payload.response
        : `${event.payload.response} (+${event.payload.guestCount})`;
    case 'live_location':
      return `${event.payload.location.latitude}, ${event.payload.location.longitude}`;
    case 'message_edit':
      return event.payload.after.bodyText
        || (event.payload.after.hasMedia
          ? `Attachment · ${chatArchiveMessageTypeLabel(event.payload.after.messageType)}`
          : chatArchiveMessageTypeLabel(event.payload.after.messageType));
  }
}

function pollVoteEventText(payload: PollVoteStateEventPayload, removed: boolean): string {
  if (removed || payload.selectedOptions.length === 0) {
    return '';
  }
  return payload.selectedOptions
    .map((option) => option.name ?? option.id ?? String(option.ordinal))
    .join(', ');
}

function pollVoteTransition(
  event: ChatArchiveObjectStateEvent,
  latestByActor: ReadonlyMap<string, ChatArchiveObjectStateEvent>
): 'voted' | 'changed' | 'cleared' | undefined {
  if (event.eventKind !== 'POLL_VOTE' || event.payload.kind !== 'poll_vote') {
    return undefined;
  }
  if (event.removed || event.payload.selectedOptions.length === 0) {
    return 'cleared';
  }
  const previous = event.actorWid ? latestByActor.get(archiveObjectStateActorKey(event)) : undefined;
  if (
    !previous
    || previous.eventKind !== 'POLL_VOTE'
    || previous.payload.kind !== 'poll_vote'
    || previous.removed
    || previous.payload.selectedOptions.length === 0
  ) {
    return 'voted';
  }
  return samePollSelections(previous.payload, event.payload) ? 'voted' : 'changed';
}

function samePollSelections(
  left: PollVoteStateEventPayload,
  right: PollVoteStateEventPayload
): boolean {
  const selectionKey = (selection: PollVoteStateEventPayload['selectedOptions'][number]): string =>
    `${selection.id ?? ''}\0${selection.name ?? ''}\0${selection.ordinal ?? ''}`;
  const leftKeys = left.selectedOptions.map(selectionKey).sort();
  const rightKeys = right.selectedOptions.map(selectionKey).sort();
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index]);
}

function samePollVoteState(
  left: ChatArchiveObjectStateEvent | undefined,
  right: ChatArchiveObjectStateEvent
): boolean {
  const leftSelections = activePollVoteSelections(left);
  const rightSelections = activePollVoteSelections(right);
  return leftSelections && rightSelections
    ? samePollSelections(leftSelections, rightSelections)
    : leftSelections === rightSelections;
}

function activePollVoteSelections(
  event: ChatArchiveObjectStateEvent | undefined
): PollVoteStateEventPayload | undefined {
  return event
    && event.eventKind === 'POLL_VOTE'
    && event.payload.kind === 'poll_vote'
    && !event.removed
    && event.payload.selectedOptions.length > 0
    ? event.payload
    : undefined;
}

export function transcriptIdentity(
  wid: string | null | undefined,
  identity: ChatArchiveAuthorIdentity | undefined,
  fromMe: boolean,
  avatarDataUrls?: Map<string, string> | undefined
): ChatArchiveTranscriptIdentity {
  const name = formatChatArchiveAuthor({ authorWid: wid, authorIdentity: identity, fromMe });
  const reference = stableIdentityReference(wid, identity);
  const avatar = avatarDataUrl(wid, identity, avatarDataUrls);
  return {
    name,
    ...(reference && reference !== name ? { reference } : {}),
    ...(identity?.identityId ? { avatarIdentityId: identity.identityId } : {}),
    ...(avatar ? { avatarDataUrl: avatar } : {})
  };
}

function displayMentions(
  body: string,
  mentions: ChatArchiveSearchResult['mentions']
): string {
  const characters = Array.from(body);
  const ordered = [...mentions].sort((left, right) => (right.start ?? -1) - (left.start ?? -1));
  const unresolved: typeof ordered = [];
  for (const mention of ordered) {
    const label = `@${formatChatArchiveAuthor({
      authorWid: mention.wid,
      authorIdentity: mention.identity,
      fromMe: false
    })}`;
    if (
      mention.start !== null
      && mention.start !== undefined
      && mention.length !== null
      && mention.length !== undefined
      && mention.start >= 0
      && mention.start + mention.length <= characters.length
    ) {
      characters.splice(mention.start, mention.length, ...Array.from(label));
      continue;
    }
    unresolved.push(mention);
  }
  let rendered = characters.join('');
  for (const mention of unresolved) {
    if (!mention.token) continue;
    const label = `@${formatChatArchiveAuthor({
      authorWid: mention.wid,
      authorIdentity: mention.identity,
      fromMe: false
    })}`;
    rendered = rendered.split(mention.token).join(label);
  }
  return rendered;
}

function groupReactions(message: ChatArchiveSearchResult): ChatArchiveTranscriptMessage['reactions'] {
  const grouped = new Map<string, ChatArchiveTranscriptIdentity[]>();
  for (const reaction of message.reactions) {
    if (reaction.removed || !reaction.emoji) {
      continue;
    }
    grouped.set(reaction.emoji, [
      ...(grouped.get(reaction.emoji) ?? []),
      transcriptIdentity(reaction.reactorWid, reaction.reactorIdentity, false)
    ]);
  }
  return [...grouped].map(([emoji, reactors]) => ({ emoji, reactors }));
}

function avatarDataUrl(
  _wid: string | null | undefined,
  identity: ChatArchiveAuthorIdentity | undefined,
  avatarDataUrls: Map<string, string> | undefined
): string | undefined {
  if (!avatarDataUrls || !identity?.identityId) {
    return undefined;
  }
  return avatarDataUrls.get(identity.identityId);
}

function stableIdentityReference(
  wid: string | null | undefined,
  identity: ChatArchiveAuthorIdentity | undefined
): string | undefined {
  return identity?.referenceWid ?? wid ?? undefined;
}
