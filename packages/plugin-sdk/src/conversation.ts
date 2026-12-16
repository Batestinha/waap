/** Registered conversation providers require a verified package and an unambiguous host contract. */
export const conversationContract = 'host.conversation.v1';
export interface ConversationCapabilities {
  accountLabels(): Promise<string[]>;
  profileVoice(unit: string): Promise<{ replyStyle: unknown }>;
  coreMessage(key: string): string | undefined;
  delegated(): boolean;
  interactive<T>(run: () => Promise<T>): Promise<T>;
  markRequester(chat: string | undefined): Promise<void>;
}
export interface ConversationExtension<Services extends ConversationCapabilities, Provider> {
  bindConversation(services: Services): Provider;
}
