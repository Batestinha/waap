/**
 * WABP links one WhatsApp connection per account: a whatsmeow linked device. The console offers no other bot
 * transport and no primary-provider choice. `WhatsAppProviderLink` rows and stored statuses of any other provider
 * (Baileys, from before) are ignored; the WhatsApp Web viewer (`web`) links its own device from its own page.
 */
export const WHATSAPP_CONNECTION_PROVIDER_ID = 'whatsmeow';

/** What the console calls it: there is no other connection to tell it apart from. */
export const WHATSAPP_CONNECTION_LABEL = 'WhatsApp connection';

/** Whether a stored provider id is the account's WhatsApp connection (anything else is left-over data). */
export function isWhatsAppConnectionProvider(providerId: string | null | undefined): boolean {
  return providerId === WHATSAPP_CONNECTION_PROVIDER_ID;
}
