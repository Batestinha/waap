/** Only authenticated, idempotent console reads enter this tab-local cache. */
const values = new Map<string, unknown>();
const pending = new Map<string, Promise<unknown>>();
const limit = 80;
let generation = 0;
const readActions = new Set(['crew.chats', 'crew.inbox', 'crew.inbox.avatars', 'chat.serving', 'profile.usage', 'crew.overview', 'scope.transfer.overview']);
export function isDirectoryRead(path: string) {
  return path === '/api/v1/whatsapp/link-preview' || path === '/api/v1/primary-device/placement/preview' ||
    (path.startsWith('/api/v1/operator-console/actions/') && readActions.has(path.split('/').pop() ?? ''));
}
export function cacheableRead(path: string) {
  const pathname = path.split('?')[0]!;
  return pathname.startsWith('/api/v1/') && !/\/(live|native-controls|qr|pairing|auth|credentials|media)(\/|$)/.test(pathname);
}
export function clearPageReads() {
  generation++;
  values.clear();
  pending.clear();
}
export const readGeneration = () => generation;
export function previousRead<T>(key: string): T | null {
  return (values.get(key) as T | undefined) ?? null;
}
export function loadPageRead<T>(key: string, fetch: () => Promise<T>): Promise<T> {
  const current = pending.get(key);
  if (current) return current as Promise<T>;
  const epoch = generation;
  const read = fetch().then(value => {
    if (generation === epoch) {
      values.delete(key);
      values.set(key, value);
      if (values.size > limit) values.delete(values.keys().next().value!);
    }
    return value;
  }).finally(() => { if (pending.get(key) === read) pending.delete(key); });
  pending.set(key, read);
  return read;
}
