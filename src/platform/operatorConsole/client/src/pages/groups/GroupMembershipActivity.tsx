import { useLinkedPanel } from '../whatsapp/useLinkedPanel';
import { PluginAttribution } from '../../components/PluginContribution';
import { CollectionPreview } from '../../components/CollectionPreview';
import { ChatPanelsContext } from '../whatsapp/ChatPanels';
import { joinRequestRows, type PolicyRequest } from './joinRequestRows';
import { useContext, useState } from 'react';
import { Alert, App, Button, Collapse, Input, Space, Typography } from '@m3/ui';
import { api, errorMessage, withQueryParams } from '../../api/client';

interface PastMember { wid: string; at: string; reason: string }
interface JoinRequest { wid: string; requestedAt?: string }

export function GroupMembershipActivity(props: {
  runtimeBindingId: string;
  chatId: string;
  canApprove: boolean;
  requestsLinked: boolean;
  contacts: { wid: string; displayName?: string }[];
}) {
  const { modal } = App.useApp();
  const [past, setPast] = useState<PastMember[]>();
  const [requests, setRequests] = useState<JoinRequest[]>();
  const [error, setError] = useState('');
  const host = useContext(ChatPanelsContext);
  const sources = host?.runtimeBindingId === props.runtimeBindingId && host.chatId === props.chatId
    ? host.panels.filter(slot => slot.placement === 'requests' && slot.contexts.length === 1) : [];
  const available = props.canApprove || sources.length > 0;
  const linked = props.requestsLinked && available;
  const target = useLinkedPanel(linked ? props.chatId : null, '[data-ui="collapse-header"][aria-controls="collapse-requests"]');
  const [policies, setPolicies] = useState<PolicyRequest[]>([]);
  const [query, setQuery] = useState('');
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
        const [live, ...results] = await Promise.allSettled([
          props.canApprove ? call<JoinRequest[]>({ kind }) : Promise.resolve([] as JoinRequest[]),
          ...sources.map(async slot => {
            const result = await api<{ requests: PolicyRequest[] }>(withQueryParams('/api/v1/operator-console/chat-surfaces/detail', {
              chatId: props.chatId, runtimeBindingId: props.runtimeBindingId, sectionId: slot.id,
              pluginId: slot.pluginId, contextKey: slot.contexts[0]!.key
            }));
            return result.requests.map(row => ({...row, source: slot.pluginName}));
          })
        ] as const);
        setRequests(live.status === 'fulfilled' ? live.value : []);
        setPolicies(results.flatMap(result => result.status === 'fulfilled' ? result.value : []));
        const failed = results.flatMap((result, index) => result.status === 'rejected' ? [sources[index]!.pluginName] : []);
        if (live.status === 'rejected') failed.unshift('WhatsApp');
        if (failed.length) setError('Requests unavailable from ' + failed.join(', '));
      }
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const name = (wid: string) => props.contacts.find(contact => contact.wid === wid)?.displayName ?? wid;
  const rows = joinRequestRows(requests ?? [], policies);
  const visible = rows.filter(row => [name(row.wid), row.wid, ...row.labels].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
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
    {props.requestsLinked && !available && <Alert type="info" message="Join requests are unavailable for this group and account." />}
    <div ref={target}><Collapse key={linked ? 'requests' : 'local'} defaultActiveKey={linked ? ['requests'] : []} items={[
      { key: 'past', label: 'Past members', children: <>
        <Typography.Paragraph type="secondary">Departures and removals observed in the last 60 days</Typography.Paragraph>
        <Button loading={busy} onClick={() => void load('past-members')}>{past ? 'Refresh' : 'Load past members'}</Button>
        {past?.length === 0 ? <Typography.Text type="secondary"> No past members recorded</Typography.Text> : null}
        {past && <CollectionPreview rows={past} label="past members">{items => items.map(row => <div className="m-row" key={row.wid + row.at}>
          <strong>{name(row.wid)}</strong>
          <Typography.Text type="secondary">{row.reason === 'REMOVED' ? 'Removed' : row.reason === 'LEFT' ? 'Left' : 'Departed'} · {new Date(row.at).toLocaleString()}</Typography.Text>
        </div>)}</CollectionPreview>}
      </> },
      ...(available ? [{ key: 'requests', label: 'Pending join requests',
        ...(sources.length ? { className: 'plugin-frame', extra: <span className="plugin-attributions">
          {[...new Set(sources.map(slot => slot.pluginName))].map(name => <PluginAttribution key={name} name={name} />)}
        </span> } : {}), children: <>
        <Button loading={busy} onClick={() => void load('group-requests')}>{requests ? 'Refresh' : 'Load requests'}</Button>
        {requests && !rows.length && !error && !busy ? <Typography.Text type="secondary"> No pending join requests</Typography.Text> : null}
        {rows.length > 8 || query ? <Input.Search allowClear aria-label="Search join requests" placeholder="Search join requests"
          value={query} onChange={event => setQuery(event.target.value)} /> : null}
        <CollectionPreview rows={visible} key={query} label="join requests">{items => items.map(row =>
          <div className="m-row" key={row.wid}>
            <strong>{name(row.wid)}</strong>
            <Typography.Text type="secondary">{row.labels.join(' · ')}{row.managed ? ' · Managed admission' : ''}</Typography.Text>
            {row.live && props.canApprove && !busy && !error && <Space>
              {!row.managed && <Button onClick={() => decide(row.wid, true)}>Approve</Button>}
              <Button danger onClick={() => decide(row.wid, false)}>Reject</Button>
            </Space>}
          </div>)}</CollectionPreview>
      </> }] : [])
    ]} /></div>
  </Space>;
}
