import type { TransportProviderStatus } from './transportTypes';

/**
 * whatsapp-web.js `disconnected` reasons that mean WhatsApp removed the linked device: the saved
 * session will not connect again, only a new link will. Other reasons (NAVIGATION, CONFLICT,
 * TIMEOUT, ...) are transient or need a person to decide.
 */
export const WEB_LOGGED_OUT_REASONS: readonly string[] = ['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE'];

const WEB_LOGGED_OUT_PREFIX = 'WhatsApp Web was logged out by WhatsApp';

/** The status message of a Web provider whose linked device WhatsApp removed. */
export function webLoggedOutMessage(reason: string): string {
  return `${WEB_LOGGED_OUT_PREFIX} (${reason}). Link it again.`;
}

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
  if (provider.providerId === 'baileys') return BAILEYS_LOGGED_OUT.test(provider.message);
  if (provider.providerId === 'web') return provider.message.startsWith(WEB_LOGGED_OUT_PREFIX);
  return false;
}
