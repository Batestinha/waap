export const pendingMessageRetentionMs = 24 * 60 * 60_000;

export interface OperatorSendTarget {
  runtimeBindingId: string;
  chatId: string;
}

export interface OperatorSendPreview {
  kind: string;
  text?: string | undefined;
  caption?: string | undefined;
  question?: string | undefined;
  title?: string | undefined;
  name?: string | undefined;
  voice?: boolean | undefined;
  quotedMessageId?: string | undefined;
  quotedChatId?: string | undefined;
  itemCaptions?: readonly { caption?: string | undefined }[] | undefined;
}

export interface PendingMessagePreview {
  kind: string;
  text: string;
  quote?: { author?: string | undefined; text?: string | undefined } | undefined;
}

export interface OperatorPendingMessage extends PendingMessagePreview {
  requestId: string;
  createdAt: number;
  status: 'pending' | 'sent' | 'failed';
  outboxId?: string | undefined;
  providerMessageId?: string | undefined;
  reason?: string | undefined;
  canRetry?: boolean | undefined;
}

export function previewOperatorMessage(content: OperatorSendPreview, quote?: PendingMessagePreview['quote']): PendingMessagePreview {
  const text = content.text ?? content.caption ?? content.question ?? content.title ?? content.name ??
    content.itemCaptions?.map(item => item.caption).filter(Boolean).join('\n') ?? '';
  return {
    kind: content.voice ? 'voice' : content.kind, text,
    ...(content.quotedMessageId ? { quote: quote ?? {} } : {})
  };
}
