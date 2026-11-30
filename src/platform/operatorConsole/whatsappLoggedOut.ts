/**
 * whatsmeow's ConnectFailureReason.IsLoggedOut() reasons as its String() writes them into a session's lastError
 * (types/events/events.go). WhatsApp removed the linked device; restarting the bot cannot reconnect it, only
 * linking the phone again can (11-30: MAG showed "Linked" and "Restart the bot" after a 401 device_removed).
 */
export const WHATSMEOW_LOGGED_OUT_REASONS = [
  '401: logged out from another device',
  '403: primary device was logged out',
  '406: logged out for unknown reason'
] as const;

/** The session's logout reason when WhatsApp logged its linked device out and it has not connected since. */
export function whatsAppSessionLoggedOutReason(session: { state?: string | null; lastError?: string | null }): string | null {
  if (session.state === 'READY') return null;
  const error = session.lastError?.trim();
  if (!error) return null;
  return WHATSMEOW_LOGGED_OUT_REASONS.some((reason) => error.includes(reason)) ? error : null;
}
