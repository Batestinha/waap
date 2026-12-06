import type { TransportProviderStatus } from './transportTypes';

/**
 * The Baileys stream error WhatsApp sends when it removes the linked device (401 loggedOut; the
 * 11-30 restriction showed "401: Stream Errored (conflict)"). 440 (replaced by another session)
 * and 403/411/500 are not logouts: relinking would not be the right answer to them.
 */
const BAILEYS_LOGGED_OUT = /^Baileys connection cannot recover without operator action \(401\)/;

/**
 * True when a running bot reports that WhatsApp logged this secondary provider's linked device
 * out, so only linking it again reconnects it. Transient states (starting, disconnected,
 * reconnecting) are never logouts.
 */
export function transportProviderLoggedOut(provider: Pick<TransportProviderStatus, 'providerId' | 'state' | 'message'>): boolean {
  if (provider.state !== 'unavailable' || !provider.message) return false;
  // Bots have no WhatsApp Web provider: the console viewer's Web device is never relinked through a bot.
  if (provider.providerId === 'baileys') return BAILEYS_LOGGED_OUT.test(provider.message);
  return false;
}
