import { useEffect, useState, type ReactElement } from 'react';
import { App, Button, Modal, Popover, Space, Spin, Typography } from '@m3/ui';
import { Download } from 'lucide-react';
import { viewerApi, viewerHeaders } from './viewerConnection';
import { errorMessage, withQueryParams } from '../../api/client';
import type { WhatsAppWebStatus } from '../../types';

export function WhatsAppWebFileTransfer({ files, viewerId, enabled }: {
  files: WhatsAppWebStatus['files']; viewerId: string; enabled: boolean;
}): ReactElement {
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  const chooser = enabled && files?.chooser?.viewerId === viewerId ? files.chooser : null;
  const downloads = enabled ? files?.downloads.filter(d => d.viewerId === viewerId) ?? [] : [];
  useEffect(() => { if (files?.error) message.error(files.error); }, [files?.error, message]);
  async function complete(id: string, cancel: boolean): Promise<void> {
    await viewerApi(viewerId, '/api/v1/whatsapp-web/files/complete', { method: 'POST', bodyJson: { viewerId, requestId: id, cancel } });
  }
  async function select(selected: FileList | null): Promise<void> {
    if (!chooser || !selected?.length) return;
    const id = chooser.id;
    const list = [...selected];
    if (list.length > 10 || list.some(f => f.size > 100 * 1024 * 1024) || list.reduce((n, f) => n + f.size, 0) > 200 * 1024 * 1024) {
      message.error('Choose up to 10 files, 100 MB each and 200 MB in total.');
      return;
    }
    setBusy(true);
    try {
      for (const file of list) await viewerApi(viewerId, withQueryParams('/api/v1/whatsapp-web/files', { viewerId, requestId: id, filename: file.name }), {
        method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' }
      });
      await complete(id, false);
    } catch (error) {
      message.error(errorMessage(error));
      await complete(id, true).catch(() => undefined);
    } finally { setBusy(false); }
  }
  async function download(id: string, name: string) {
    const response = await fetch(withQueryParams('/api/v1/whatsapp-web/files/download', { viewerId, id }), {
      headers: viewerHeaders(viewerId), credentials: 'same-origin', cache: 'no-store'
    });
    if (!response.ok) throw new Error('This download is unavailable.');
    const href = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = href;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 30000);
  }
  return <>
    <Modal title="Choose files for WhatsApp" open={Boolean(chooser)} footer={null} onCancel={() => chooser && void complete(chooser.id, true).catch(error => message.error(errorMessage(error)))}>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Typography.Paragraph>Select files to open in WhatsApp. You can review them there before sending.</Typography.Paragraph>
        <input key={chooser?.id} type="file" aria-label="Choose WhatsApp files" multiple={chooser?.multiple} accept={chooser?.accept || undefined} disabled={busy} onChange={event => void select(event.target.files)} style={{ maxWidth: '100%' }} />
        {busy ? <Spin tip="Uploading files" /> : <Typography.Text type="secondary">Up to 10 files, 100 MB each.</Typography.Text>}
      </Space>
    </Modal>
    {downloads.length ? <Popover title="WhatsApp downloads" trigger="click" content={<Space direction="vertical" style={{ maxWidth: 280 }}>
      {downloads.map(d => d.ready ? <Button key={d.id} type="link" onClick={() => void download(d.id, d.name).catch(error => message.error(errorMessage(error)))}>{d.name}</Button> : <Typography.Text key={d.id}>Downloading {d.name}…</Typography.Text>)}
      <Typography.Text type="secondary">Available for 30 minutes while you control this viewer.</Typography.Text>
    </Space>}><Button type="text" size="small" icon={<Download size={16} />} aria-label="WhatsApp downloads" /></Popover> : null}
  </>;
}
