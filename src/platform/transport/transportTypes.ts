import type { ChatMessageFetchOptions, NormalizedMessage, TransportAdapter as PluginTransportAdapter, TransportProviderRuntimeId } from '../../../packages/plugin-sdk/src/transport';
import type { SendGroupHistoryBundleOptions, SendGroupHistoryBundleResult } from './groupHistoryBundle';

export * from '../../../packages/plugin-sdk/src/transport';
export type { SendGroupHistoryBundleOptions, SendGroupHistoryBundleResult, SendGroupHistoryBundleSkipReason } from './groupHistoryBundle';

export type NativeChatSettingsOperation =
  | { kind: 'inspect' | 'unmute' }
  | { kind: 'mute'; until?: number | undefined }
  | { kind: 'disappearing'; durationSeconds: 0 | 86400 | 604800 | 7776000 };

export interface TransportAdapter extends PluginTransportAdapter {
  getChatMessages(chatId: string, options?: ChatMessageFetchOptions & { requiredProviderId?: TransportProviderRuntimeId }): Promise<NormalizedMessage[]>;
  /** Returns false only if this device lacks the original poll, before sending a vote. */
  voteInPoll?(chatId: string, messageId: string, options: string[], maximumSelections: number): Promise<boolean>;
  operateNativeContact?(wid: string, kind: 'inspect' | 'block' | 'unblock'): Promise<Record<string, unknown>>;
  operateNativeChatSettings?(chatId: string, operation: NativeChatSettingsOperation): Promise<unknown>;
  sendGroupHistoryBundle?(
    chatId: string,
    participantWids: string[],
    options: SendGroupHistoryBundleOptions
  ): Promise<SendGroupHistoryBundleResult>;
}
