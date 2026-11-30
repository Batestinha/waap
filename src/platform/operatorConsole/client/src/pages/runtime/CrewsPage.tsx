import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Alert, App, Button, Card, Checkbox, Empty, Input, List, Select, Space, Tag, Typography } from 'antd';
import { ArrowRightLeft, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { api, errorMessage } from '../../api/client';

/**
 * Worker bots: an employer bot and the workers that help it (phase 1: standby workers). Every change is an
 * operator-console action (removals and the employer swap are dangerous and confirmed); the page arranges
 * them and shows each worker's readiness to take over, so the CLI and the page do the same thing.
 */
type Binding = { id: string; displayName: string | null; desiredRunning?: boolean; lastReadyAt?: string | null;
  account?: { displayName: string | null; phoneNumber: string | null } | null };
type Readiness = {
  running: boolean; lastReadyAt: string | null; ready: boolean; configDrift: string[];
  groups: { total: number; member: number; admin: number; unknown: number;
    gaps: Array<{ chatId: string; displayName: string; state: 'known' | 'unknown'; member: boolean; admin: boolean; checkedAt: string | null }> };
};
type Worker = { bindingId: string; duties: string[]; addedAt: string; binding: Binding | null; readiness: Readiness };
type Crew = { id: string; employerBindingId: string; employer: Binding | null; workers: Worker[]; createdAt: string };
type Overview = { crews: Crew[]; available: Binding[]; duties: string[] };

const ACTION = (id: string) => `/api/v1/operator-console/actions/${id}`;
const label = (binding: Binding | null | undefined, fallback = '—') => binding
  ? `${binding.account?.displayName ?? binding.displayName ?? binding.id}${binding.account?.phoneNumber ? ` (${binding.account.phoneNumber})` : ''}`
  : fallback;
const DUTY_LABELS: Record<string, string> = { standby: 'Standby (ready to take over)', privateMessages: 'Share private messages (sends some of the employer\'s background private messages, within its own limits)' };

async function run<T>(id: string, body: Record<string, unknown>): Promise<T> {
  const response = await api<{ result: T }>(ACTION(id), { method: 'POST', bodyJson: body });
  return response.result;
}

export function CrewsPage(props: RoutedPageProps): ReactElement {
  const { modal, message } = App.useApp();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [employer, setEmployer] = useState<string | undefined>();
  const [adding, setAdding] = useState<Record<string, string | undefined>>({});
  const [reason, setReason] = useState('');

  const load = useCallback(async () => {
    setError(null);
    try { setOverview(await run<Overview>('crew.overview', {})); } catch (failure) { setError(errorMessage(failure)); }
  }, []);
  useEffect(() => { void load(); }, [load, props.refreshKey]);

  const step = async (id: string, body: Record<string, unknown>, confirm?: { title: string; content: string }) => {
    const go = async () => {
      setBusy(id);
      try {
        await run(id, { ...body, ...(confirm ? { confirm: true } : {}) });
        message.success('Done');
        await load();
      } catch (failure) { message.error(errorMessage(failure)); } finally { setBusy(null); }
    };
    if (!confirm) return go();
    modal.confirm({ title: confirm.title, content: confirm.content, okButtonProps: { danger: true }, onOk: go });
  };

  const available = (overview?.available ?? []).map(binding => ({ value: binding.id, label: label(binding) }));
  const why = reason.trim();

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Worker bots" extra={<Button icon={<RefreshCw size={16} />} onClick={() => void load()}>Refresh</Button>}>
        <Space direction="vertical" className="full-width">
          <Typography.Paragraph type="secondary">
            An employer bot runs the communities. Its workers stand by: they send nothing, and this page shows how ready each is to take over
            (running, member and admin of every group the employer manages, no stored-setting drift). To take over, move the communities to the
            worker with Move a community, then make the worker the employer here.
          </Typography.Paragraph>
          <Space wrap>
            <Select style={{ width: '100%', maxWidth: 320 }} placeholder="Employer bot" options={available} {...(employer ? { value: employer } : {})} onChange={setEmployer} />
            <Button type="primary" icon={<Plus size={16} />} disabled={!employer} loading={busy === 'crew.create'}
              onClick={() => void step('crew.create', { employerBindingId: employer }).then(() => setEmployer(undefined))}>Create crew</Button>
          </Space>
          <Input placeholder="Reason for removals and swaps (kept in the audit log)" value={reason} onChange={event => setReason(event.target.value)} />
          {error ? <Alert type="error" showIcon message={error} /> : null}
        </Space>
      </Card>

      {overview && !overview.crews.length ? <Empty description="No crews yet. Choose an employer bot to create one." /> : null}

      {(overview?.crews ?? []).map(crew => (
        <Card key={crew.id} title={<Space>Employer: {label(crew.employer, crew.employerBindingId)}</Space>}
          extra={<Button danger icon={<Trash2 size={16} />} disabled={Boolean(crew.workers.length) || !why} loading={busy === 'crew.remove'}
            onClick={() => void step('crew.remove', { crewId: crew.id, reason: why },
              { title: 'Remove this crew?', content: 'The crew record is removed; the employer bot and its communities are unchanged.' })}>Remove crew</Button>}>
          <List
            dataSource={crew.workers}
            locale={{ emptyText: 'No workers yet.' }}
            renderItem={worker => {
              const readiness = worker.readiness;
              return (
                <List.Item>
                  <Space direction="vertical" className="full-width">
                    <Space wrap>
                      <Typography.Text strong>{label(worker.binding, worker.bindingId)}</Typography.Text>
                      {readiness.ready ? <Tag color="green">Ready to take over</Tag> : <Tag color="orange">Not ready</Tag>}
                      {readiness.running ? <Tag>Running</Tag> : <Tag>Stopped</Tag>}
                    </Space>
                    <Checkbox.Group value={worker.duties}
                      options={(overview?.duties ?? []).map(duty => ({ value: duty, label: DUTY_LABELS[duty] ?? duty }))}
                      onChange={duties => void step('crew.worker.duties', { crewId: crew.id, workerBindingId: worker.bindingId, duties: duties as string[] })} />
                    <Typography.Text>
                      Groups the employer manages: {readiness.groups.total} · member of {readiness.groups.member} · admin of {readiness.groups.admin}
                      {readiness.groups.unknown ? ` · not checked yet ${readiness.groups.unknown}` : ''}
                      {readiness.lastReadyAt ? ` · last ready ${new Date(readiness.lastReadyAt).toLocaleString()}` : ''}
                    </Typography.Text>
                    {readiness.configDrift.length
                      ? <Alert type="warning" showIcon message={`Stored settings disagree with its environment: ${readiness.configDrift.join(', ')}`} />
                      : <Typography.Text type="secondary">Stored settings match its environment.</Typography.Text>}
                    {readiness.groups.gaps.length ? (
                      <List size="small" header="Missing membership or admin" dataSource={readiness.groups.gaps} renderItem={gap => (
                        <List.Item>
                          <Space wrap>{gap.displayName}
                            {gap.state === 'unknown' ? <Tag>Not checked yet</Tag> : null}
                            {gap.state === 'known' && !gap.member ? <Tag color="red">Not a member</Tag> : null}
                            {gap.state === 'known' && gap.member && !gap.admin ? <Tag color="orange">Not admin</Tag> : null}
                            {gap.checkedAt ? <Typography.Text type="secondary">checked {new Date(gap.checkedAt).toLocaleString()}</Typography.Text> : null}
                          </Space>
                        </List.Item>
                      )} />
                    ) : null}
                    <Space wrap>
                      <Button icon={<ArrowRightLeft size={16} />} disabled={!why} loading={busy === 'crew.employer.swap'}
                        onClick={() => void step('crew.employer.swap', { crewId: crew.id, workerBindingId: worker.bindingId, reason: why },
                          { title: `Make ${label(worker.binding, worker.bindingId)} the employer?`,
                            content: 'Only after its communities moved to it (Move a community). The current employer becomes a standby worker.' })}>Make employer</Button>
                      <Button danger icon={<Trash2 size={16} />} disabled={!why} loading={busy === 'crew.worker.remove'}
                        onClick={() => void step('crew.worker.remove', { crewId: crew.id, workerBindingId: worker.bindingId, reason: why },
                          { title: `Remove ${label(worker.binding, worker.bindingId)} from the crew?`, content: 'Its own communities and settings are unchanged.' })}>Remove</Button>
                    </Space>
                  </Space>
                </List.Item>
                          )} />
                        ) : null}
                      </Space>
                    } />
                </List.Item>
              );
            }} />
          <Space wrap style={{ marginTop: 12 }}>
            <Select style={{ width: '100%', maxWidth: 320 }} placeholder="Add a worker bot" options={available} {...(adding[crew.id] ? { value: adding[crew.id] } : {})}
              onChange={value => setAdding(current => ({ ...current, [crew.id]: value }))} />
            <Button icon={<Plus size={16} />} disabled={!adding[crew.id]} loading={busy === 'crew.worker.add'}
              onClick={() => void step('crew.worker.add', { crewId: crew.id, workerBindingId: adding[crew.id], duties: ['standby'] })
                .then(() => setAdding(current => ({ ...current, [crew.id]: undefined })))}>Add worker</Button>
          </Space>
        </Card>
      ))}
    </Space>
  );
}
