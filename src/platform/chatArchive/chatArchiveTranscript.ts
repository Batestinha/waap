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
  kind: 'message' | 'reaction-event';
  direction: 'incoming' | 'outgoing' | 'system';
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
  reactionEvent?: {
    reactor: ChatArchiveTranscriptIdentity;
    target: {
      messageId: string;
      author: ChatArchiveTranscriptIdentity;
      text: string;
      typeLabel: string;
      hasMedia: boolean;
    };
    emoji: string;
  } | undefined;
  media: ChatArchiveMediaSummary[];
  payload?: ChatArchiveSearchResult['payload'];
}

export interface ChatArchiveTranscriptIdentity {
  name: string;
  reference?: string | undefined;
  avatarDataUrl?: string | undefined;
}

export function buildChatArchiveTranscript(
  messages: ChatArchiveSearchResult[],
  options: { avatarDataUrls?: Map<string, string> | undefined } = {}
): ChatArchiveTranscript {
  const transcriptMessages = messages.flatMap((message) => {
    const archivedMessage = transcriptMessage(message, options.avatarDataUrls);
    const reactionEvents = message.reactions
      .filter((reaction) => !reaction.removed && Boolean(reaction.emoji))
      .map((reaction): ChatArchiveTranscriptMessage => {
        const reactor = transcriptIdentity(
          reaction.reactorWid,
          reaction.reactorIdentity,
          false,
          options.avatarDataUrls
        );
        return {
          id: reaction.sourceMessageId,
          timestamp: reaction.timestamp,
          kind: 'reaction-event',
          direction: 'system',
          author: reactor,
          type: 'reaction',
          typeLabel: 'reaction',
          text: reaction.emoji,
          reactions: [],
          reactionEvent: {
            reactor,
            target: {
              messageId: message.waMsgId,
              author: archivedMessage.author,
              text: archivedMessage.text,
              typeLabel: archivedMessage.typeLabel,
              hasMedia: message.hasMedia
            },
            emoji: reaction.emoji
          },
          media: []
        };
      });
    return [archivedMessage, ...reactionEvents];
  });
  return {
    messages: transcriptMessages.sort((left, right) =>
      left.timestamp.getTime() - right.timestamp.getTime()
      || Number(left.kind === 'reaction-event') - Number(right.kind === 'reaction-event')
      || left.id.localeCompare(right.id)
    )
  };
}

function transcriptMessage(
  message: ChatArchiveSearchResult,
  avatarDataUrls: Map<string, string> | undefined
): ChatArchiveTranscriptMessage {
  return {
    id: message.waMsgId,
    timestamp: message.timestamp,
    kind: 'message',
    direction: message.fromMe ? 'outgoing' : 'incoming',
    author: transcriptIdentity(message.authorWid, message.authorIdentity, message.fromMe, avatarDataUrls),
    type: message.messageType,
    typeLabel: chatArchiveMessageTypeLabel(message.messageType),
    text: displayMentions(visibleArchiveText(message.bodyText), message.mentions),
    ...(message.replyTo
      ? {
          reply: {
            messageId: message.replyTo.messageId,
            ...(message.replyTo.authorWid || message.replyTo.authorIdentity
              ? {
                  author: transcriptIdentity(
                    message.replyTo.authorWid ?? undefined,
                    message.replyTo.authorIdentity,
                    false,
                    avatarDataUrls
                  )
                }
              : {}),
            text: displayMentions(visibleArchiveText(message.replyTo.bodyText ?? ''), []),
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
  };
}

export function transcriptIdentity(
  wid: string | null | undefined,
  identity: ChatArchiveAuthorIdentity | undefined,
  fromMe: boolean,
  avatarDataUrls?: Map<string, string> | undefined
): ChatArchiveTranscriptIdentity {
  const name = formatChatArchiveAuthor({ authorWid: wid, authorIdentity: identity, fromMe });
  const reference = stableIdentityReference(wid, identity);
  const avatar = avatarDataUrl(wid, identity, avatarDataUrls);
  return {
    name,
    ...(reference && reference !== name ? { reference } : {}),
    ...(avatar ? { avatarDataUrl: avatar } : {})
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

const COLLAPSED_ARCHIVE_TEXT = new Set([
  '[media]',
  '[protocol]',
  '[sticker]',
  '[text]',
  '[unknown]'
]);

function visibleArchiveText(value: string): string {
  return COLLAPSED_ARCHIVE_TEXT.has(value.trim().toLowerCase()) ? '' : value;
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

function avatarDataUrl(
  wid: string | null | undefined,
  identity: ChatArchiveAuthorIdentity | undefined,
  avatarDataUrls: Map<string, string> | undefined
): string | undefined {
  if (!avatarDataUrls) {
    return undefined;
  }
  for (const candidate of [wid ?? '', ...(identity?.aliases ?? [])]) {
    const avatar = avatarDataUrls.get(candidate);
    if (avatar) {
      return avatar;
    }
  }
  return undefined;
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
