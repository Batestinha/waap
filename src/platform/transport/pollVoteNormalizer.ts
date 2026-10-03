import { equivalentWhatsAppMessageIds, jidString, normalizeWhatsAppMessageId } from './messageIds';
import type { PollVoteEvent, PollVoteSnapshot } from './transportTypes';

export function normalizePollVote(vote: any): PollVoteSnapshot | null {
  return normalizePollVoteSnapshot(vote);
}

export function normalizePollVoteSnapshot(vote: any): PollVoteSnapshot | null {
  const pollChatId = jidString(vote?.parentMessage?.id?.remote) ??
    (typeof vote?.parentMessage?.from === 'string' ? vote.parentMessage.from : undefined);
  const pollWaMsgId =
    normalizePollMessageId(vote?.parentMessage?.id, vote, pollChatId) ??
    normalizePollMessageId(vote?.parentMsgKey, vote, pollChatId) ??
    normalizePollMessageId(vote?.pollCreationMessageKey, vote, pollChatId) ??
    normalizePollMessageId(vote?.pollUpdateParentKey, vote, pollChatId);
  const voterWid =
    stringFromWidLike(vote?.voter) ??
    stringFromWidLike(vote?.sender) ??
    stringFromWidLike(vote?.sender?.id) ??
    (typeof vote?.senderUserJid === 'string' ? vote.senderUserJid : undefined);
  const selectedOptions = (Array.isArray(vote?.selectedOptions) ? vote.selectedOptions : []).map((option: any) => {
    const localId = localOptionId(option);
    const name = typeof option?.name === 'string' ? option.name : undefined;
    return {
      id: localId !== undefined ? String(localId) : undefined,
      name,
      number: name ? parsePollOptionNumber(name) : localId !== undefined ? localId + 1 : undefined
    };
  });
  const selectedOptionIds = selectedOptions.flatMap((option: { id?: string }) => (option.id ? [option.id] : []));
  const selectedOptionNames = selectedOptions.flatMap((option: { name?: string }) => (option.name ? [option.name] : []));
  const selectedOptionNumbers = selectedOptions.flatMap((option: { number?: number }) => (option.number ? [option.number] : []));
  if (!pollWaMsgId || !voterWid) {
    return null;
  }
  const sourceWaMsgId = normalizePollVoteSourceId(vote, pollChatId, voterWid, isFromMeVote(vote));
  return {
    ...(sourceWaMsgId ? { sourceWaMsgId } : {}),
    pollWaMsgId,
    pollChatId,
    voterWid,
    fromMe: isFromMeVote(vote),
    selectedOptions,
    selectedOptionIds,
    selectedOptionNames,
    selectedOptionNumbers,
    interactedAt: timestampToDate(vote?.interractedAtTs ?? vote?.timestamp),
    receivedAt: timestampToDate(vote?.receivedAt)
  };
}

export function normalizePollVoteEvent(vote: any): PollVoteEvent | null {
  const snapshot = normalizePollVoteSnapshot(vote);
  const sourceWaMsgId = snapshot?.sourceWaMsgId?.trim();
  if (!snapshot || !sourceWaMsgId || equivalentWhatsAppMessageIds(sourceWaMsgId, snapshot.pollWaMsgId)) {
    return null;
  }
  return {
    ...snapshot,
    sourceWaMsgId
  };
}

function normalizePollVoteSourceId(
  vote: any,
  pollChatId: string | undefined,
  voterWid: string,
  fromMe: boolean | undefined
): string | undefined {
  const candidates = [
    vote?.sourceWaMsgId,
    vote?.msgKey,
    vote?.pollUpdateMessageKey,
    vote?.updateMessageKey,
    vote?.messageKey,
    vote?.id,
    vote?._data?.msgKey,
    vote?._data?.pollUpdateMessageKey,
    vote?._data?.updateMessageKey,
    vote?._data?.messageKey,
    vote?._data?.id
  ];
  for (const candidate of candidates) {
    const normalized = normalizeWhatsAppMessageId({
      id: candidate,
      ...(fromMe !== undefined ? { fromMe } : {}),
      ...(pollChatId ? { remoteChatId: pollChatId } : {}),
      participantWid: voterWid
    });
    if (normalized) {
      return normalized;
    }
  }
  return undefined;
}

function normalizePollMessageId(value: any, vote: any, pollChatId: string | undefined): string | undefined {
  return normalizeWhatsAppMessageId({
    id: value,
    fromMe: typeof vote?.parentMessage?.fromMe === 'boolean' ? vote.parentMessage.fromMe : undefined,
    remoteChatId: pollChatId,
    participantWid: jidString(vote?.parentMessage?.author)
  });
}

function stringFromWidLike(value: any): string | undefined {
  if (!value) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value;
  }
  return value._serialized ?? value.id?._serialized ?? value.id ?? value.user;
}

function timestampToDate(value: unknown): Date | undefined {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? new Date(value.getTime()) : undefined;
  }
  if (typeof value === 'string' && value.trim() && !/^\d+(?:[.]\d+)?$/u.test(value.trim())) {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : undefined;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return undefined;
  }
  return new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000);
}

function parsePollOptionNumber(name: string): number | undefined {
  const match = name.trim().match(/^(\d+)[).:-]\s+/);
  if (!match?.[1]) {
    return undefined;
  }
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function localOptionId(option: any): number | undefined {
  const raw = option?.id ?? option?.localId;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return undefined;
  }
  return parsed;
}

function isFromMeVote(vote: any): boolean | undefined {
  const raw =
    vote?.fromMe ??
    vote?.isFromMe ??
    vote?.voter?.isMe ??
    vote?.sender?.isMe ??
    vote?.sender?.id?.isMe;
  return typeof raw === 'boolean' ? raw : undefined;
}
