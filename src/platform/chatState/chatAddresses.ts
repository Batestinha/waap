export function chatAddresses(read: { chatId: string; aliases: readonly string[] }): string[] {
  return [...new Set([read.chatId, ...read.aliases].flatMap(id => [
    id, id.replace(/@c\.us$/u, '@s.whatsapp.net'), id.replace(/@s\.whatsapp\.net$/u, '@c.us')
  ]))];
}
