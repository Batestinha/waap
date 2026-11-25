import type { TransportAdapter as PluginTransportAdapter } from '../../../packages/plugin-sdk/src/transport';
import type { SendGroupHistoryBundleOptions, SendGroupHistoryBundleResult } from './groupHistoryBundle';

export * from '../../../packages/plugin-sdk/src/transport';
export type { SendGroupHistoryBundleOptions, SendGroupHistoryBundleResult, SendGroupHistoryBundleSkipReason } from './groupHistoryBundle';

export interface TransportAdapter extends PluginTransportAdapter {
  /** Returns false only if this device lacks the original poll, before sending a vote. */
  voteInPoll?(chatId: string, messageId: string, options: string[], maximumSelections: number): Promise<boolean>;
  sendGroupHistoryBundle?(
    chatId: string,
    participantWids: string[],
    options: SendGroupHistoryBundleOptions
  ): Promise<SendGroupHistoryBundleResult>;
}
