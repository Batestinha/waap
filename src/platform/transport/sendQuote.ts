export interface SendQuoteSnapshot {
  messageId: string;
  chatId: string;
  authorWid: string | null;
  fromMe: boolean;
  messageType: string;
  body: string;
  hasMedia: boolean;
}

export type ResolveSendQuote = (messageId: string) => Promise<
  { quoteSnapshot: SendQuoteSnapshot } | { quoteUnavailable: true } | undefined
>;
