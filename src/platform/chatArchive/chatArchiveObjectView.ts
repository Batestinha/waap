import type { NormalizedLocation, NormalizedMessagePayload } from '../transport/transportTypes';
import type { ChatArchiveMediaSummary } from './chatArchiveService';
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
  | ChatArchiveStickerPackView
  | ChatArchiveVideoNoteView
  | ChatArchivePromptView
  | ChatArchiveGroupInviteView
  | ChatArchiveCallLogView
  | ChatArchiveScheduledCallView
  | ChatArchiveProductView
  | ChatArchiveOrderView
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

export interface ChatArchiveStickerPackView {
  kind: 'sticker_pack';
  name?: string | undefined;
  publisher?: string | undefined;
  description?: string | undefined;
  caption?: string | undefined;
  thumbnailMediaId?: string | undefined;
  stickers: Array<{
    mediaId?: string | undefined;
    emoji?: string | undefined;
    animated?: boolean | undefined;
    lottie?: boolean | undefined;
  }>;
}

export interface ChatArchiveVideoNoteView {
  kind: 'video_note';
}

/**
 * WhatsApp's native button kinds. Until c291c8e6 (12-05) the whatsmeow daemon stored a native button's kind in place of
 * its text when it could not read the text, so older archived prompts can name these. WhatsApp never shows them to
 * anyone, so the archive does not either. A form is still recognised by its kind (see the transcript's form card).
 */
export const NATIVE_BUTTON_KINDS: ReadonlySet<string> = new Set([
  'quick_reply', 'single_select', 'form_message', 'galaxy_message', 'cta_url', 'cta_call', 'cta_copy', 'cta_catalog',
  'send_location', 'review_and_pay', 'review_order', 'payment_info', 'open_webview', 'address_message', 'mpm'
]);

/** The options of a prompt that are text a person saw, without the button kinds older records hold. */
export function promptOptionLabels(options: readonly string[]): string[] {
  return options.filter((option) => !NATIVE_BUTTON_KINDS.has(option));
}

export interface ChatArchivePromptView {
  kind: 'prompt';
  controlType: 'buttons' | 'list' | 'template' | 'interactive';
  title?: string | undefined;
  text?: string | undefined;
  footer?: string | undefined;
  /** The text on a selection list's button. */
  actionLabel?: string | undefined;
  options: string[];
}

export interface ChatArchiveGroupInviteView {
  kind: 'group_invite';
  groupName?: string | undefined;
  caption?: string | undefined;
  thumbnailMediaId?: string | undefined;
}

export interface ChatArchiveCallLogView {
  kind: 'call_log';
  callType: 'voice' | 'video';
  outcome?: string | undefined;
  durationSeconds?: number | undefined;
}

export interface ChatArchiveScheduledCallView {
  kind: 'scheduled_call';
  title?: string | undefined;
  scheduledAt?: string | undefined;
}

export interface ChatArchiveProductView {
  kind: 'product';
  title?: string | undefined;
  description?: string | undefined;
  price?: string | undefined;
}

export interface ChatArchiveOrderView {
  kind: 'order';
  title?: string | undefined;
  message?: string | undefined;
  itemCount?: number | undefined;
  status?: string | undefined;
  price?: string | undefined;
  thumbnailMediaId?: string | undefined;
}

export function buildChatArchiveObjectView(input: {
  messageType: string;
  payload?: NormalizedMessagePayload | undefined;
  media?: readonly ChatArchiveMediaSummary[] | undefined;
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
    case 'sticker_pack':
      return stickerPackView(payload.stickerPack, input.media);
    case 'video_note':
      return { kind: 'video_note' };
    case 'prompt':
      return { kind: 'prompt', ...payload.prompt };
    case 'group_invite':
      return {
        kind: 'group_invite',
        ...(payload.groupInvite.groupName ? { groupName: payload.groupInvite.groupName } : {}),
        ...(payload.groupInvite.caption ? { caption: payload.groupInvite.caption } : {}),
        ...thumbnailMedia(payload.groupInvite.thumbnailFileName, input.media)
      };
    case 'call_log':
      return { kind: 'call_log', ...payload.callLog };
    case 'scheduled_call':
      return { kind: 'scheduled_call', ...payload.scheduledCall };
    case 'product':
      return { kind: 'product', ...payload.product };
    case 'order':
      return {
        kind: 'order',
        ...(payload.order.title ? { title: payload.order.title } : {}),
        ...(payload.order.message ? { message: payload.order.message } : {}),
        ...(payload.order.itemCount !== undefined ? { itemCount: payload.order.itemCount } : {}),
        ...(payload.order.status ? { status: payload.order.status } : {}),
        ...(payload.order.price ? { price: payload.order.price } : {}),
        ...thumbnailMedia(payload.order.thumbnailFileName, input.media)
      };
  }
}

function stickerPackView(
  pack: Extract<NormalizedMessagePayload, { kind: 'sticker_pack' }>['stickerPack'],
  media: readonly ChatArchiveMediaSummary[] | undefined
): ChatArchiveStickerPackView {
  const mediaIdFor = mediaIdsByFilename(media);
  const stickers = pack.stickers.map((sticker) => ({
    ...(mediaIdFor.get(sticker.fileName) ? { mediaId: mediaIdFor.get(sticker.fileName) } : {}),
    ...(sticker.emoji ? { emoji: sticker.emoji } : {}),
    ...(sticker.animated ? { animated: true } : {}),
    ...(sticker.lottie ? { lottie: true } : {})
  }));
  if (stickers.length === 0) {
    for (const item of media ?? []) {
      if (!item.filename || item.filename === pack.thumbnailFileName || !item.mimeType?.startsWith('image/')) {
        continue;
      }
      stickers.push({ mediaId: item.id });
    }
  }
  return {
    kind: 'sticker_pack',
    ...(pack.name ? { name: pack.name } : {}),
    ...(pack.publisher ? { publisher: pack.publisher } : {}),
    ...(pack.description ? { description: pack.description } : {}),
    ...(pack.caption ? { caption: pack.caption } : {}),
    ...thumbnailMedia(pack.thumbnailFileName, media),
    stickers
  };
}

function thumbnailMedia(
  filename: string | undefined,
  media: readonly ChatArchiveMediaSummary[] | undefined
): { thumbnailMediaId: string } | Record<string, never> {
  const mediaId = filename ? mediaIdsByFilename(media).get(filename) : undefined;
  return mediaId ? { thumbnailMediaId: mediaId } : {};
}

function mediaIdsByFilename(media: readonly ChatArchiveMediaSummary[] | undefined): Map<string, string> {
  const ids = new Map<string, string>();
  for (const item of media ?? []) {
    if (item.filename && !ids.has(item.filename)) {
      ids.set(item.filename, item.id);
    }
  }
  return ids;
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
