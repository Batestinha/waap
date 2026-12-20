import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Empty, LoadingIndicator } from '#ui';
import { Plus } from '#ui/icons';
import { ImageOff } from 'lucide-react';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { favoriteStickerImageQueue } from './favoriteStickerImageQueue';

interface StickerPage { items: Array<{ id: string }>; hasMore: boolean; nextOffset: number }
interface RecentSticker { id: string; filename: string; mimeType: string; sizeBytes: number }

interface FavoriteStickerPickerProps {
  runtimeBindingId: string; disabled?: boolean; onPick(id: string): Promise<void>;
  composer?: { onRecent(item: RecentSticker): void; onNew(): void };
}

export function FavoriteStickerPicker(props: FavoriteStickerPickerProps) {
  return <StickerPicker key={props.runtimeBindingId} {...props}/>;
}

function StickerPicker({ runtimeBindingId, disabled, onPick, composer }: FavoriteStickerPickerProps) {
  const pt = navigator.language.startsWith('pt');
  const showRecents = Boolean(composer);
  const [offset, setOffset] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<StickerPage>();
  const [items, setItems] = useState<StickerPage['items']>([]);
  const [recents, setRecents] = useState<RecentSticker[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [recentError, setRecentError] = useState(false);
  const [selecting, setSelecting] = useState('');
  const [previews, setPreviews] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const imageQueue = useRef<ReturnType<typeof favoriteStickerImageQueue>>(null);
  const favoriteGrid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const queue = favoriteStickerImageQueue(runtimeBindingId, setPreviews);
    imageQueue.current = queue;
    return () => queue.close();
  }, [runtimeBindingId]);
  useEffect(() => {
    const queue = imageQueue.current;
    const grid = favoriteGrid.current;
    if (!queue || !grid) return;
    queue.update(items.map(item => item.id));
    if (!items.length || typeof IntersectionObserver === 'undefined') return;

    let observing = true;
    const options = { rootMargin: '120px 0px', scrollMargin: '120px 0px' };
    const observer = new IntersectionObserver(entries => {
      if (!observing) return;
      queue.setVisibility(entries.flatMap(entry => {
        const id = (entry.target as HTMLElement).dataset.stickerId;
        return id === undefined ? [] : [{ id, near: entry.isIntersecting }];
      }));
    }, options);
    for (const tile of grid.querySelectorAll('[data-sticker-id]')) observer.observe(tile);
    return () => {
      observing = false;
      observer.disconnect();
    };
  }, [items, runtimeBindingId]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api<StickerPage>(withQueryParams('/api/v1/whatsapp/stickers/favorites', { runtimeBindingId, offset }),
      { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setPage(result);
      setItems(old => offset ? [...old, ...result.items.filter(item => !old.some(value => value.id === item.id))] : result.items);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [runtimeBindingId, offset, attempt]);
  useEffect(() => {
    if (!showRecents) return;
    const controller = new AbortController();
    void api<RecentSticker[]>(withQueryParams('/api/v1/whatsapp/stickers/recent', { runtimeBindingId }),
      { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setRecents(result); setRecentError(false); }
    }).catch(() => { if (!controller.signal.aborted) setRecentError(true); });
    return () => controller.abort();
  }, [runtimeBindingId, attempt, showRecents]);
  const reload = () => { setOffset(0); setAttempt(value => value + 1); };
  return <section className="favorite-sticker-picker" aria-label={pt ? 'Autocolantes' : 'Stickers'}>
    {composer && <Button size="small" icon={<Plus size={16}/>} disabled={Boolean(disabled)} onClick={composer.onNew}>
      {pt ? 'Novo autocolante' : 'New sticker'}
    </Button>}
    {recentError && <Alert tone="error" title={pt ? 'Não foi possível carregar os autocolantes recentes.' : 'Could not load recent stickers.'}
      action={<Button size="small" onClick={reload}>{pt ? 'Tentar novamente' : 'Retry'}</Button>}/>}
    {composer && recents.length > 0 && <section aria-label={pt ? 'Autocolantes recentes' : 'Recent stickers'}>
      <header><strong>{pt ? 'Recentes' : 'Recent'}</strong></header>
      <div className="favorite-sticker-grid">{recents.map((item, index) => <Button key={item.id} variant="text"
        aria-label={pt ? `Escolher autocolante recente ${index + 1}` : `Choose recent sticker ${index + 1}`}
        disabled={disabled || Boolean(selecting)} onClick={() => composer.onRecent(item)}>
        <img loading="lazy" src={withQueryParams(`/api/v1/whatsapp/attachments/${encodeURIComponent(item.id)}`, { runtimeBindingId })} alt=""/>
      </Button>)}</div>
    </section>}
    <header><strong>{pt ? 'Favoritos' : 'Favourites'}</strong>
      <Button variant="text" size="small" disabled={loading || Boolean(disabled)} onClick={reload}>{pt ? 'Atualizar' : 'Refresh'}</Button>
    </header>
    {error && <Alert tone="error" title={error} action={<Button size="small" onClick={reload}>{pt ? 'Tentar novamente' : 'Retry'}</Button>}/>}
    {loading && !items.length ? <LoadingIndicator/> : !items.length && !error
      ? <Empty compact description={pt ? 'Esta conta ainda não tem autocolantes favoritos' : 'No favourite stickers on this account'}/> : null}
    <div className="favorite-sticker-grid" ref={favoriteGrid}>{items.map((sticker, index) => {
      const preview = previews.get(sticker.id);
      return <Button key={sticker.id} variant="text" data-sticker-id={sticker.id}
        aria-label={pt ? `Escolher autocolante favorito ${index + 1}` : `Choose favourite sticker ${index + 1}`}
        disabled={disabled || Boolean(selecting)} onFocus={event => {
          if (preview !== undefined) return;
          event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          imageQueue.current?.setVisibility([{ id: sticker.id, near: true }]);
        }} onClick={() => {
          setSelecting(sticker.id);
          setError('');
          void onPick(sticker.id).catch(cause => setError(errorMessage(cause))).finally(() => setSelecting(''));
        }}>
        {preview === undefined ? <LoadingIndicator size="small" aria-hidden="true"/>
          : preview === null ? <ImageOff size={20} className="text-dim-fg" aria-hidden="true"/>
          : <img src={preview} alt="" onError={() => imageQueue.current?.failed(sticker.id, preview)}/>}
        {selecting === sticker.id && <LoadingIndicator size="small"/>}
      </Button>;
    })}</div>
    {page?.hasMore && <Button fullWidth busy={loading} onClick={() => setOffset(page.nextOffset)}>
      {pt ? 'Carregar mais autocolantes' : 'Load more stickers'}
    </Button>}
  </section>;
}
