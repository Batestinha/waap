import type { ChatContext, NormalizedMessage, TransportAdapter } from '../transport/transportTypes';
import { z } from 'zod';
import {
  stableIdentityAddressResolutionSchema,
  type StableIdentityAddressResolution
} from './identityAddressService';

export interface MessageActor {
  wid: string;
  identityAddress: StableIdentityAddressResolution;
  fromMe: boolean;
}

export const messageActorSchema = z.object({
  wid: z.string().min(1),
  identityAddress: stableIdentityAddressResolutionSchema,
  fromMe: z.boolean()
});

export async function resolveMessageActor(
  message: NormalizedMessage,
  identityAddresses: IdentityActorAddressService,
  transport?: Pick<TransportAdapter, 'getCurrentBotWid'> | undefined
): Promise<MessageActor> {
  let botWid: string | undefined;
  if (message.fromMe && message.context !== 'private' && transport) {
    try {
      botWid = await transport.getCurrentBotWid();
    } catch {
      // Fall back to the observed sender if the transport cannot expose self.
    }
  }
  const selectedWid = selectPrimaryWid(message, botWid) ?? message.senderWid;
  const identityAddress = await identityAddresses.resolveStableIdentity(selectedWid);
  return {
    wid: identityAddress.canonicalWid,
    identityAddress,
    fromMe: message.fromMe
  };
}

export interface IdentityActorAddressService {
  resolveStableIdentity(wid: string): Promise<StableIdentityAddressResolution>;
}

export function messageWithActor(message: NormalizedMessage, actor: MessageActor): NormalizedMessage {
  return actor.wid === message.senderWid ? message : { ...message, senderWid: actor.wid, authorWid: actor.wid };
}

export function requireIdentityAddress(actor: MessageActor): StableIdentityAddressResolution {
  return actor.identityAddress;
}

export function requireStableIdentityAddress(actor: MessageActor): StableIdentityAddressResolution {
  return actor.identityAddress;
}

function selectPrimaryWid(
  input: {
    wid?: string | undefined;
    senderWid: string;
    chatId?: string | undefined;
    context?: ChatContext | undefined;
    fromMe?: boolean | undefined;
  },
  botWid: string | undefined
): string | undefined {
  if (!input.fromMe) {
    return input.senderWid;
  }
  if (input.context === 'private' && input.chatId) {
    return input.chatId;
  }
  return botWid ?? input.senderWid;
}
