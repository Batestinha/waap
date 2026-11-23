import type { TransportAdapter as PluginTransportAdapter } from '../../../packages/plugin-sdk/src/transport';

export * from '../../../packages/plugin-sdk/src/transport';

export interface TransportAdapter extends PluginTransportAdapter {
  /** Returns false only if this device lacks the original poll, before sending a vote. */
  voteInPoll?(chatId: string, messageId: string, options: string[], maximumSelections: number): Promise<boolean>;
}
