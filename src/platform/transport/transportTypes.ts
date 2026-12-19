import { z } from 'zod';
import {
  normalizedMessageArchiveMetadataSchema as pluginArchiveMetadataSchema,
  type ChatMessageFetchOptions,
  type NormalizedMessage as PluginNormalizedMessage,
  type OutboundSendResult,
  type ScheduledEventInput,
  type SendTextOptions,
  type TransportAdapter as PluginTransportAdapter,
  type TransportEventHandlers as PluginTransportEventHandlers,
  type TransportMessageObservation as PluginTransportMessageObservation,
  type TransportProviderRuntimeId
} from '../../../packages/plugin-sdk/src/transport';
import type { SendGroupHistoryBundleOptions, SendGroupHistoryBundleResult } from './groupHistoryBundle';

export * from '../../../packages/plugin-sdk/src/transport';
export type { SendGroupHistoryBundleOptions, SendGroupHistoryBundleResult, SendGroupHistoryBundleSkipReason } from './groupHistoryBundle';

export const normalizedMessageArchiveMetadataSchema = pluginArchiveMetadataSchema.extend({
  pinExpiresAt: z.string().datetime({ offset: true }).optional()
});

export interface NormalizedMessage extends PluginNormalizedMessage {
  archiveContent?: import('./archiveMessageContent').ArchiveMessageContent | undefined;
  archive?: z.infer<typeof normalizedMessageArchiveMetadataSchema> | undefined;
  albumAssociation?: { parentStanzaId: string; itemIndex?: number | undefined } | undefined;
  nativeContent?: import('../whatsappControls/nativeContent').NativeContent | undefined;
  /** How WhatsApp delivered the message, from a provider that can tell. Absent: not known. Host-only. */
  privacy?: NormalizedMessagePrivacy | undefined;
}

export interface TransportMessageObservation extends PluginTransportMessageObservation {
  message: NormalizedMessage;
  archived?: boolean;
}

export interface TransportEventHandlers extends PluginTransportEventHandlers {
  onMessage?(observation: TransportMessageObservation): Promise<void> | void;
}

export interface EditMessageOptions extends SendTextOptions {
  editCaption?: boolean;
}

export interface AcceptedMessageActionResult {
  completed: true;
  state: 'recorded' | 'unknown';
}

export interface NormalizedMessagePrivacy {
  /** Sent view-once: never re-shared, for example in a native history share. */
  viewOnce: boolean;
  /** Sent while disappearing messages were on. Absent: not known, as for the bot's own sends. */
  disappearing?: boolean | undefined;
}

export interface ArchiveRecoveryMessagePage {
  messages: Array<Pick<NormalizedMessage, 'chatId' | 'id' | 'timestamp'>>;
  nextCursor?: string | undefined;
}

export type NativeChatSettingsOperation =
  | { kind: 'inspect' | 'unmute' | 'chat-favorites' | 'chat-lists' }
  | { kind: 'set-chat-favorite'; enabled: boolean }
  | { kind: 'set-chat-list-member'; listId: string; enabled: boolean }
  | { kind: 'create-chat-list'; name: string }
  | { kind: 'rename-chat-list'; listId: string; name: string }
  | { kind: 'delete-chat-list'; listId: string }
  | { kind: 'mute'; until?: number | undefined }
  | { kind: 'direct-privacy'; enabled: boolean }
  | { kind: 'disappearing'; durationSeconds: 0 | 86400 | 604800 | 7776000 };

export type NativeGroupSettingsOperation =
  | { kind: 'advanced-chat-privacy'; enabled: boolean }
  | { kind: 'reports' | 'past-members' }
  | { kind: 'report'; messageId: string }
  | { kind: 'transfer-owner' | 'join-subgroup'; target: string };

export type CommunitySuggestionOperation =
  | { kind: 'submit'; childGroupJid: string; hidden?: boolean | undefined }
  | { kind: 'approve'; childGroupJid: string; creatorJid: string }
  | { kind: 'submit-new'; title: string; hidden?: boolean | undefined };

/**
 * The SDK's provider-switching controls, which the host no longer has: WABP runs on one WhatsApp transport
 * (whatsmeow), so there is no primary to choose and no other provider to pair, link or unpair.
 */
type RetiredProviderControl =
  | 'getPrimaryProviderId'
  | 'setPrimaryProviderId'
  | 'requestProviderPairingCode'
  | 'requestProviderQrCode'
  | 'requestProviderUnpair';

export interface TransportAdapter extends Omit<PluginTransportAdapter, RetiredProviderControl> {
  start(handlers: TransportEventHandlers): Promise<void>;
  editMessage?(messageId: string, text: string, options?: EditMessageOptions): Promise<void>;
  pinMessage(messageId: string, durationSeconds: number, options: { reportState: true }): Promise<AcceptedMessageActionResult | void>;
  pinMessage(messageId: string, durationSeconds: number): Promise<void>;
  unpinMessage(messageId: string, options: { reportState: true }): Promise<AcceptedMessageActionResult | void>;
  unpinMessage(messageId: string): Promise<void>;
  subscribeChatPresence?(chatId: string): Promise<void>;
  getChatMessages(chatId: string, options?: ChatMessageFetchOptions & { requiredProviderId?: TransportProviderRuntimeId }): Promise<NormalizedMessage[]>;
  getArchiveRecoveryMessages?(window: { from: number; until: number; cursor?: string }): Promise<ArchiveRecoveryMessagePage>;
  /** Returns false only if this device lacks the original poll, before sending a vote. */
  voteInPoll?(chatId: string, messageId: string, options: string[], maximumSelections: number): Promise<boolean>;
  canRenderNativeCarousel?(chatId: string, imageIds: string[]): Promise<boolean>;
  sendNativeWebMessage?(chatId: string, operation: import('../whatsappControls/nativeWebMessages').NativeWebMessage, stanzaId?: string): Promise<OutboundSendResult>;
  sendNativeAlbumPart?(chatId:string, requestId:string, part:
    ({kind:'parent'; images:number; videos:number} & Pick<SendTextOptions, 'quotedMessageId' | 'quotePolicy'>) |
    ({kind:'item'; index:number; filename:string; mimeType:string; buffer:Buffer; caption?: string | undefined} &
      Pick<SendTextOptions, 'mentionedWids' | 'mentionAll'>)):Promise<OutboundSendResult>;
  sendNativePrompt?(chatId: string, prompt: import('../whatsappControls/nativePrompts').NativePrompt | import('../whatsappControls/formReply').PreparedFormReply, requestId: string): Promise<OutboundSendResult>;
  sendScheduledEvent(chatId: string, event: ScheduledEventInput, idempotencyKey?: string): Promise<OutboundSendResult | null>;
  operateNativeAccount?(operation: import('../whatsappControls/accountOperations').NativeAccountOperation): Promise<unknown>;
  operateNativeContact?(wid: string, kind: 'inspect' | 'block' | 'unblock' | 'remove'): Promise<Record<string, unknown>>;
  operateNativeChatSettings?(chatId: string, operation: NativeChatSettingsOperation): Promise<unknown>;
  listQuickReplies?(): Promise<Array<{ shortcut: string; text: string }>>;
  getBusinessCatalog?(wid: string, cursor?: string): Promise<unknown>;
  operateCommunitySuggestions?(communityJid: string, hintGroupJid: string, operation: CommunitySuggestionOperation): Promise<unknown>;
  operateNativeGroupSettings?(chatId: string, operation: NativeGroupSettingsOperation): Promise<unknown>;
  sendGroupHistoryBundle?(
    chatId: string,
    participantWids: string[],
    options: SendGroupHistoryBundleOptions
  ): Promise<SendGroupHistoryBundleResult>;
}
