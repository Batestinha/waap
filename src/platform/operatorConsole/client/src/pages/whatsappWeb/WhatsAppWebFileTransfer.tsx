import { useFeedback, Button, DialogPanel, Popover, Space, LoadingIndicator, BodyText, BodyParagraph } from "#ui";
import { useEffect, useRef, useState, type ReactElement } from 'react';

import { Upload } from "../../components/ActionSymbols";
import { Download } from "#ui/icons";
import { viewerApi, viewerHeaders } from './viewerConnection';
import { dropViewerFiles } from './WhatsAppWebTools';
import { errorMessage, withQueryParams } from '../../api/client';
import type { WhatsAppWebStatus } from '../../types';

export function WhatsAppWebFileTransfer({ files, viewerId, enabled, android = false }: {
  files: WhatsAppWebStatus['files']; viewerId: string; enabled: boolean; android?: boolean;
}): ReactElement {
  const { toast } = useFeedback();
  const [busy, setBusy] = useState(false);
  const chooser = enabled && files?.chooser?.viewerId === viewerId ? files.chooser : null;
  const androidInput = useRef<HTMLInputElement | null>(null);
  const [androidFiles, setAndroidFiles] = useState<WhatsAppWebStatus['files']>();
  useEffect(() => {
    setAndroidFiles(undefined);
    if (!android || !enabled) return;
    let active = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const status = await viewerApi<WhatsAppWebStatus['files']>(viewerId,
          withQueryParams('/api/v1/whatsapp-web/files/android', { viewerId }), { method: 'GET' });
        if (active) setAndroidFiles(status);
      } catch {
        if (active) setAndroidFiles(undefined);
      } finally {
        if (active) timer = window.setTimeout(poll, 8000);
      }
    };
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [android, enabled, viewerId]);
  const downloads = enabled ? (android ? androidFiles : files)?.downloads.filter(d => d.viewerId === viewerId) ?? [] : [];
  useEffect(() => { if (files?.error) toast.error(files.error); }, [files?.error, toast]);
  async function complete(id: string, cancel: boolean): Promise<void> {
    await viewerApi(viewerId, '/api/v1/whatsapp-web/files/complete', { method: 'POST', bodyJson: { viewerId, requestId: id, cancel } });
  }
  async function select(selected: FileList | null): Promise<void> {
    if (!chooser || !selected?.length) return;
    const id = chooser.id;
    const list = [...selected];
    if (list.length > 10 || list.some(f => f.size > 100 * 1024 * 1024) || list.reduce((n, f) => n + f.size, 0) > 200 * 1024 * 1024) {
      toast.error('Choose up to 10 files, 100 MB each and 200 MB in total.');
      return;
    }
    setBusy(true);
    try {
      for (const file of list) await viewerApi(viewerId, withQueryParams('/api/v1/whatsapp-web/files', { viewerId, requestId: id, filename: file.name }), {
        method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' }
      });
      await complete(id, false);
    } catch (error) {
      toast.error(errorMessage(error));
      await complete(id, true).catch(() => undefined);
    } finally { setBusy(false); }
  }
  async function download(id: string, name: string, copy = false) {
    const file = fetch(withQueryParams('/api/v1/whatsapp-web/files/download', { viewerId, id }), {
      headers: viewerHeaders(viewerId), credentials: 'same-origin', cache: 'no-store'
    }).then(response => {
      if (!response.ok) throw new Error('This download is unavailable.');
      return response.blob();
    });
    if (copy && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      // Start the clipboard write in the original click, including when the transfer takes a while.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': file.then(toPng) })]);
      return;
    }
    const blob = await file;
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 30000);
  }
  return <>
    {android && enabled && <><input type="file" multiple hidden ref={androidInput} onChange={event => {
      const items = [...(event.currentTarget.files ?? [])];
      event.currentTarget.value = '';
      if (!items.length) return;
      setBusy(true);
      void dropViewerFiles(viewerId, items, { x: 0, y: 0 })
        .then(() => toast.info('Attach the files from WhatsApp Remote in the Android document picker.'))
        .catch(error => toast.error(errorMessage(error))).finally(() => setBusy(false));
    }} />
      <Button variant="text" size="small" busy={busy} icon={<Upload size={15} />} aria-label="Upload files to Primary"
        onClick={() => androidInput.current?.click()} /></>}
    <DialogPanel title="Choose files for WhatsApp" open={Boolean(chooser)} onDismiss={() => chooser && void complete(chooser.id, true).catch(error => toast.error(errorMessage(error)))}>
      <Space direction="vertical" style={{ width: '100%' }}>
        <BodyParagraph>Select files to open in WhatsApp. You can review them there before sending.</BodyParagraph>
        <input key={chooser?.id} type="file" aria-label="Choose WhatsApp files" multiple={chooser?.multiple} accept={chooser?.accept || undefined} disabled={busy} onChange={event => void select(event.target.files)} style={{ maxWidth: '100%' }} />
        {busy ? <LoadingIndicator label="Uploading files" /> : <BodyText type="secondary">Up to 10 files, 100 MB each.</BodyText>}
      </Space>
    </DialogPanel>
    {downloads.length || (android && enabled) ? <Popover title="WhatsApp downloads" trigger="click" content={<Space direction="vertical" style={{ maxWidth: 280 }}>
      {downloads.map(d => d.ready ? <Button key={d.id} variant="link" onClick={() => void download(d.id, d.name).catch(error => toast.error(errorMessage(error)))}>{d.name}</Button> : <BodyText key={d.id}>Downloading {d.name}…</BodyText>)}
      {android && downloads.filter(file => /\.(png|jpe?g|webp|gif)$/i.test(file.name)).map(file =>
        <Button variant="text" key={'copy:' + file.id} onClick={() => void download(file.id, file.name, true)
          .catch(error => toast.error(errorMessage(error)))}>Copy {file.name}</Button>)}
      <BodyText type="secondary">{android ? 'Share a file to WhatsApp Remote in Android to download it here.' :
        'Available for 30 minutes while you control this viewer.'}</BodyText>
    </Space>}><Button variant="text" size="small" icon={<Download size={16} />} aria-label="WhatsApp downloads" /></Popover> : null}
  </>;
}

async function toPng(blob: Blob): Promise<Blob> {
  const image = await createImageBitmap(blob);
  try {
    if (image.width * image.height > 16_000_000) throw new Error('Image is too large to copy.');
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image could not be copied.');
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(png =>
      png ? resolve(png) : reject(new Error('Image could not be copied.')), 'image/png'));
  } finally { image.close(); }
}
