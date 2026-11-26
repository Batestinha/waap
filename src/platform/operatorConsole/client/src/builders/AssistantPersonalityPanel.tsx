import { useEffect, useState } from 'react';
import { Alert, Button, Card, List, Popconfirm, Select, Space, Tag, Typography } from 'antd';
import { RefreshCw, Trash2 } from 'lucide-react';
import type { ConsolePersonalityGroup, ConsolePersonalityState } from '../../../types';
import { api, errorMessage, withQueryParams } from '../api/client';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

export function AssistantPersonalityPanel({ control, context }: OperatorControlBuilderProps) {
  const template = control.descriptor.ui.builderEndpoints?.state;
  if (!template || !context.scopeId || !context.runtimeBindingId) return null;
  const endpoint = withQueryParams(template.replace(':scopeId', encodeURIComponent(String(context.scopeId))),
    { runtimeBindingId: String(context.runtimeBindingId) });
  return <GroupPersonality key={endpoint} endpoint={endpoint} title={control.descriptor.label} modes={control.descriptor.schema.enum ?? []} />;
}

function GroupPersonality({ endpoint, title, modes }: { endpoint: string; title: string; modes: { value: string; label: string }[] }) {
  const [state, setState] = useState<ConsolePersonalityState>();
  const [selection, setSelection] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const group = state?.groups.find(row => row.linkId === selection);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setNotice('');
    void api<ConsolePersonalityState>(endpoint, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setState(data);
        setSelection(previous => data.groups.some(row => row.linkId === previous) ? previous :
          data.groups.length === 1 ? data.groups[0]?.linkId : undefined);
      })
      .catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [endpoint, refresh]);

  async function change(mode: string) {
    if (!group || !state?.bot.identityId || loading || saving || error) return;
    setSaving(true);
    setNotice('');
    try {
      const updated = await api<ConsolePersonalityGroup>(endpoint, { method: 'PATCH', bodyJson: {
        linkId: group.linkId, botIdentityId: state.bot.identityId, expected: group.expected, mode,
        ...(mode === 'FORGET' ? { confirm: true } : {})
      } });
      setState(current => current && { ...current, groups: current.groups.map(row => row.linkId === updated.linkId ? updated : row) });
      setNotice(mode === 'FORGET' ? `Learning cleared for ${updated.label}.` : `Learning mode saved for ${updated.label}.`);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  return <Card title={title} extra={<Button icon={<RefreshCw size={14} />} disabled={saving || loading}
    onClick={() => setRefresh(value => value + 1)}>Refresh</Button>} loading={loading && !state}>
    <Space direction="vertical" className="full-width" size="middle">
      {error && <Alert type="error" showIcon message={error} />}
      {state && (!state.bot.identityId ? <Alert type="info" message="Connect this bot to WhatsApp to establish its identity." /> :
        !state.groups.length ? <Typography.Text>No enrolled groups are linked to this scope.</Typography.Text> : <>
          <div><Typography.Text strong>Group for {state.bot.label}</Typography.Text>
            <Select className="full-width" aria-label="Personality group" placeholder="Choose an enrolled group" showSearch
              disabled={loading || saving} value={selection} onChange={id => { setSelection(id); setNotice(''); }}
              options={state.groups.map(row => ({ value: row.linkId, label: row.label, chatId: row.chatId }))}
              filterOption={(query, item) => `${item?.label} ${item?.chatId}`.toLowerCase().includes(query.toLowerCase())}
              optionRender={option => <div>{option.label}<br /><Typography.Text type="secondary">{option.data.chatId}</Typography.Text></div>} />
          </div>
          {group && <>
            <div><Typography.Text strong>Learning mode</Typography.Text>
              <Select className="full-width" aria-label="Personality learning mode" value={group.mode} loading={saving}
                disabled={loading || saving || Boolean(error)} onChange={mode => void change(mode)}
                options={[...(group.mode === 'OFF' ? [{ value: 'OFF', label: 'Off · no feedback collected', disabled: true }] : []),
                  ...modes.map(mode => ({ ...mode, disabled: mode.value === 'PAUSED' && !group.expected }))]} />
            </div>
            <Typography.Text type="secondary">Local terms stay in this group in every mode.</Typography.Text>
            {notice && <Typography.Text role="status">{notice}</Typography.Text>}
            {group.practices.length ? <List header="Learned habits" dataSource={group.practices}
              renderItem={practice => <List.Item><Space direction="vertical" size={0}>
                <Space wrap><Typography.Text strong>{practice.label}</Typography.Text>
                  <Tag>{practice.established ? 'Established' : 'Candidate'}</Tag></Space>
                <Typography.Text type="secondary">{practice.people} supporting members · {practice.days} supporting days · score {practice.score}</Typography.Text>
              </Space></List.Item>} /> : <Typography.Text type="secondary">No learned habits yet.</Typography.Text>}
            <Popconfirm title={`Forget learning in ${group.label}?`}
              description="This permanently removes this group’s evidence and its contribution to this bot’s personality in this scope."
              okText="Forget learning" okButtonProps={{ danger: true }} disabled={!group.expected || saving || loading || Boolean(error)}
              onConfirm={() => change('FORGET')}>
              <Button danger icon={<Trash2 size={14} />} disabled={!group.expected || saving || loading || Boolean(error)}>Forget learning</Button>
            </Popconfirm>
          </>}
        </>)}
    </Space>
  </Card>;
}
