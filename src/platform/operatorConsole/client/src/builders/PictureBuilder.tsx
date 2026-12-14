import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Alert, App, Button, Card, Empty, Input, Modal, Space, Spin, Tooltip, Typography } from '@m3/ui';
import { ImageUp, Shapes, Undo2 } from 'lucide-react';
import { api, errorMessage, withQueryParams } from '../api/client';
import { asRecord, stringValue, type JsonRecord } from '../components/value';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';
import {
  ENCODINGS, MAX_IMAGE_BASE64, base64Length, centreSquare, iconLabel, iconPreviewUrl, parsePictureCatalog, pictureValue,
  searchIcons, type PictureCatalog
} from './pictureModel';

// The catalog is the same for every scope of a plugin and large (2,000+ icons): fetched once per page load.
const catalogs = new Map<string, Promise<PictureCatalog>>();

function endpointUrl(template: string, context: JsonRecord, query: Record<string, string> = {}): string {
  const path = Object.entries(asRecord(context)).reduce(
    (current, [key, value]) => current.replaceAll(`:${key}`, encodeURIComponent(stringValue(value))), template);
  return withQueryParams(path, { ...query, runtimeBindingId: stringValue(context.runtimeBindingId) });
}

function configPath(props: OperatorControlBuilderProps): string {
  const storage = asRecord(props.control.descriptor.storage);
  return stringValue(storage.kind) === 'plugin-scope-config' ? stringValue(storage.path) : '';
}

function withValue(config: JsonRecord, path: string, value: string): JsonRecord {
  const next = structuredClone(config);
  const segments = path.split('.').filter(Boolean);
  let current = next as Record<string, unknown>;
  for (const segment of segments.slice(0, -1)) {
    const child = asRecord(current[segment]);
    current[segment] = child;
    current = child as Record<string, unknown>;
  }
  current[segments.at(-1)!] = value;
  return next;
}

async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** The photo's centred square as a JPEG small enough for one request. */
async function squarePhoto(file: File): Promise<string> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('This image can’t be read here. Use a JPEG or PNG photo.');
  }
  try {
    const { sx, sy, side } = centreSquare(bitmap.width, bitmap.height);
    for (const { size, quality } of ENCODINGS) {
      const canvas = document.createElement('canvas');
      canvas.width = size; canvas.height = size;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('This browser can’t prepare the photo.');
      context.fillStyle = '#E4E4E4';
      context.fillRect(0, 0, size, size);
      context.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && base64Length(blob.size) <= MAX_IMAGE_BASE64) return blobBase64(blob);
    }
  } finally {
    bitmap.close();
  }
  throw new Error('This photo is too detailed to send. Try a simpler or smaller photo.');
}

function Preview(props: { url: string | null; label: string; loading?: boolean }): ReactElement {
  return <div style={{ width: 96, height: 96, borderRadius: 12, overflow: 'hidden', background: '#E4E4E4', flex: 'none',
    display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
    {props.loading ? <Spin size="small" /> : props.url ? <img src={props.url} alt={props.label} width={96} height={96} /> : null}
  </div>;
}

/**
 * generic.picture.v1 (12-08): a group's picture, an icon from the plugin's Material UI catalog or an uploaded photo.
 * Picking or uploading saves the setting at once; the plugin applies it to the group.
 */
export function PictureBuilder(props: OperatorControlBuilderProps): ReactElement {
  const { message } = App.useApp();
  const descriptor = props.control.descriptor;
  const endpoints = descriptor.ui.builderEndpoints ?? {};
  const path = configPath(props);
  const value = pictureValue(path ? props.config && path.split('.').reduce<unknown>((row, key) => asRecord(row)[key], props.config) : '');
  const iconsUrl = endpoints.icons ? endpointUrl(endpoints.icons, props.context, { path }) : null;
  const [catalog, setCatalog] = useState<PictureCatalog | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [photoLoading, setPhotoLoading] = useState(false);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!iconsUrl) return;
    let live = true;
    const key = iconsUrl;
    if (!catalogs.has(key)) {
      const loading = api<unknown>(key).then(parsePictureCatalog);
      loading.catch(() => catalogs.delete(key));
      catalogs.set(key, loading);
    }
    catalogs.get(key)!.then(next => { if (live) { setCatalog(next); setCatalogError(''); } },
      error => { if (live) setCatalogError(errorMessage(error)); });
    return () => { live = false; };
  }, [iconsUrl]);

  const photoValue = value.kind === 'photo' ? value.value : null;
  useEffect(() => {
    if (!photoValue || !endpoints.photo) { setPhotoUrl(null); return; }
    let live = true;
    setPhotoLoading(true);
    api<{ dataUrl?: unknown }>(endpointUrl(endpoints.photo, props.context, { value: photoValue }))
      .then(result => { if (live) setPhotoUrl(typeof result.dataUrl === 'string' && result.dataUrl.startsWith('data:image/jpeg;base64,') ? result.dataUrl : null); },
        () => { if (live) setPhotoUrl(null); })
      .finally(() => { if (live) setPhotoLoading(false); });
    return () => { live = false; };
  }, [photoValue, endpoints.photo, props.context.scopeId, props.context.runtimeBindingId]);

  const shownIcon = value.kind === 'icon' ? value.name : value.kind === 'default' && catalog?.defaultValue && !catalog.defaultValue.startsWith('photo:')
    ? catalog.defaultValue : null;
  const previewUrl = value.kind === 'photo' ? photoUrl : shownIcon && catalog?.icons[shownIcon] ? iconPreviewUrl(catalog.icons[shownIcon]!) : null;
  const description = value.kind === 'photo' ? 'An uploaded photo'
    : value.kind === 'icon' ? `Icon: ${iconLabel(value.name)}${catalog && !catalog.icons[value.name] ? ' (not in this plugin’s catalog: it uses its default)' : ''}`
      : catalog?.defaultLabel ?? (shownIcon ? `Default: ${iconLabel(shownIcon)}` : 'Default');
  const results = useMemo(() => catalog ? searchIcons(catalog, query) : { names: [], total: 0 }, [catalog, query]);

  const save = async (next: string, success: string) => {
    if (!path) return;
    setBusy(true);
    try {
      await props.onConfigSaved(withValue(props.config, path, next), success, { reloadControls: false, changedConfigPaths: [path] });
    } finally {
      setBusy(false);
    }
  };
  const pickIcon = async (name: string) => {
    try {
      await save(name, 'Picture saved.');
      setPicking(false);
    } catch {
      // The editor reports the error.
    }
  };
  const upload = async (file: File) => {
    if (!endpoints.upload) return;
    setBusy(true);
    try {
      const image = await squarePhoto(file);
      const result = await api<{ value?: unknown }>(endpointUrl(endpoints.upload, props.context), {
        method: 'POST', bodyJson: { path, image, scopeId: stringValue(props.context.scopeId), runtimeBindingId: stringValue(props.context.runtimeBindingId) }
      });
      const stored = pictureValue(result.value);
      if (stored.kind !== 'photo') throw new Error('The plugin did not keep the photo.');
      await save(stored.value, 'Photo saved.');
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  if (!path) return <Alert type="error" showIcon message="This picture setting has no configuration path." />;
  const defaultValue = catalog?.defaultValue ?? '';
  const isDefault = value.kind === 'default' || (value.kind === 'icon' && value.name === defaultValue);
  return <Card title={descriptor.ui.label ?? descriptor.label} size="small">
    <Space align="start" size={16} wrap>
      <Preview url={previewUrl} label={description} loading={photoLoading || (!catalog && !catalogError && value.kind !== 'photo')} />
      <Space direction="vertical" size={8}>
        <Typography.Text>{description}</Typography.Text>
        {descriptor.ui.helpText ? <Typography.Text type="secondary">{descriptor.ui.helpText}</Typography.Text> : null}
        {catalogError ? <Alert type="warning" showIcon message={`The icons could not be loaded: ${catalogError}`} /> : null}
        <Space wrap>
          <Button icon={<Shapes size={15} />} disabled={!catalog || busy} onClick={() => { setQuery(''); setPicking(true); }}>Choose an icon</Button>
          {endpoints.upload ? <Button icon={<ImageUp size={15} />} loading={busy} onClick={() => fileInput.current?.click()}>Upload a photo</Button> : null}
          {!isDefault ? <Button icon={<Undo2 size={15} />} disabled={busy} onClick={() => void save(defaultValue, 'Default picture restored.').catch(() => undefined)}>Use the default</Button> : null}
        </Space>
        <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" hidden
          onChange={event => { const file = event.target.files?.[0]; if (file) void upload(file); }} />
      </Space>
    </Space>
    <Modal open={picking} title="Choose an icon" footer={null} width={720} onCancel={() => setPicking(false)} destroyOnHidden>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Input.Search allowClear autoFocus placeholder={`Search ${catalog ? Object.keys(catalog.icons).length : ''} Material icons`}
          value={query} onChange={event => setQuery(event.target.value)} />
        {results.names.length ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(72px, 1fr))', gap: 8, maxHeight: '55vh', overflowY: 'auto' }}>
          {results.names.map(name => <Tooltip key={name} title={iconLabel(name)}>
            <button type="button" aria-label={iconLabel(name)} aria-pressed={value.kind === 'icon' && value.name === name} disabled={busy}
              onClick={() => void pickIcon(name)}
              style={{ padding: 4, borderRadius: 8, cursor: 'pointer', background: 'transparent',
                border: value.kind === 'icon' && value.name === name ? '2px solid var(--m-accent)' : '1px solid rgba(128,128,128,0.35)' }}>
              <img src={iconPreviewUrl(catalog!.icons[name]!)} alt="" width={56} height={56} loading="lazy" style={{ borderRadius: 6, display: 'block' }} />
            </button>
          </Tooltip>)}
        </div> : <Empty description="No icon has these words." />}
        {results.total > results.names.length ? <Typography.Text type="secondary">
          Showing {results.names.length} of {results.total}. Type more of the name to narrow it down.
        </Typography.Text> : null}
      </Space>
    </Modal>
  </Card>;
}
