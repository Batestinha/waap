import {
  chatArchiveMessageTypeLabel,
  formatChatArchiveAuthor,
  type ChatArchiveAuthorIdentity,
  type ChatArchiveMediaSummary,
  type ChatArchiveSearchResult
} from './chatArchiveService';

export interface ChatArchiveTranscript {
  messages: ChatArchiveTranscriptMessage[];
}

export interface ChatArchiveTranscriptMessage {
  id: string;
  timestamp: Date;
  direction: 'incoming' | 'outgoing';
  author: ChatArchiveTranscriptIdentity;
  type: string;
  typeLabel: string;
  text: string;
  reply?: {
    messageId: string;
    author?: ChatArchiveTranscriptIdentity | undefined;
    text: string;
    typeLabel?: string | undefined;
    hasMedia: boolean;
    unavailable: boolean;
  } | undefined;
  reactions: Array<{
    emoji: string;
    reactors: ChatArchiveTranscriptIdentity[];
  }>;
  media: ChatArchiveMediaSummary[];
  payload?: ChatArchiveSearchResult['payload'];
}

export interface ChatArchiveTranscriptIdentity {
  name: string;
  reference?: string | undefined;
}

export function buildChatArchiveTranscript(messages: ChatArchiveSearchResult[]): ChatArchiveTranscript {
  return {
    messages: messages.map((message) => ({
      id: message.waMsgId,
      timestamp: message.timestamp,
      direction: message.fromMe ? 'outgoing' : 'incoming',
      author: transcriptIdentity(message.authorWid, message.authorIdentity, message.fromMe),
      type: message.messageType,
      typeLabel: chatArchiveMessageTypeLabel(message.messageType),
      text: displayMentions(message.bodyText, message.mentions),
      ...(message.replyTo
        ? {
            reply: {
              messageId: message.replyTo.messageId,
              ...(message.replyTo.authorWid || message.replyTo.authorIdentity
                ? {
                    author: transcriptIdentity(
                      message.replyTo.authorWid ?? undefined,
                      message.replyTo.authorIdentity,
                      false
                    )
                  }
                : {}),
              text: displayMentions(message.replyTo.bodyText ?? '', []),
              ...(message.replyTo.messageType
                ? { typeLabel: chatArchiveMessageTypeLabel(message.replyTo.messageType) }
                : {}),
              hasMedia: message.replyTo.hasMedia === true,
              unavailable: message.replyTo.bodyText === null
                && message.replyTo.messageType === null
                && message.replyTo.hasMedia === null
            }
          }
        : {}),
      reactions: groupReactions(message),
      media: message.media ?? [],
      ...(message.payload !== undefined ? { payload: message.payload } : {})
    }))
  };
}

export function transcriptIdentity(
  wid: string | null | undefined,
  identity: ChatArchiveAuthorIdentity | undefined,
  fromMe: boolean
): ChatArchiveTranscriptIdentity {
  const name = formatChatArchiveAuthor({ authorWid: wid, authorIdentity: identity, fromMe });
  const reference = stableIdentityReference(wid, identity);
  return {
    name,
    ...(reference && reference !== name ? { reference } : {})
  };
}

function displayMentions(
  body: string,
  mentions: ChatArchiveSearchResult['mentions']
): string {
  const characters = Array.from(body);
  const ordered = [...mentions].sort((left, right) => (right.start ?? -1) - (left.start ?? -1));
  const unresolved: typeof ordered = [];
  for (const mention of ordered) {
    const label = `@${formatChatArchiveAuthor({
      authorWid: mention.wid,
      authorIdentity: mention.identity,
      fromMe: false
    })}`;
    if (
      mention.start !== null
      && mention.start !== undefined
      && mention.length !== null
      && mention.length !== undefined
      && mention.start >= 0
      && mention.start + mention.length <= characters.length
    ) {
      characters.splice(mention.start, mention.length, ...Array.from(label));
      continue;
    }
    unresolved.push(mention);
  }
  let rendered = characters.join('');
  for (const mention of unresolved) {
    if (!mention.token) continue;
    const label = `@${formatChatArchiveAuthor({
      authorWid: mention.wid,
      authorIdentity: mention.identity,
      fromMe: false
    })}`;
    rendered = rendered.split(mention.token).join(label);
  }
  return rendered;
}

function groupReactions(message: ChatArchiveSearchResult): ChatArchiveTranscriptMessage['reactions'] {
  const grouped = new Map<string, ChatArchiveTranscriptIdentity[]>();
  for (const reaction of message.reactions) {
    if (reaction.removed || !reaction.emoji) {
      continue;
    }
    grouped.set(reaction.emoji, [
      ...(grouped.get(reaction.emoji) ?? []),
      transcriptIdentity(reaction.reactorWid, reaction.reactorIdentity, false)
    ]);
  }
  return [...grouped].map(([emoji, reactors]) => ({ emoji, reactors }));
}

function stableIdentityReference(
  wid: string | null | undefined,
  identity: ChatArchiveAuthorIdentity | undefined
): string | undefined {
  const phone = identity?.wids[0] ?? (wid?.endsWith('@c.us') ? wid : undefined);
  if (phone) {
    return phone;
  }
  const nonLid = identity?.aliases.find((alias) => !alias.endsWith('@lid'));
  return nonLid ?? wid ?? undefined;
}
