import { useRef, useState } from 'react';
import { Alert, Button, Card, Input, Popconfirm, Select, Space } from 'antd';
import { api, errorMessage } from '../api/client';

export function CourierManualSend({ endpoint, groups }: {
  endpoint: string; groups: Array<{ label: string; value: string }>
}) {
  const [chatId, setChatId] = useState<string>();
  const [recipient, setRecipient] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ message: string; success: boolean }>();
  const attempt = useRef<{ target: string; id: string } | undefined>(undefined);
  const value = recipient.trim();
  const recipientWid = /^\+?\d{6,15}$/u.test(value) ? value.replace(/^\+/u, '') + '@c.us'
    : /^\d{6,20}@(lid|c\.us)$/u.test(value) ? value : undefined;
  const send = async () => {
    if (!chatId || !recipientWid || busy) return;
    const target = chatId + '/' + recipientWid;
    if (attempt.current?.target !== target) attempt.current = { target, id: crypto.randomUUID() };
    setBusy(true); setResult(undefined);
    try {
      const response = await api<{ results: Array<{ messageId?: string; deliveryChatId?: string; skipped?: boolean; failed?: boolean; omitted?: boolean }> }>(endpoint, {
        method: 'POST', bodyJson: { chatId, recipientWid, requestId: attempt.current.id, confirm: true }
      });
      const sent = response.results.filter(row => row.deliveryChatId && !row.skipped && !row.failed && !row.omitted).length;
      setResult({ message: sent ? `Sent ${sent} of ${response.results.length} archive files.` : 'No archive file was delivered.',
        success: sent > 0 && sent === response.results.length });
      if (sent === response.results.length && sent > 0) { attempt.current = undefined; setRecipient(''); }
    } catch (error) { setResult({ success: false, message: errorMessage(error) }); }
    finally { setBusy(false); }
  };
  return <Card size="small" title="Send an archive">
    <Space direction="vertical" className="full-width">
      <Select aria-label="Source group" placeholder="Source group" options={groups} value={chatId}
        showSearch optionFilterProp="label" onChange={id => { setChatId(id); setResult(undefined); }} disabled={busy} className="full-width" />
      <Input aria-label="Recipient phone number or WhatsApp ID" placeholder="Recipient phone number or WhatsApp ID"
        value={recipient} onChange={event => { setRecipient(event.target.value); setResult(undefined); }} disabled={busy} />
      <Popconfirm title={`Send this group’s archive privately to ${value}?`} okText="Send" onConfirm={send}>
        <Button disabled={!chatId || !recipientWid || busy} loading={busy}>Send files</Button>
      </Popconfirm>
      {result && <Alert type={result.success ? 'success' : 'warning'} showIcon message={result.message} />}
    </Space>
  </Card>;
}
