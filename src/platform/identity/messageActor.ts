import type { ChatContext, NormalizedMessage, TransportAdapter } from '../transport/transportTypes';
import { z } from 'zod';
import {
  identityAddressResolutionSchema,
  type IdentityAddressRef,
  type IdentityAddressResolution
} from './identityAddressService';

export interface MessageActor {
  wid: string;
  aliases: string[];
  identityAddress?: IdentityAddressResolution | undefined;
  fromMe: boolean;
}

export const messageActorSchema = z.object({
  wid: z.string().min(1),
  aliases: z.array(z.string().min(1)).min(1),
  identityAddress: identityAddressResolutionSchema,
  fromMe: z.boolean()
});

export type ActorIdentityRef = IdentityAddressRef;

export async function resolveMessageActor(
  message: NormalizedMessage,
  identityAddresses: IdentityActorAddressService,
  transport?: Pick<TransportAdapter, 'getCurrentBotWid'> | undefined
): Promise<MessageActor> {
  return resolveActorAliases({
    wid: message.senderWid,
    chatId: message.chatId,
    context: message.context,
    fromMe: message.fromMe,
    identityAddresses,
    transport
  });
}

export async function resolveActorAliases(input: {
  wid: string;
  chatId?: string | undefined;
  context?: ChatContext | undefined;
  fromMe?: boolean | undefined;
  identityAddresses: IdentityActorAddressService;
  transport?: Pick<TransportAdapter, 'getCurrentBotWid'> | undefined;
}): Promise<MessageActor> {
  const senderAddress = await input.identityAddresses.resolve(input.wid);
  const aliases = [...senderAddress.aliases];
  let botWid: string | undefined;
  if (input.fromMe && input.transport) {
    try {
      botWid = await input.transport.getCurrentBotWid();
      aliases.push(...await input.identityAddresses.aliasesFor(botWid));
    } catch {
      // Keep the resolved sender when the transport cannot expose the current account.
    }
  }

  if (input.fromMe && input.context === 'private' && input.chatId) {
    aliases.push(...await input.identityAddresses.aliasesFor(input.chatId));
  }

  const uniqueAliases = unique(aliases.filter((wid) => wid.length > 0));
  const selectedWid = selectPrimaryWid(input, botWid) ?? senderAddress.canonicalWid;
  const identityAddress = selectedWid === input.wid
    ? senderAddress
    : await input.identityAddresses.resolve(selectedWid);
  return {
    wid: identityAddress.canonicalWid,
    aliases: unique([...uniqueAliases, ...identityAddress.aliases]),
    identityAddress,
    fromMe: Boolean(input.fromMe)
  };
}

export interface IdentityActorAddressService {
  resolve(wid: string): Promise<IdentityAddressResolution>;
  aliasesFor(ref: ActorIdentityRef): Promise<string[]>;
}

export function messageWithActor(message: NormalizedMessage, actor: MessageActor): NormalizedMessage {
  return actor.wid === message.senderWid ? message : { ...message, senderWid: actor.wid, authorWid: actor.wid };
}

export function actorIdentityWids(ref: ActorIdentityRef): string[] {
  if (!ref) {
    return [];
  }
  if (typeof ref === 'string') {
    return ref.length > 0 ? [ref] : [];
  }
  if (Array.isArray(ref)) {
    return unique(ref.filter((wid) => wid.length > 0));
  }
  if (!('wid' in ref)) {
    return unique([...ref].filter((wid) => wid.length > 0));
  }
  return unique([ref.wid, ...ref.aliases].filter((wid) => wid.length > 0));
}

export function actorMatchesWid(actor: MessageActor, wid: string | null | undefined): boolean {
  return Boolean(wid && actor.aliases.includes(wid));
}

export function requireIdentityAddress(actor: MessageActor): IdentityAddressResolution {
  if (!actor.identityAddress) {
    throw new Error(`Authoritative identity address is unavailable for actor ${actor.wid}.`);
  }
  return actor.identityAddress;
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
