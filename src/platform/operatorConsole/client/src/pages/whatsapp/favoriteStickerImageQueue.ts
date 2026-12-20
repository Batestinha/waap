import { withQueryParams } from '../../api/client';

const RETRY_INTERVAL_MS = 2500;
const MAX_CONCURRENT_REQUESTS = 4;

function retryHeaderAt(response: Response, now: number) {
  const retryAfter = response.headers.get('retry-after');
  return retryAfter && /^\d+$/.test(retryAfter)
    ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '');
}

async function retryBodyAt(response: Response) {
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  return Date.parse(/\bnext at (\S+Z)\b/.exec(payload?.error ?? '')?.[1] ?? '');
}

export function favoriteStickerImageQueue(runtimeBindingId: string, changed: (previews: ReadonlyMap<string, string | null>) => void) {
  let controller = new AbortController();
  const previews = new Map<string, string | null>();
  const publish = () => changed(new Map(previews));
  let items = new Set<string>();
  const pending = new Set<string>();
  const active = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let paced = false;
  let nextAt = 0;

  function pump() {
    if (controller.signal.aborted || timer !== undefined) return;
    const limit = paced ? 1 : MAX_CONCURRENT_REQUESTS;
    while (active.size < limit) {
      const id = [...pending].find(item => !active.has(item));
      if (id === undefined) return;
      const wait = nextAt - Date.now();
      if (wait > 0) {
        timer = setTimeout(() => { timer = undefined; pump(); }, Math.min(wait, 2_147_483_647));
        return;
      }
      active.add(id);
      void load(id, controller.signal);
    }
  }

  async function load(id: string, signal: AbortSignal) {
    let preview: string | null = null;
    let retry = false;
    let cacheHit = false;
    try {
      const url = withQueryParams(`/api/v1/whatsapp/stickers/favorites/${encodeURIComponent(id)}/image`, { runtimeBindingId });
      const response = await fetch(url, { signal });
      if (signal.aborted) return;
      if (response.status === 429) {
        retry = true;
        paced = true;
        const now = Date.now();
        const headerTime = retryHeaderAt(response, now);
        nextAt = Math.max(nextAt, now + RETRY_INTERVAL_MS, Number.isFinite(headerTime) ? headerTime : 0);
        const bodyTime = await retryBodyAt(response);
        if (!signal.aborted && Number.isFinite(bodyTime)) nextAt = Math.max(nextAt, bodyTime);
        return;
      }
      if (response.ok) {
        const image = await response.blob();
        if (!signal.aborted) {
          preview = URL.createObjectURL(image);
          cacheHit = response.headers.get('x-favorite-sticker-cache') === 'hit';
        }
      }
    } catch {
      // A failed download uses the same placeholder as a missing image.
    } finally {
      if (!signal.aborted) {
        active.delete(id);
        if (!retry) {
          pending.delete(id);
          previews.set(id, preview);
          publish();
        }
        if (paced && !cacheHit) nextAt = Math.max(nextAt, Date.now() + RETRY_INTERVAL_MS);
        pump();
      }
    }
  }

  return {
    update(ids: readonly string[]) {
      if (controller.signal.aborted) return;
      controller.abort();
      controller = new AbortController();
      clearTimeout(timer);
      timer = undefined;
      active.clear();
      pending.clear();
      items = new Set(ids);
      for (const [id, preview] of previews) {
        if (preview && items.has(id)) continue;
        if (preview) URL.revokeObjectURL(preview);
        previews.delete(id);
      }
      publish();
    },
    setVisibility(tiles: readonly { id: string; near: boolean }[]) {
      for (const { id, near } of tiles) {
        if (!near) pending.delete(id);
        else if (items.has(id) && !previews.has(id)) pending.add(id);
      }
      pump();
    },
    failed(id: string, url: string) {
      if (previews.get(id) !== url) return;
      URL.revokeObjectURL(url);
      previews.set(id, null);
      publish();
    },
    close() {
      controller.abort();
      clearTimeout(timer);
      for (const url of previews.values()) if (url) URL.revokeObjectURL(url);
      previews.clear();
    }
  };
}
