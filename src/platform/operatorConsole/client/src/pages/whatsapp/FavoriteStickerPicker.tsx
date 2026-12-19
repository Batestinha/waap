import { useEffect, useState } from 'react';
import { Alert, Button, Empty, LoadingIndicator } from '#ui';
import { Plus } from '#ui/icons';
import { api, errorMessage, withQueryParams } from '../../api/client';

interface StickerPage { items: Array<{ id: string }>; hasMore: boolean; nextOffset: number }
interface RecentSticker { id: string; filename: string; mimeType: string; sizeBytes: number }

export function FavoriteStickerPicker({ runtimeBindingId, disabled, onPick, composer }: {
  runtimeBindingId: string; disabled?: boolean; onPick(id: string): Promise<void>;
  composer?: { onRecent(item: RecentSticker): void; onNew(): void };
}) {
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
    <div className="favorite-sticker-grid">{items.map((sticker, index) => <Button key={sticker.id} variant="text"
      aria-label={pt ? `Escolher autocolante favorito ${index + 1}` : `Choose favourite sticker ${index + 1}`}
      disabled={disabled || Boolean(selecting)} onClick={() => {
        setSelecting(sticker.id);
        setError('');
        void onPick(sticker.id).catch(cause => setError(errorMessage(cause))).finally(() => setSelecting(''));
      }}>
      <img loading="lazy" src={withQueryParams(`/api/v1/whatsapp/stickers/favorites/${sticker.id}/image`, { runtimeBindingId })} alt=""/>
      {selecting === sticker.id && <LoadingIndicator size="small"/>}
    </Button>)}</div>
    {page?.hasMore && <Button fullWidth busy={loading} onClick={() => setOffset(page.nextOffset)}>
      {pt ? 'Carregar mais autocolantes' : 'Load more stickers'}
    </Button>}
  </section>;
}
