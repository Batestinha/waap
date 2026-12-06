import type { TransportAdapter } from '../../platform/transport/transportTypes';
import { I18nService, type TranslateFn } from '../../platform/i18n';
import { prisma } from '../../platform/db/prisma';
import { CommandConversationService, commandConversationExecution } from './commandConversation';

const sends = new Set(['sendText', 'sendPoll', 'sendScheduledEvent', 'sendDocument', 'sendMedia', 'sendSticker', 'sendStickerPack', 'sendContacts']);

/** Covers plugin direct sends and command actions as well as managed flow prompts. */
export function commandConversationTransport(
  transport: TransportAdapter,
  conversations = new CommandConversationService(),
  translator: (identityId: string) => Promise<TranslateFn> = id => new I18nService({ db: prisma }).translatorForIdentity(id)
): TransportAdapter {
  return new Proxy(transport, {
    get(target, property) {
      const member = Reflect.get(target, property, target);
      if (typeof member !== 'function') return member;
      if (!sends.has(String(property))) return member.bind(target);
      return async (...args: unknown[]) => {
        const conversation = commandConversationExecution.getStore();
        const chatId = args[0];
        if (conversation && typeof chatId === 'string' && !chatId.endsWith('@g.us')) {
          if (conversation.originContext === 'group') {
            await conversations.beforePrivateDelivery(conversation, chatId, target, await translator(conversation.actorIdentityId));
          }
          const last = args.length - 1;
          const options = args[last];
          if (last >= 2 && options && typeof options === 'object' && 'privateDeliveryFallback' in options) {
            const { privateDeliveryFallback: _removed, ...rest } = options;
            args[last] = rest;
          }
        }
        return member.apply(target, args);
      };
    }
  });
}
