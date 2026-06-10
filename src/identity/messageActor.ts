import type { ChatContext, NormalizedMessage, TransportAdapter } from '../wa/transportTypes';

export interface MessageActor {
  wid: string;
  aliases: string[];
  fromMe: boolean;
}

export async function resolveMessageActor(
  message: NormalizedMessage,
  transport: TransportAdapter
): Promise<MessageActor> {
  return resolveActorAliases({
    wid: message.senderWid,
    chatId: message.chatId,
    context: message.context,
    fromMe: message.fromMe,
    transport
  });
}

export async function resolveActorAliases(input: {
  wid: string;
  chatId?: string | undefined;
  context?: ChatContext | undefined;
  fromMe?: boolean | undefined;
  transport?: TransportAdapter | undefined;
}): Promise<MessageActor> {
  const aliases = [input.wid];
  let botWid: string | undefined;
  if (input.fromMe && input.transport) {
    try {
      botWid = await input.transport.getCurrentBotWid();
      aliases.push(botWid);
    } catch {
      // Keep the raw sender when the transport cannot expose the current account.
    }
  }

  if (input.fromMe && input.context === 'private' && input.chatId) {
    aliases.push(input.chatId);
  }

  const uniqueAliases = unique(aliases.filter((wid) => wid.length > 0));
  return {
    wid: selectPrimaryWid(input, botWid) ?? uniqueAliases[0] ?? '',
    aliases: uniqueAliases,
    fromMe: Boolean(input.fromMe)
  };
}

export function messageWithActor(message: NormalizedMessage, actor: MessageActor): NormalizedMessage {
  return actor.wid === message.senderWid ? message : { ...message, senderWid: actor.wid, authorWid: actor.wid };
}

export function actorMatchesWid(actor: MessageActor, wid: string | null | undefined): boolean {
  return Boolean(wid && actor.aliases.includes(wid));
}

function selectPrimaryWid(
  input: {
    wid: string;
    chatId?: string | undefined;
    context?: ChatContext | undefined;
    fromMe?: boolean | undefined;
  },
  botWid: string | undefined
): string | undefined {
  if (!input.fromMe) {
    return input.wid;
  }
  if (input.context === 'private' && input.chatId) {
    return input.chatId;
  }
  return botWid ?? input.wid;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
