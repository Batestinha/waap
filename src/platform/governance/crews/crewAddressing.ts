import { chatPool, type AuthorityReader } from '../units/authority';
import type { PrismaClient } from '@prisma/client';
import { mentionWids, type NormalizedMessage } from '../../transport/transportTypes';

/**
 * Crew assistant routing (USER 12-14): a mention of any bot of the crew serving a group is a request to the whole
 * crew, and one crew bot answers it (synergetic, crewWork.ts). Every crew bot must therefore see the same answer to
 * "does this message address the crew?" before the work is claimed, whichever bot was mentioned and whether that bot
 * is running: before this, each bot only recognised mentions of itself, and the bot that won the claim for a mention
 * of the other one dropped it (Diogo's questions, 12-14).
 *
 * Mentions resolve to stable identities (phone number and LID aliases alike) and are compared with every crew bot in
 * the group, offline ones included. A message that quotes a crew bot's own message belongs to that bot (its
 * conversation, approvals and workflows are its own), which takes it while it can.
 */
export interface CrewAddressing {
  /** This bot itself is mentioned. */
  mentionsBot: boolean;
  /** A crew bot in the group is mentioned (this bot included). */
  mentionsCrew: boolean;
  /** Stable identity ids of the crew bots mentioned, in mention order. */
  crewMentionIdentityIds: string[];
  /** Their runtime bindings. */
  mentionedBindingIds: string[];
  /** The crew bot that sent the message this one quotes. */
  quotedBotBindingId?: string | undefined;
  /** It quotes this bot's own message. */
  isQuoteReplyToBot: boolean;
}

export interface CrewBotIdentity {
  bindingId: string;
  /** The account's stable identity and the identity its WhatsApp id resolves to (normally the same). */
  identityIds: string[];
}

type Db = AuthorityReader & Pick<PrismaClient, 'crewRoster' | 'botSetting' | 'groupRegistry'>;

export class CrewAddressingResolver {

  constructor(
    private readonly db: Db,
    private readonly runtimeBindingId: string,
    private readonly deps: {
      /** This bot's stable identity, once its WhatsApp session is ready. */
      selfIdentityId: () => string | undefined;
      resolveIdentityId: (wid: string) => Promise<string>;
      /** Which of the bindings sent the quoted message itself (MessageLedger.knownBotMessageSender). */
      quotedSender: (input: { waMsgId: string; chatId: string; bindingIds: readonly string[] }) => Promise<string | undefined>;
      onResolutionError?: ((error: unknown, wid: string) => void) | undefined;
      now?: (() => number) | undefined;
    }
  ) {
  }

  /** Recheck the serving unit for each addressed message, including offline members. */
  async crewBots(chatId: string): Promise<CrewBotIdentity[]> {
    const pool = await chatPool(this.db, chatId);
    const members = pool?.members.flatMap(m => m.bindingId ?? []) ?? [];
    if (!members.includes(this.runtimeBindingId)) return [];
    const rows = await this.db.groupRegistry.findMany({
      where: { chatId, runtimeBindingId: { in: members }, coverage: { some: { unitId: pool!.owner.unitId } } },
      select: { runtimeBindingId: true, binding: { select: { account: { select: { identityId: true, wid: true } } } } }
    });
    const bots = await Promise.all(rows.map(async (row): Promise<CrewBotIdentity> => {
      const account = row.binding.account;
      const resolved = account.wid ? await this.resolve(account.wid) : undefined;
      return { bindingId: row.runtimeBindingId, identityIds: unique([account.identityId, resolved]) };
    }));
    const self = this.deps.selfIdentityId();
    const own = bots.find((bot) => bot.bindingId === this.runtimeBindingId);
    if (own && self) own.identityIds = unique([self, ...own.identityIds]);
    if (!own) return [];
    return bots.sort((left, right) => members.indexOf(left.bindingId) - members.indexOf(right.bindingId));
  }

  private async resolve(wid: string): Promise<string | undefined> {
    try {
      return await this.deps.resolveIdentityId(wid);
    } catch (error) {
      this.deps.onResolutionError?.(error, wid);
      return undefined;
    }
  }

  async resolveMessage(message: Pick<NormalizedMessage, 'chatId' | 'mentions' | 'replyTo'>): Promise<CrewAddressing> {
    const wids = mentionWids(message);
    const quoted = message.replyTo?.messageId;
    if (!wids.length && !quoted) return { mentionsBot: false, mentionsCrew: false, crewMentionIdentityIds: [], mentionedBindingIds: [], isQuoteReplyToBot: false };
    const bots = await this.crewBots(message.chatId);
    const mentioned = unique(await Promise.all(wids.map((wid) => this.resolve(wid))));
    const byIdentity = new Map(bots.flatMap((bot) => bot.identityIds.map((identityId) => [identityId, bot.bindingId] as const)));
    const crewMentionIdentityIds = mentioned.filter((identityId) => byIdentity.has(identityId));
    const mentionedBindingIds = unique(crewMentionIdentityIds.map((identityId) => byIdentity.get(identityId)));
    const quotedBotBindingId = quoted
      ? await this.deps.quotedSender({ waMsgId: quoted, chatId: message.chatId, bindingIds: bots.map((bot) => bot.bindingId) })
      : undefined;
    return {
      mentionsBot: mentionedBindingIds.includes(this.runtimeBindingId),
      mentionsCrew: mentionedBindingIds.length > 0,
      crewMentionIdentityIds,
      mentionedBindingIds,
      ...(quotedBotBindingId ? { quotedBotBindingId } : {}),
      isQuoteReplyToBot: quotedBotBindingId === this.runtimeBindingId
    };
  }
}

function unique(values: ReadonlyArray<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}
