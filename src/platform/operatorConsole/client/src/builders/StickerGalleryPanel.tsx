import { useFeedback, Alert, Button, Card, Empty, DialogPanel, Segmented, Space, LoadingIndicator, Switch, Tag, BodyText, BodyParagraph } from "#ui";
import { ActionIcon } from '../components/ActionIcon';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { Clock, Smartphone } from '../components/ActionSymbols';
import { api, errorMessage } from '../api/client';
import type { JsonRecord } from '../components/value';

const BASE = '/api/v1/plugins/official.sticker-thief';
const PAGE_SIZE = 60;
const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'favorited', label: 'Favourited' },
  { value: 'pending', label: 'Waiting' }
] as const;

type GalleryFilter = typeof FILTERS[number]['value'];

export interface GallerySticker {
  id: number;
  mediaId: string;
  mimeType: string;
  animated: boolean;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  firstSeenAt: string;
  lastSeenAt: string;
  seenCount: number;
  favoritedAt: string | null;
}

export interface GalleryResponse {
  profileId: string;
  favoritesEnabled: boolean;
  counts: { collected: number; favorited: number; pending: number };
  favoriteState: {
    status: 'idle' | 'waiting';
    failingSince: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    nextRetryAt: string | null;
    attempts: number;
  };
  filter: GalleryFilter;
  offset: number;
  limit: number;
  total: number;
  stickers: GallerySticker[];
}

/** The stored file by media id: served by the host without plugin code, so sixty tiles can load at once. */
export function stickerImageUrl(sticker: Pick<GallerySticker, 'mediaId'>, runtimeBindingId: string): string {
  const query = new URLSearchParams({ runtimeBindingId });
  return `${BASE}/staged-media/${encodeURIComponent(sticker.mediaId)}?${query.toString()}`;
}

function galleryUrl(profileId: string, runtimeBindingId: string, filter: GalleryFilter, offset: number): string {
  const query = new URLSearchParams({ runtimeBindingId, filter, offset: String(offset), limit: String(PAGE_SIZE) });
  // The host's shared plugin operation route (core API 0.3.38).
  return `${BASE}/${encodeURIComponent(profileId)}/operations/stickerGallery?${query.toString()}`;
}

function formatWhen(value: string | null | undefined): string {
  if (!value) return 'unknown time';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatBytes(value: number): string {
  return value >= 1024 * 1024 ? `${(value / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(value / 1024))} KB`;
}

export function StickerGalleryPanel(props: {
  config: JsonRecord;
  profileId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onConfigSaved: (nextConfig: JsonRecord, successMessage?: string) => void | Promise<void>;
}): ReactElement {
  const { toast } = useFeedback();
  const [filter, setFilter] = useState<GalleryFilter>('all');
  const [page, setPage] = useState<GalleryResponse | null>(null);
  const [stickers, setStickers] = useState<GallerySticker[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<GallerySticker | null>(null);
  const [savingToggle, setSavingToggle] = useState(false);
  const ready = Boolean(props.profileId && props.runtimeBindingId);
  const favoritesOn = props.config.favoriteOnBotAccount === true;

  const load = useCallback(async (offset: number) => {
    if (!ready) return;
    setLoading(true);
    try {
      const next = await api<GalleryResponse>(galleryUrl(props.profileId, props.runtimeBindingId, filter, offset));
      setPage(next);
      setStickers((previous) => offset === 0 ? next.stickers : [...previous, ...next.stickers]);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [filter, props.runtimeBindingId, props.profileId, ready]);

  useEffect(() => { void load(0); }, [load, props.refreshKey]);

  const toggleFavorites = async (checked: boolean) => {
    setSavingToggle(true);
    try {
      await props.onConfigSaved({ ...props.config, favoriteOnBotAccount: checked }, checked ? 'New stickers will be added to the bot account favourites.' : 'Stickers are no longer added to the bot account favourites.');
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      setSavingToggle(false);
    }
  };

  const waiting = page?.favoriteState.status === 'waiting';
  const hasMore = Boolean(page && page.offset + page.stickers.length < page.total && stickers.length < page.total);
  const tileStyle = useMemo(() => ({
    width: 96, height: 96, display: 'flex', alignItems: 'center', justifyContent: 'center',
    borderRadius: 12, background: 'var(--adw-hover)', position: 'relative' as const, cursor: 'pointer', overflow: 'hidden'
  }), []);

  if (!ready) {
    return <Alert tone="info" withIcon title="Choose a bot and a Bot Profile to see the collected stickers." />;
  }
  return (
    <Card
      title="Bot favourites"
      extra={<Space>
        <BodyText type="secondary">Add to bot favourites</BodyText>
        <Switch checked={favoritesOn} busy={savingToggle} onChange={(checked) => void toggleFavorites(checked)} aria-label="Add to bot favourites" />
      </Space>}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <BodyParagraph type="secondary" style={{ margin: 0 }}>
          Every collected sticker is added to the bot account's favourite stickers, the list WhatsApp syncs to the bot's primary device.
          The pictures below are the stickers as the bot stored them.
        </BodyParagraph>
        {page ? <Space wrap>
          <Tag>{page.counts.collected} collected</Tag>
          <Tag color="green">{page.counts.favorited} favourited</Tag>
          <Tag color={page.counts.pending ? 'orange' : 'default'}>{page.counts.pending} waiting</Tag>
          {page.favoriteState.attempts > 0 && !waiting ? <Tag>{page.favoriteState.attempts} retries</Tag> : null}
        </Space> : null}
        {waiting && page ? <Alert tone="warning" withIcon icon={<Smartphone size={16} />}
          title={`Favourites are waiting on the primary device since ${formatWhen(page.favoriteState.failingSince)}`}
          detail={<Space direction="vertical" size={4}>
            <span>Open the bot's account in WhatsApp on its primary device and keep it in the foreground for a minute so it can answer the repair request. The bot retries by itself{page.favoriteState.nextRetryAt ? `, next at ${formatWhen(page.favoriteState.nextRetryAt)}` : ''}.</span>
            {page.favoriteState.lastError ? <BodyText type="secondary" style={{ fontSize: 12 }}>Last attempt ({formatWhen(page.favoriteState.lastErrorAt)}): {page.favoriteState.lastError}</BodyText> : null}
          </Space>} /> : null}
        {page && !page.favoritesEnabled && page.counts.pending > 0 ? <Alert tone="info" withIcon
          title="Favourites are off" detail="Collected stickers are kept and delivered, but not added to the bot account until the switch above is on." /> : null}
        {error ? <Alert tone="error" withIcon title={error} /> : null}
        <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
          <Segmented options={FILTERS.map((option) => ({ ...option }))} value={filter} onChange={(value) => { setFilter(value as GalleryFilter); setStickers([]); }} />
          <Button icon={<ActionIcon name="refresh" />} onClick={() => void load(0)} busy={loading}>Refresh</Button>
        </Space>
        <LoadingIndicator busy={loading && !stickers.length}>
          {stickers.length ? <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }} data-testid="sticker-gallery">
            {stickers.map((sticker) => (
              <div key={sticker.id} style={tileStyle} role="button" tabIndex={0} title={sticker.favoritedAt ? `Favourited ${formatWhen(sticker.favoritedAt)}` : 'Waiting to be favourited'}
                onClick={() => setSelected(sticker)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(sticker); } }}>
                <img src={stickerImageUrl(sticker, props.runtimeBindingId)} alt={`Sticker ${sticker.id}`} loading="lazy"
                  style={{ maxWidth: 88, maxHeight: 88, objectFit: 'contain' }} />
                {sticker.animated ? <Tag style={{ position: 'absolute', top: 4, left: 4, margin: 0, fontSize: 10, lineHeight: '16px', padding: '0 4px' }}>GIF</Tag> : null}
                {!sticker.favoritedAt ? <span style={{ position: 'absolute', bottom: 4, right: 4, color: 'var(--ui-warning)', display: 'inline-flex' }} aria-label="Waiting to be favourited"><Clock size={14} /></span> : null}
              </div>
            ))}
          </div> : !loading ? <Empty description={filter === 'pending' ? 'No stickers are waiting.' : 'No stickers collected yet.'} /> : null}
        </LoadingIndicator>
        {hasMore ? <Button onClick={() => void load(stickers.length)} busy={loading}>Show more ({page ? page.total - stickers.length : 0} left)</Button> : null}
      </Space>
      <DialogPanel open={Boolean(selected)} onDismiss={() => setSelected(null)} title={selected ? `Sticker ${selected.id}` : undefined} unmountOnClose>
        {selected ? <Space direction="vertical" size="middle" style={{ width: '100%', alignItems: 'center' }}>
          <img src={stickerImageUrl(selected, props.runtimeBindingId)} alt={`Sticker ${selected.id}`} style={{ maxWidth: '100%', maxHeight: 360 }} />
          <Space direction="vertical" size={2} style={{ alignSelf: 'stretch' }}>
            <BodyText>{selected.favoritedAt ? `Favourited on the bot account ${formatWhen(selected.favoritedAt)}.` : 'Not yet favourited on the bot account.'}</BodyText>
            <BodyText type="secondary">First seen {formatWhen(selected.firstSeenAt)}, seen {selected.seenCount} time{selected.seenCount === 1 ? '' : 's'}, last {formatWhen(selected.lastSeenAt)}.</BodyText>
            <BodyText type="secondary">{selected.animated ? 'Animated' : 'Still'} {selected.mimeType}, {selected.width && selected.height ? `${selected.width}×${selected.height}, ` : ''}{formatBytes(selected.sizeBytes)}.</BodyText>
          </Space>
        </Space> : null}
      </DialogPanel>
    </Card>
  );
}
