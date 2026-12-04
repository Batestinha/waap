import { useState } from 'react';
import { Alert, App, Button, Collapse, Space, Typography } from 'antd';
import { api, errorMessage } from '../../api/client';

interface PastMember { wid: string; at: string; reason: string }
interface JoinRequest { wid: string; requestedAt?: string }

export function GroupMembershipActivity(props: {
  runtimeBindingId: string;
  chatId: string;
  canApprove: boolean;
  contacts: { wid: string; displayName?: string }[];
}) {
  const { modal } = App.useApp();
  const [past, setPast] = useState<PastMember[]>();
  const [requests, setRequests] = useState<JoinRequest[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function call<T>(operation: Record<string, unknown>, confirm = false) {
    return api<T>('/api/v1/whatsapp/chat-actions', {
      method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId, operation, confirm }
    });
  }

  async function load(kind: 'past-members' | 'group-requests') {
    setBusy(true);
    setError('');
    try {
      if (kind === 'past-members') {
        setPast((await call<{ items: PastMember[] }>({ kind })).items);
      } else {
        setRequests(await call<JoinRequest[]>({ kind }));
      }
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const name = (wid: string) => props.contacts.find(contact => contact.wid === wid)?.displayName ?? wid;
  const decide = (wid: string, approve: boolean) => modal.confirm({
    title: approve ? 'Approve join request?' : 'Reject join request?',
    content: name(wid),
    okButtonProps: { danger: !approve },
    onOk: async () => {
      await call({ kind: approve ? 'approve-request' : 'reject-request', participantWid: wid }, true);
      await load('group-requests');
    }
  });

  return <Space direction="vertical" className="full-width">
    {error ? <Alert type="error" showIcon message={error} /> : null}
    <Collapse items={[
      { key: 'past', label: 'Past members', children: <>
        <Typography.Paragraph type="secondary">Departures and removals observed in the last 60 days</Typography.Paragraph>
        <Button loading={busy} onClick={() => void load('past-members')}>{past ? 'Refresh' : 'Load past members'}</Button>
        {past?.length === 0 ? <Typography.Text type="secondary"> No past members recorded</Typography.Text> : null}
        {past?.map(row => <div className="m-row" key={row.wid + row.at}>
          <strong>{name(row.wid)}</strong>
          <Typography.Text type="secondary">{row.reason === 'REMOVED' ? 'Removed' : row.reason === 'LEFT' ? 'Left' : 'Departed'} · {new Date(row.at).toLocaleString()}</Typography.Text>
        </div>)}
      </> },
      ...(props.canApprove ? [{ key: 'requests', label: 'Pending join requests', children: <>
        <Button loading={busy} onClick={() => void load('group-requests')}>{requests ? 'Refresh' : 'Load requests'}</Button>
        {requests?.length === 0 ? <Typography.Text type="secondary"> No pending join requests</Typography.Text> : null}
        {requests?.map(row => <div className="m-row" key={row.wid}>
          <strong>{name(row.wid)}</strong>
          <Space><Button onClick={() => decide(row.wid, true)}>Approve</Button><Button danger onClick={() => decide(row.wid, false)}>Reject</Button></Space>
        </div>)}
      </> }] : [])
    ]} />
  </Space>;
}
