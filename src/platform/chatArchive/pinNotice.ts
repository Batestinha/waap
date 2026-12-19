export const legacyPinDurationMs = 30 * 86_400_000;

export function isActivePinNotice(notice: {
  timestamp: Date;
  archivePinExpiresAt?: Date | null;
  bodyText?: string | null;
}, now: Date): boolean {
  if (notice.archivePinExpiresAt) return notice.archivePinExpiresAt > now;
  if (notice.bodyText === 'Unpinned a message') return false;
  return notice.timestamp.getTime() + legacyPinDurationMs > now.getTime();
}
