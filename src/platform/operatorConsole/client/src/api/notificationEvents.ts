export const NOTIFICATIONS_CHANGED = 'operator-console:notifications-changed';
export function notificationsChanged(): void { window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED)); }
