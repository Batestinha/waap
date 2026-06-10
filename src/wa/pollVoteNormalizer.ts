import type { PollVoteUpdate } from './transportTypes';

export function normalizePollVote(vote: any): PollVoteUpdate | null {
  const pollWaMsgId =
    stringFromWidLike(vote?.parentMessage?.id) ??
    stringFromWidLike(vote?.parentMsgKey) ??
    stringFromWidLike(vote?.pollCreationMessageKey) ??
    stringFromWidLike(vote?.pollUpdateParentKey);
  const pollChatId = typeof vote?.parentMessage?.from === 'string' ? vote.parentMessage.from : undefined;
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
  return {
    pollWaMsgId,
    pollChatId,
    voterWid,
    fromMe: isFromMeVote(vote),
    selectedOptions,
    selectedOptionIds,
    selectedOptionNames,
    selectedOptionNumbers,
    interactedAt: timestampToDate(vote?.interractedAtTs ?? vote?.timestamp)
  };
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
