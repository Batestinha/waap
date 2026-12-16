import { ActionIcon } from '../components/ActionIcon';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Card, Empty, Modal, Segmented, Space, Spin, Switch, Tag, Typography, theme } from '@m3/ui';
import { Clock, Smartphone } from 'lucide-react';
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
  scopeId: string;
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

function galleryUrl(scopeId: string, runtimeBindingId: string, filter: GalleryFilter, offset: number): string {
  const query = new URLSearchParams({ runtimeBindingId, filter, offset: String(offset), limit: String(PAGE_SIZE) });
  // The host's shared plugin operation route (core API 0.3.38).
  return `${BASE}/${encodeURIComponent(scopeId)}/operations/stickerGallery?${query.toString()}`;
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
  scopeId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onConfigSaved: (nextConfig: JsonRecord, successMessage?: string) => void | Promise<void>;
}): ReactElement {
  const { message } = App.useApp();
  const { token } = theme.useToken();
  const [filter, setFilter] = useState<GalleryFilter>('all');
  const [page, setPage] = useState<GalleryResponse | null>(null);
  const [stickers, setStickers] = useState<GallerySticker[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<GallerySticker | null>(null);
  const [savingToggle, setSavingToggle] = useState(false);
  const ready = Boolean(props.scopeId && props.runtimeBindingId);
  const favoritesOn = props.config.favoriteOnBotAccount === true;

  const load = useCallback(async (offset: number) => {
    if (!ready) return;
    setLoading(true);
    try {
      const next = await api<GalleryResponse>(galleryUrl(props.scopeId, props.runtimeBindingId, filter, offset));
      setPage(next);
      setStickers((previous) => offset === 0 ? next.stickers : [...previous, ...next.stickers]);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, [filter, props.runtimeBindingId, props.scopeId, ready]);

  useEffect(() => { void load(0); }, [load, props.refreshKey]);

  const toggleFavorites = async (checked: boolean) => {
    setSavingToggle(true);
    try {
      await props.onConfigSaved({ ...props.config, favoriteOnBotAccount: checked }, checked ? 'New stickers will be added to the bot account favourites.' : 'Stickers are no longer added to the bot account favourites.');
    } catch (cause) {
      message.error(errorMessage(cause));
    } finally {
      setSavingToggle(false);
    }
  };

  const waiting = page?.favoriteState.status === 'waiting';
  const hasMore = Boolean(page && page.offset + page.stickers.length < page.total && stickers.length < page.total);
  const tileStyle = useMemo(() => ({
    width: 96, height: 96, display: 'flex', alignItems: 'center', justifyContent: 'center',
    borderRadius: token.borderRadiusLG, background: token.colorFillTertiary, position: 'relative' as const, cursor: 'pointer', overflow: 'hidden'
  }), [token]);

  if (!ready) {
    return <Alert type="info" showIcon message="Choose a bot and a Bot Profile to see the collected stickers." />;
  }
  return (
    <Card
      title="Bot favourites"
      extra={<Space>
        <Typography.Text type="secondary">Add to bot favourites</Typography.Text>
        <Switch checked={favoritesOn} loading={savingToggle} onChange={(checked) => void toggleFavorites(checked)} aria-label="Add to bot favourites" />
      </Space>}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
          Every collected sticker is added to the bot account's favourite stickers, the list WhatsApp syncs to the bot's primary device.
          The pictures below are the stickers as the bot stored them.
        </Typography.Paragraph>
        {page ? <Space wrap>
          <Tag>{page.counts.collected} collected</Tag>
          <Tag color="green">{page.counts.favorited} favourited</Tag>
          <Tag color={page.counts.pending ? 'orange' : 'default'}>{page.counts.pending} waiting</Tag>
          {page.favoriteState.attempts > 0 && !waiting ? <Tag>{page.favoriteState.attempts} retries</Tag> : null}
        </Space> : null}
        {waiting && page ? <Alert type="warning" showIcon icon={<Smartphone size={16} />}
          message={`Favourites are waiting on the primary device since ${formatWhen(page.favoriteState.failingSince)}`}
          description={<Space direction="vertical" size={4}>
            <span>Open the bot's account in WhatsApp on its primary device and keep it in the foreground for a minute so it can answer the repair request. The bot retries by itself{page.favoriteState.nextRetryAt ? `, next at ${formatWhen(page.favoriteState.nextRetryAt)}` : ''}.</span>
            {page.favoriteState.lastError ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>Last attempt ({formatWhen(page.favoriteState.lastErrorAt)}): {page.favoriteState.lastError}</Typography.Text> : null}
          </Space>} /> : null}
        {page && !page.favoritesEnabled && page.counts.pending > 0 ? <Alert type="info" showIcon
          message="Favourites are off" description="Collected stickers are kept and delivered, but not added to the bot account until the switch above is on." /> : null}
        {error ? <Alert type="error" showIcon message={error} /> : null}
        <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
          <Segmented options={FILTERS.map((option) => ({ ...option }))} value={filter} onChange={(value) => { setFilter(value as GalleryFilter); setStickers([]); }} />
          <Button icon={<ActionIcon name="refresh" />} onClick={() => void load(0)} loading={loading}>Refresh</Button>
        </Space>
        <Spin spinning={loading && !stickers.length}>
          {stickers.length ? <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }} data-testid="sticker-gallery">
            {stickers.map((sticker) => (
              <div key={sticker.id} style={tileStyle} role="button" tabIndex={0} title={sticker.favoritedAt ? `Favourited ${formatWhen(sticker.favoritedAt)}` : 'Waiting to be favourited'}
                onClick={() => setSelected(sticker)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(sticker); } }}>
                <img src={stickerImageUrl(sticker, props.runtimeBindingId)} alt={`Sticker ${sticker.id}`} loading="lazy"
                  style={{ maxWidth: 88, maxHeight: 88, objectFit: 'contain' }} />
                {sticker.animated ? <Tag style={{ position: 'absolute', top: 4, left: 4, margin: 0, fontSize: 10, lineHeight: '16px', padding: '0 4px' }}>GIF</Tag> : null}
                {!sticker.favoritedAt ? <span style={{ position: 'absolute', bottom: 4, right: 4, color: token.colorWarning, display: 'inline-flex' }} aria-label="Waiting to be favourited"><Clock size={14} /></span> : null}
              </div>
            ))}
          </div> : !loading ? <Empty description={filter === 'pending' ? 'No stickers are waiting.' : 'No stickers collected yet.'} /> : null}
        </Spin>
        {hasMore ? <Button onClick={() => void load(stickers.length)} loading={loading}>Show more ({page ? page.total - stickers.length : 0} left)</Button> : null}
      </Space>
      <Modal open={Boolean(selected)} onCancel={() => setSelected(null)} footer={null} title={selected ? `Sticker ${selected.id}` : undefined} destroyOnHidden>
        {selected ? <Space direction="vertical" size="middle" style={{ width: '100%', alignItems: 'center' }}>
          <img src={stickerImageUrl(selected, props.runtimeBindingId)} alt={`Sticker ${selected.id}`} style={{ maxWidth: '100%', maxHeight: 360 }} />
          <Space direction="vertical" size={2} style={{ alignSelf: 'stretch' }}>
            <Typography.Text>{selected.favoritedAt ? `Favourited on the bot account ${formatWhen(selected.favoritedAt)}.` : 'Not yet favourited on the bot account.'}</Typography.Text>
            <Typography.Text type="secondary">First seen {formatWhen(selected.firstSeenAt)}, seen {selected.seenCount} time{selected.seenCount === 1 ? '' : 's'}, last {formatWhen(selected.lastSeenAt)}.</Typography.Text>
            <Typography.Text type="secondary">{selected.animated ? 'Animated' : 'Still'} {selected.mimeType}, {selected.width && selected.height ? `${selected.width}×${selected.height}, ` : ''}{formatBytes(selected.sizeBytes)}.</Typography.Text>
          </Space>
        </Space> : null}
      </Modal>
    </Card>
  );
}
