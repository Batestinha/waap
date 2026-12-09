import type { TransportProviderStatus } from './transportTypes';

/**
 * True when a running bot reports that WhatsApp logged a secondary provider's linked device out, so only linking it
 * again reconnects it. No bot has a secondary provider since Baileys was removed (12-09): whatsmeow's logout shows on
 * its session, and the console viewer's Web device is never relinked through a bot.
 */
export function transportProviderLoggedOut(_provider: Pick<TransportProviderStatus, 'providerId' | 'state' | 'message'>): boolean {
  return false;
}
