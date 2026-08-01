import type { NormalizedLocation, NormalizedMessagePayload } from '../transport/transportTypes';
import type {
  ChatArchiveEventResponseState,
  ChatArchiveLiveLocationState,
  ChatArchivePollOptionState,
  ChatArchivePollState
} from './chatArchiveObjectState';

export type ChatArchiveObjectView =
  | ChatArchivePollView
  | ChatArchiveEventView
  | ChatArchiveLocationView
  | ChatArchiveContactsView
  | ChatArchiveInteractiveResponseView
  | ChatArchiveUnsupportedObjectView;

export interface ChatArchivePollView {
  kind: 'poll';
  question: string;
  selectableOptionsCount: number;
  allowAddOption: boolean;
  hideParticipantName: boolean;
  endsAt?: string | undefined;
  pollType?: string | undefined;
  totalVoters: number;
  asOf?: string | undefined;
  options: Array<{
    id: string;
    name: string;
    ordinal: number;
    voteCount: number;
    voters: Array<{ wid: string; displayName?: string | undefined }>;
  }>;
}

export interface ChatArchiveEventView {
  kind: 'event';
  title: string;
  description?: string | undefined;
  startsAt?: string | undefined;
  endsAt?: string | undefined;
  location?: ChatArchiveLocationSummary | undefined;
  joinLink?: string | undefined;
  cancelled: boolean;
  extraGuestsAllowed: boolean;
  reminderOffsetSeconds?: number | undefined;
  rsvp?: {
    going: number;
    notGoing: number;
    maybe: number;
    extraGuests: number;
    asOf: string;
    responses: Array<{
      wid: string;
      displayName?: string | undefined;
      response: 'going' | 'not_going' | 'maybe';
      guestCount?: number | undefined;
    }>;
  } | undefined;
}

export interface ChatArchiveLocationView {
  kind: 'location';
  location: ChatArchiveLocationSummary;
  live: boolean;
  sequenceNumber?: number | undefined;
  updatedAt?: string | undefined;
}

export interface ChatArchiveLocationSummary extends NormalizedLocation {
  mapUrl?: string | undefined;
}

export interface ChatArchiveContactsView {
  kind: 'contacts';
  contacts: Array<{
    displayName?: string | undefined;
    phones: string[];
    vcard?: string | undefined;
    selfContact: boolean;
  }>;
}

export interface ChatArchiveInteractiveResponseView {
  kind: 'interactive_response';
  controlType: 'button' | 'list' | 'template';
  selectedId?: string | undefined;
  selectedLabel?: string | undefined;
  selectedIndex?: number | undefined;
}

export interface ChatArchiveUnsupportedObjectView {
  kind: 'unsupported';
  detectedType: string;
}

export function buildChatArchiveObjectView(input: {
  messageType: string;
  payload?: NormalizedMessagePayload | undefined;
  pollState?: ChatArchivePollState | undefined;
  eventResponseState?: ChatArchiveEventResponseState | undefined;
  liveLocationState?: ChatArchiveLiveLocationState | undefined;
}): ChatArchiveObjectView | undefined {
  const payload = input.payload;
  if (!payload) {
    return isStructuredWhatsAppMessageType(input.messageType)
      ? { kind: 'unsupported', detectedType: input.messageType }
      : undefined;
  }
  switch (payload.kind) {
    case 'poll':
      return pollView(payload.poll, input.pollState);
    case 'event':
      return {
        kind: 'event',
        ...payload.event,
        ...(payload.event.location ? { location: locationSummary(payload.event.location) } : {}),
        ...(input.eventResponseState
          ? {
              rsvp: {
                going: input.eventResponseState.going,
                notGoing: input.eventResponseState.notGoing,
                maybe: input.eventResponseState.maybe,
                extraGuests: input.eventResponseState.extraGuests,
                asOf: input.eventResponseState.asOf.toISOString(),
                responses: input.eventResponseState.responses.map((response) => ({
                  wid: response.actorWid,
                  ...(response.actorIdentity?.displayName
                    ? { displayName: response.actorIdentity.displayName }
                    : {}),
                  response: response.response,
                  ...(response.guestCount !== undefined ? { guestCount: response.guestCount } : {})
                }))
              }
            }
          : {})
      };
    case 'location': {
      const { live, sequenceNumber, ...location } = payload.location;
      const current = input.liveLocationState?.location;
      const { sequenceNumber: currentSequenceNumber, ...currentLocation } = current ?? {};
      return {
        kind: 'location',
        location: locationSummary({ ...location, ...currentLocation }),
        live,
        ...((currentSequenceNumber ?? sequenceNumber) !== undefined
          ? { sequenceNumber: currentSequenceNumber ?? sequenceNumber }
          : {}),
        ...(input.liveLocationState ? { updatedAt: input.liveLocationState.occurredAt.toISOString() } : {})
      };
    }
    case 'contacts':
      return { kind: 'contacts', contacts: payload.contacts };
    case 'interactive_response':
      return { kind: 'interactive_response', ...payload.response };
  }
}

function pollView(
  poll: Extract<NormalizedMessagePayload, { kind: 'poll' }>['poll'],
  state: ChatArchivePollState | undefined
): ChatArchivePollView {
  const states = new Map((state?.options ?? []).map((option) => [pollOptionKey(option), option]));
  const voteIdentities = new Map((state?.votes ?? []).map((vote) => [vote.actorWid, vote.actorIdentity?.displayName]));
  return {
    kind: 'poll',
    question: poll.question,
    selectableOptionsCount: poll.selectableOptionsCount,
    allowAddOption: poll.allowAddOption,
    hideParticipantName: poll.hideParticipantName,
    ...(poll.endsAt ? { endsAt: poll.endsAt } : {}),
    ...(poll.pollType ? { pollType: poll.pollType } : {}),
    totalVoters: state?.totalVoters ?? 0,
    ...(state ? { asOf: state.asOf.toISOString() } : {}),
    options: [
      ...poll.options,
      ...(state?.options ?? [])
        .filter((stateOption) => !poll.options.some((option) => pollOptionsMatch(option, stateOption)))
        .map((stateOption, index) => ({
          id: stateOption.id ?? `added:${pollOptionKey(stateOption)}`,
          name: stateOption.name ?? stateOption.id ?? `Option ${stateOption.ordinal ?? poll.options.length + index + 1}`,
          ordinal: stateOption.ordinal ?? poll.options.length + index + 1
        }))
    ].map((option) => {
      const optionState = states.get(pollOptionKey(option));
      return {
        ...option,
        voteCount: optionState?.voteCount ?? 0,
        voters: poll.hideParticipantName
          ? []
          : (optionState?.voterWids ?? []).map((wid) => ({
              wid,
              ...(voteIdentities.get(wid) ? { displayName: voteIdentities.get(wid) } : {})
            }))
      };
    })
  };
}

function pollOptionsMatch(
  left: Pick<ChatArchivePollOptionState, 'id' | 'name' | 'ordinal'>,
  right: Pick<ChatArchivePollOptionState, 'id' | 'name' | 'ordinal'>
): boolean {
  return Boolean(left.id && right.id && left.id === right.id)
    || (left.ordinal !== undefined && right.ordinal !== undefined && left.ordinal === right.ordinal)
    || Boolean(
      left.name
      && right.name
      && left.name.trim().toLocaleLowerCase() === right.name.trim().toLocaleLowerCase()
    );
}

function pollOptionKey(option: Pick<ChatArchivePollOptionState, 'id' | 'name' | 'ordinal'>): string {
  if (option.id) {
    return `id:${option.id}`;
  }
  if (option.ordinal !== undefined) {
    return `ordinal:${option.ordinal}`;
  }
  return `name:${option.name?.trim().toLocaleLowerCase() ?? ''}`;
}

function locationSummary(location: NormalizedLocation): ChatArchiveLocationSummary {
  const mapUrl = location.latitude !== undefined && location.longitude !== undefined
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${location.latitude},${location.longitude}`)}`
    : undefined;
  return {
    ...location,
    ...(mapUrl ? { mapUrl } : {})
  };
}

function isStructuredWhatsAppMessageType(messageType: string): boolean {
  const normalized = messageType.trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, '');
  return normalized.includes('poll')
    || normalized.includes('event')
    || normalized.includes('location')
    || normalized.includes('contact')
    || normalized.includes('vcard')
    || normalized.includes('buttonresponse')
    || normalized.includes('listresponse')
    || normalized.includes('templateresponse')
    || normalized.includes('interactive');
}
