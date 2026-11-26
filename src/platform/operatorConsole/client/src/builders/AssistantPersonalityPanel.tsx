import { useEffect, useState } from 'react';
import { Alert, Button, Card, List, Popconfirm, Select, Space, Tag, Typography } from 'antd';
import { RefreshCw, Trash2 } from 'lucide-react';
import type { ConsolePersonalityState } from '../../../types';
import { api, errorMessage, withQueryParams } from '../api/client';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

export function AssistantPersonalityPanel({ control, context }: OperatorControlBuilderProps) {
  const template = control.descriptor.ui.builderEndpoints?.state;
  if (!template || !context.scopeId || !context.runtimeBindingId) return null;
  const endpoint = withQueryParams(template.replace(':scopeId', encodeURIComponent(String(context.scopeId))),
    { runtimeBindingId: String(context.runtimeBindingId) });
  return <ScopePersonality key={endpoint} endpoint={endpoint} title={control.descriptor.label} modes={control.descriptor.schema.enum ?? []} />;
}

function ScopePersonality({ endpoint, title, modes }: { endpoint: string; title: string; modes: { value: string; label: string }[] }) {
  const [state, setState] = useState<ConsolePersonalityState>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setNotice('');
    void api<ConsolePersonalityState>(endpoint, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setState(data);
      })
      .catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [endpoint, refresh]);

  async function change(mode: string) {
    if (!state?.bot.identityId || loading || saving || error) return;
    setSaving(true);
    setNotice('');
    try {
      const updated = await api<ConsolePersonalityState>(endpoint, { method: 'PATCH', bodyJson: {
        scopeId: state.scope.id, botIdentityId: state.bot.identityId, expected: state.expected, mode,
        ...(mode === 'FORGET' ? { confirm: true } : {})
      } });
      setState(updated);
      setNotice(mode === 'FORGET' ? `Learning cleared for ${updated.scope.name}.` : `Learning mode saved for ${updated.scope.name}.`);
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
        <>
          <Typography.Paragraph>{state.bot.label} learns from group feedback in {state.scope.name}. The same habits and vocabulary apply in its groups and in private replies to its members.</Typography.Paragraph>
          <div><Typography.Text strong>Learning mode</Typography.Text>
            <Select className="full-width" aria-label="Personality learning mode" value={state.mode} loading={saving}
              disabled={loading || saving || Boolean(error)} onChange={mode => void change(mode)}
              options={[...(state.mode === 'OFF' ? [{ value: 'OFF', label: 'Off · no feedback collected', disabled: true }] : []),
                ...modes.map(mode => ({ ...mode, disabled: mode.value === 'PAUSED' && !state.expected }))]} />
          </div>
          <Typography.Text type="secondary">Private conversations do not contribute to learning.</Typography.Text>
          {notice && <Typography.Text role="status">{notice}</Typography.Text>}
          {state.practices.length ? <List header="Learned habits" dataSource={state.practices}
            renderItem={practice => <List.Item><Space direction="vertical" size={0}>
              <Space wrap><Typography.Text strong>{practice.label}</Typography.Text>
                <Tag>{practice.established ? 'Established' : 'Candidate'}</Tag></Space>
              <Typography.Text type="secondary">{practice.people} supporting members · {practice.days} supporting days · score {practice.score}</Typography.Text>
            </Space></List.Item>} /> : <Typography.Text type="secondary">No learned habits yet.</Typography.Text>}
          <Popconfirm title={`Forget learning in ${state.scope.name}?`}
            description="This permanently removes the learned habits and evidence for this bot across the selected scope."
            okText="Forget learning" okButtonProps={{ danger: true }} disabled={!state.expected || saving || loading || Boolean(error)}
            onConfirm={() => change('FORGET')}>
            <Button danger icon={<Trash2 size={14} />} disabled={!state.expected || saving || loading || Boolean(error)}>Forget learning</Button>
          </Popconfirm>
        </>)}
    </Space>
  </Card>;
}
