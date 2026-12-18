import type { ChatOrganizationCollection } from '../../platform/transport/chatStateEvents';
import { runWithPaceTier } from '../../platform/transport/paceGate';
import { isPrivateMessageHeldError } from '../../platform/transport/privateMessageSafety';
import { findTransportRateLimitError } from '../../platform/transport/transportErrors';
import type { TransportAdapter } from '../../platform/transport/transportTypes';

export const CHAT_ORGANIZATION_SEED_DELAY = 60_000;

/** One opportunity per runtime lifetime, after the verified account is ready. */
export function createChatOrganizationSeed(options: {
  missing: () => Promise<ChatOrganizationCollection[]>;
  transport: Pick<TransportAdapter, 'operateNativeChatSettings'>;
  isReady: () => boolean;
  onError: (error: unknown) => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempted = false;
  let work: Promise<void> | undefined;

  async function seed(botWid: string) {
    const collections = await options.missing();
    for (const collection of collections) {
      if (!options.isReady()) break;
      try {
        await runWithPaceTier('background', () => options.transport.operateNativeChatSettings?.(botWid, {
          kind: collection === 'favorites' ? 'chat-favorites' : 'chat-lists'
        }));
      } catch (error) {
        options.onError(error);
        if (findTransportRateLimitError(error) || isPrivateMessageHeldError(error)) break;
      }
    }
  }

  return {
    ready(botWid: string) {
      if (attempted || timer || !options.transport.operateNativeChatSettings) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!options.isReady()) return;
        attempted = true;
        work = seed(botWid).catch(options.onError);
      }, CHAT_ORGANIZATION_SEED_DELAY);
      timer.unref();
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
    },
    settled: () => work
  };
}
