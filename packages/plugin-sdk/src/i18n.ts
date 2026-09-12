export type MessageValue = string | number | boolean | Date | null | undefined;
export type MessageParams = Record<string, MessageValue>;
export type MessageCatalog = Record<string, string>;
export type TranslateFn = (key: string, params?: MessageParams | undefined) => string;
