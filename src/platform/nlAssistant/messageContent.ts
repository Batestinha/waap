import { buildChatArchiveObjectView, type ChatArchiveObjectView } from '../chatArchive/chatArchiveObjectView';
import type { ChatArchiveMediaSummary, ChatArchiveSearchResult } from '../chatArchive/chatArchiveService';
import type { ChatArchiveEventResponseState, ChatArchiveLiveLocationState, ChatArchivePollState } from '../chatArchive/chatArchiveObjectState';
import type { NormalizedMessage, NormalizedMessagePayload } from '../transport/transportTypes';
import { formAnswerRows, type NativeContent } from '../whatsappControls/nativeContent';

/**
 * What a message shows besides its text, for the model: a poll's options and votes, an event card and its answers, a
 * form and what was filled in, contacts, a location, the buttons or list someone tapped, media. Bounded and without
 * WhatsApp addresses; a poll that hides who voted shows only counts.
 */
export interface AssistantMessageContent {
  object?: Record<string, unknown> | undefined;
  form?: AssistantFormContent | undefined;
  table?: string[][] | undefined;
  media?: AssistantMediaContent | undefined;
}

export type AssistantFormContent =
  | { kind: 'form'; title?: string | undefined; body?: string | undefined; fields: Array<{ label: string; multiple: boolean; ownAnswer: boolean; choices: string[] }> }
  | { kind: 'form_answer'; formTitle?: string | undefined; answers: Array<{ question: string; answer: string }> };

export interface AssistantMediaContent {
  kind: 'image' | 'video' | 'audio' | 'voice_note' | 'document' | 'sticker' | 'video_note' | 'other';
  mimeType?: string | undefined;
  fileName?: string | undefined;
  sizeBytes?: number | undefined;
  durationSeconds?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  /** False when the archive no longer holds the file (expired, too large, never captured). */
  available?: boolean | undefined;
}

export interface AssistantMessageContentInput {
  type: string;
  hasMedia: boolean;
  payload?: NormalizedMessagePayload | undefined;
  objectView?: ChatArchiveObjectView | undefined;
  pollState?: ChatArchivePollState | undefined;
  eventResponseState?: ChatArchiveEventResponseState | undefined;
  liveLocationState?: ChatArchiveLiveLocationState | undefined;
  nativeContent?: NativeContent | undefined;
  media?: NormalizedMessage['media'] | undefined;
  mediaMimeType?: string | undefined;
  archivedMedia?: readonly ChatArchiveMediaSummary[] | undefined;
}

export const ASSISTANT_MESSAGE_CONTENT_MAX_CHARACTERS = 4000;
/** Ambient lines are many: their object, form or media summary gets a small budget. */
export const ASSISTANT_AMBIENT_CONTENT_MAX_CHARACTERS = 1200;
const MAX_ITEMS = 12;
const MAX_VOTERS = 8;
const MAX_STRING = 400;
const MAX_TABLE_ROWS = 20;
const MAX_TABLE_CELLS = 8;
// Addresses, hashes and storage details say nothing to the model and can identify people.
const DROPPED_KEYS = new Set(['wid', 'jid', 'lid', 'id', 'vcard', 'sha256', 'mediaId', 'messageId', 'stanzaId', 'storageKey', 'thumbnail', 'jpegThumbnail']);

/** The summary of an archived message, with the poll votes and event answers the archive has counted. */
export function archivedMessageContent(
  message: Pick<ChatArchiveSearchResult, 'messageType' | 'hasMedia' | 'payload' | 'objectView' | 'nativeContent' | 'media'>,
  maxCharacters?: number
): AssistantMessageContent | undefined {
  return assistantMessageContent({
    type: message.messageType,
    hasMedia: message.hasMedia,
    payload: message.payload,
    objectView: message.objectView,
    nativeContent: message.nativeContent,
    archivedMedia: message.media
  }, maxCharacters);
}

/** The summary of a message as it arrived (a poll the bot was mentioned in, a captioned photo, a shared contact). */
export function liveMessageContent(message: NormalizedMessage, maxCharacters?: number): AssistantMessageContent | undefined {
  return assistantMessageContent({
    type: message.type,
    hasMedia: message.hasMedia,
    payload: message.payload,
    nativeContent: message.nativeContent,
    media: message.media,
    mediaMimeType: message.mediaMimeType
  }, maxCharacters);
}

export function assistantMessageContent(
  input: AssistantMessageContentInput,
  maxCharacters = ASSISTANT_MESSAGE_CONTENT_MAX_CHARACTERS
): AssistantMessageContent | undefined {
  const view = input.objectView ?? buildChatArchiveObjectView({
    messageType: input.type,
    payload: input.payload,
    media: input.archivedMedia,
    pollState: input.pollState,
    eventResponseState: input.eventResponseState,
    liveLocationState: input.liveLocationState
  });
  const content: AssistantMessageContent = {};
  const object = view && view.kind !== 'unsupported' ? objectContent(view) : undefined;
  if (object) content.object = object;
  else if (view?.kind === 'unsupported') content.object = { kind: 'unsupported', type: view.detectedType };
  const form = input.nativeContent ? formContent(input.nativeContent) : undefined;
  if (form) content.form = form;
  if (input.nativeContent?.kind === 'rich-table') content.table = tableContent(input.nativeContent.tables);
  const media = input.hasMedia ? mediaContent(input) : undefined;
  if (media) content.media = media;
  return Object.keys(content).length ? bounded(content, maxCharacters) : undefined;
}

function objectContent(view: Exclude<ChatArchiveObjectView, { kind: 'unsupported' }>): Record<string, unknown> | undefined {
  if (view.kind === 'poll') {
    // A poll seen as it arrives has no counted votes yet: say nothing rather than zero.
    const counted = view.asOf !== undefined;
    return {
      kind: 'poll',
      question: clip(view.question),
      multipleAnswers: view.selectableOptionsCount !== 1,
      ...(view.endsAt ? { endsAt: view.endsAt } : {}),
      ...(counted ? { totalVoters: view.totalVoters } : {}),
      ...(view.hideParticipantName ? { votersHidden: true } : {}),
      options: view.options.slice(0, MAX_ITEMS).map((option) => ({
        option: clip(option.name),
        ...(counted ? { votes: option.voteCount } : {}),
        ...(counted && !view.hideParticipantName && option.voters.length
          ? { voters: option.voters.slice(0, MAX_VOTERS).map((voter) => voter.displayName ?? 'someone') }
          : {})
      })),
      ...(view.options.length > MAX_ITEMS ? { moreOptions: view.options.length - MAX_ITEMS } : {})
    };
  }
  const compact = compactValue(view);
  return compact && typeof compact === 'object' && !Array.isArray(compact) ? compact as Record<string, unknown> : undefined;
}

function formContent(content: NativeContent): AssistantFormContent | undefined {
  if (content.kind === 'form-offer') {
    return {
      kind: 'form',
      ...(content.prompt.title ? { title: clip(content.prompt.title) } : {}),
      ...(content.prompt.body ? { body: clip(content.prompt.body) } : {}),
      fields: content.prompt.fields.slice(0, MAX_ITEMS).map((field) => ({
        label: clip(field.label),
        multiple: field.multiple,
        ownAnswer: field.customAnswer,
        choices: field.choices.slice(0, MAX_ITEMS).map((choice) => clip(choice.title))
      }))
    };
  }
  if (content.kind === 'form-response') {
    return {
      kind: 'form_answer',
      ...(content.prompt?.title ? { formTitle: clip(content.prompt.title) } : {}),
      answers: formAnswerRows(content).slice(0, MAX_ITEMS).map((row) => ({ question: clip(row.label), answer: clip(row.value) }))
    };
  }
  return undefined;
}

function tableContent(tables: Extract<NativeContent, { kind: 'rich-table' }>['tables']): string[][] {
  return tables[0]!.slice(0, MAX_TABLE_ROWS).map((row) => row.cells.slice(0, MAX_TABLE_CELLS).map((cell) => clip(cell, 120)));
}

function mediaContent(input: AssistantMessageContentInput): AssistantMediaContent | undefined {
  const archived = input.archivedMedia?.[0];
  const mimeType = input.media?.mimeType ?? input.mediaMimeType ?? archived?.mimeType ?? undefined;
  const fileName = input.media?.filename ?? archived?.filename ?? undefined;
  const sizeBytes = input.media?.sizeBytes ?? archived?.sizeBytes ?? undefined;
  return {
    kind: mediaKind(input.type, mimeType),
    ...(mimeType ? { mimeType } : {}),
    ...(fileName ? { fileName: clip(fileName, 160) } : {}),
    ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
    ...(input.media?.durationSeconds !== undefined ? { durationSeconds: input.media.durationSeconds } : {}),
    ...(input.media?.width !== undefined ? { width: input.media.width } : {}),
    ...(input.media?.height !== undefined ? { height: input.media.height } : {}),
    ...(archived ? { available: archived.hasBinary && (archived.availability ?? 'retained') === 'retained' } : {})
  };
}

export function mediaKind(type: string, mimeType: string | undefined): AssistantMediaContent['kind'] {
  const t = type.toLowerCase();
  if (t === 'sticker') return 'sticker';
  if (t === 'ptt' || t === 'voice' || t === 'voice_note') return 'voice_note';
  if (t === 'ptv' || t === 'video_note') return 'video_note';
  if (t === 'document') return 'document';
  const mime = mimeType?.toLowerCase() ?? '';
  if (t === 'image' || mime.startsWith('image/')) return mime === 'image/webp' && t !== 'image' ? 'sticker' : 'image';
  if (t === 'video' || mime.startsWith('video/')) return 'video';
  if (t === 'audio' || mime.startsWith('audio/')) return 'audio';
  return mime ? 'document' : 'other';
}

function compactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value.trim() ? clip(value) : undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (depth > 4) return undefined;
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => compactValue(item, depth + 1)).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (DROPPED_KEYS.has(key)) continue;
      const compact = compactValue(item, depth + 1);
      if (compact !== undefined) out[key] = compact;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return undefined;
}

function clip(value: string, max = MAX_STRING): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

/** Keeps the summary under the model budget by dropping the least important parts first. */
function bounded(content: AssistantMessageContent, max: number): AssistantMessageContent {
  const size = () => JSON.stringify(content).length;
  if (size() <= max) return content;
  if (content.table) content.table = content.table.slice(0, 5);
  if (size() <= max) return content;
  const options = content.object?.options;
  if (Array.isArray(options)) content.object = { ...content.object, options: options.map((option) => {
    const { voters: _voters, ...rest } = option as Record<string, unknown>;
    return rest;
  }) };
  if (size() <= max) return content;
  const json = JSON.stringify(content.object ?? {});
  if (content.object && json.length > max / 2) {
    content.object = { kind: content.object.kind, truncated: true, summary: clip(json, max / 2) };
  }
  if (size() > max) delete content.table;
  return content;
}
