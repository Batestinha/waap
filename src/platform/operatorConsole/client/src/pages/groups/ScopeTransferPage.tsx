import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { Alert, App, Button, Card, Checkbox, Collapse, Descriptions, Empty, Input, List, Select, Space, Steps, Tag, Typography } from 'antd';
import { ArrowRightLeft, Eye, RefreshCw, Undo2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';

/**
 * "Move community to another bot": the scope account transfer (#186) as one resumable page.
 * Every step is an operator-console action (durable ones are dangerous and confirmed); the page
 * only arranges them and shows where a move stands, so the CLI and the page do the same thing.
 */
type Binding = { id: string; displayName: string | null; account?: { displayName: string | null; phoneNumber: string | null } | null;
  desiredRunning?: boolean; autoRecoverEnabled?: boolean };
type Plan = {
  fingerprint: string; blockers: string[]; notes: string[]; enabledPlugins: string[];
  groups: Array<{ chatId: string; displayName?: string | null; status?: string | null; targetExists?: boolean }>;
  rekeyed: Record<string, number>; dropped: Record<string, number>; leftOnSource: Record<string, number>;
};
type Transfer = { id: string; status: string; fromBindingId: string; toBindingId: string; actor: string; reason: string; createdAt: string;
  steps: { jobs?: { at: string; moved: number; dropped: unknown[] }; data?: { at: string; backupDir: string; copied: number }; copy?: { at: string; copyScopeId: string } } };
type Overview = {
  scope: { id: string; name: string };
  ownerBindings: Binding[]; candidates: Binding[]; plan: Plan | null;
  queuedJobs: { movable: number; active: number; byType: Record<string, number> } | null;
  transfers: Transfer[];
};

const ACTION = (id: string) => `/api/v1/operator-console/actions/${id}`;
const nameOf = (binding: Binding | undefined) => binding ? binding.account?.displayName ?? binding.displayName ?? binding.id : '—';
const label = (binding: Binding | undefined) => binding
  ? `${binding.account?.displayName ?? binding.displayName ?? binding.id}${binding.account?.phoneNumber ? ` (${binding.account.phoneNumber})` : ''}`
  : '—';

/** "official.community-events:event.weatherForecast" → "Community events · event weather forecast": readable on a phone. */
function jobLabel(type: string): string {
  const [plugin = '', job = ''] = type.split(':');
  const words = (value: string) => value.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._-]+/g, ' ').trim().toLowerCase();
  const pluginName = words(plugin.replace(/^official\./, ''));
  return job ? `${pluginName.charAt(0).toUpperCase()}${pluginName.slice(1)} · ${words(job)}` : pluginName;
}

async function run<T>(id: string, body: Record<string, unknown>): Promise<T> {
  const response = await api<{ result: T }>(ACTION(id), { method: 'POST', bodyJson: body });
  return response.result;
}

export function ScopeTransferPage(props: RoutedPageProps): ReactElement {
  const { modal, message } = App.useApp();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const scopes = useOptionalPageData<Array<{ id: string; name: string }>>(
    runtimeBindingId ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const [scopeId, setScopeId] = useState<string | undefined>(() => new URLSearchParams(window.location.search).get('scopeId') ?? undefined);
  // Worker bots → Take over links here with the community and the worker already chosen.
  const [toBindingId, setToBindingId] = useState<string | undefined>(() => new URLSearchParams(window.location.search).get('toBindingId') ?? undefined);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [drop, setDrop] = useState<string[]>([]);
  const [copyScopeId, setCopyScopeId] = useState('');
  const [dataPlan, setDataPlan] = useState<{ blockers: string[]; pendingOnAdoptedFiles: unknown[] } | null>(null);

  const load = useCallback(async () => {
    if (!scopeId) return;
    setError(null);
    try {
      setOverview(await run<Overview>('scope.transfer.overview', { scopeId, ...(toBindingId ? { toBindingId } : {}) }));
    } catch (failure) { setError(errorMessage(failure)); }
  }, [scopeId, toBindingId]);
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

  const scopeOptions = useMemo(() => (scopes.data ?? []).map(scope => ({ value: scope.id, label: scope.name })), [scopes]);
  const plan = overview?.plan ?? null;
  const latest = overview?.transfers.find(transfer => transfer.status === 'applied');
  const bindingById = (id: string) => [...(overview?.ownerBindings ?? []), ...(overview?.candidates ?? [])].find(binding => binding.id === id);

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Move a community to another bot">
        <Space direction="vertical" className="full-width">
          <Typography.Paragraph type="secondary">
            The community keeps its ID, settings, links and archive history; its groups, plugin settings, queued jobs and (for a retired bot) plugin data move to the new bot.
          </Typography.Paragraph>
          <Space wrap>
            <Select style={{ width: '100%', maxWidth: 340 }} placeholder="Community" options={scopeOptions} {...(scopeId ? { value: scopeId } : {})}
              onChange={value => { setScopeId(value); setToBindingId(undefined); }} showSearch optionFilterProp="label" />
            <Select style={{ width: '100%', maxWidth: 340 }} placeholder="Move to bot" {...(toBindingId ? { value: toBindingId } : {})} disabled={!overview}
              options={(overview?.candidates ?? []).map(binding => ({ value: binding.id, label: label(binding) }))} onChange={setToBindingId} />
            <Button icon={<RefreshCw size={16} />} onClick={() => void load()} disabled={!scopeId}>Refresh</Button>
          </Space>
          {error ? <Alert type="error" showIcon message={error} /> : null}
          {overview ? <Typography.Text>Now on: {overview.ownerBindings.map(label).join(', ') || '—'}</Typography.Text> : null}
        </Space>
      </Card>

      {plan ? (
        <Card title={<Space><Eye size={16} />Plan</Space>}>
          <Space direction="vertical" className="full-width">
            {plan.blockers.length
              ? <Alert type="error" showIcon message="Blocked" description={<List size="small" dataSource={plan.blockers} renderItem={item => <List.Item>{item}</List.Item>} />} />
              : <Alert type="success" showIcon message="Ready to move" />}
            <Descriptions size="small" column={{ xs: 1, md: 2 }} items={[
              { key: 'groups', label: 'Groups', children: `${plan.groups.length} (${plan.groups.filter(group => !group.targetExists).length} new on the target bot)` },
              { key: 'plugins', label: 'Plugins that follow', children: <Space wrap>{plan.enabledPlugins.map(id => <Tag key={id}>{id}</Tag>)}</Space> },
              { key: 'rekeyed', label: 'Moved records', children: Object.entries(plan.rekeyed).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ') || '—' },
              { key: 'left', label: 'Stays on the old bot', children: Object.entries(plan.leftOnSource).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ') || '—' },
              { key: 'jobs', label: 'Queued jobs on the old bot', children: overview?.queuedJobs ? `${overview.queuedJobs.movable} (${overview.queuedJobs.active} running)` : '—' }
            ]} />
            {plan.notes.length ? <Alert type="info" showIcon message="Before you move" description={<List size="small" dataSource={plan.notes} renderItem={item => <List.Item>{item}</List.Item>} />} /> : null}
            <Input.TextArea rows={2} placeholder="Reason (kept in the move receipt and audit log)" value={reason} onChange={event => setReason(event.target.value)} />
            <Button type="primary" danger icon={<ArrowRightLeft size={16} />} loading={busy === 'scope.transfer.apply'}
              disabled={Boolean(plan.blockers.length) || !reason.trim()}
              onClick={() => void step('scope.transfer.apply', { scopeId, toBindingId, fingerprint: plan.fingerprint, reason: reason.trim() },
                { title: `Move ${overview?.scope.name} to ${label(bindingById(toBindingId ?? ''))}?`, content: 'The community and its groups move now. Queued jobs and plugin data follow in the next steps.' })}>
              Move community
            </Button>
          </Space>
        </Card>
      ) : null}

      {latest && (latest.steps.jobs || plan) ? (
        // A finished move (its queued jobs handled), or an older move while a new one is planned, is history: one line,
        // with its steps only when opened (61's review 12-01).
        <Collapse items={[{ key: 'history', label: `Moved ${new Date(latest.createdAt).toLocaleString()} · ${nameOf(bindingById(latest.fromBindingId))} → ${nameOf(bindingById(latest.toBindingId))}${latest.steps.jobs ? '' : ' · queued jobs not handled yet'}`,
          children: finishSteps(latest) }]} />
      ) : latest ? (
        <Card title="Finish the move">{finishSteps(latest)}</Card>
      ) : null}

      {overview && !overview.transfers.length && !plan ? <Empty description="Choose a bot to see the plan." /> : null}
    </Space>
  );

  function finishSteps(latest: Transfer): ReactElement {
    return <>
          <Steps direction="vertical" size="small" items={[
            { title: `Moved ${new Date(latest.createdAt).toLocaleString()}`, status: 'finish',
              description: `${label(bindingById(latest.fromBindingId))} → ${label(bindingById(latest.toBindingId))} · ${latest.reason}` },
            { title: 'Queued jobs', status: latest.steps.jobs ? 'finish' : 'process', description: latest.steps.jobs
              ? `${latest.steps.jobs.moved} moved, ${latest.steps.jobs.dropped.length} dropped (${new Date(latest.steps.jobs.at).toLocaleString()})`
              : (
                <Space direction="vertical">
                  {overview?.queuedJobs && Object.keys(overview.queuedJobs.byType).length ? (
                    <Checkbox.Group value={drop} onChange={values => setDrop(values as string[])}
                      options={Object.entries(overview.queuedJobs.byType).map(([type, count]) => ({ value: type, label: `Drop: ${jobLabel(type)} (${count})` }))} />
                  ) : <Typography.Text type="secondary">No queued jobs on the old bot.</Typography.Text>}
                  <Button loading={busy === 'scope.transfer.jobs.move'} onClick={() => void step('scope.transfer.jobs.move', { transferId: latest.id, drop },
                    { title: 'Move the queued jobs?', content: drop.length ? `Dropped instead: ${drop.map(jobLabel).join(', ')}` : 'All of them move, keeping their timing.' })}>Move queued jobs</Button>
                </Space>
              ) },
            { title: 'Plugin data (only when the old bot is retired)', status: latest.steps.data ? 'finish' : 'wait', description: latest.steps.data
              ? `${latest.steps.data.copied} files adopted; backup at ${latest.steps.data.backupDir}`
              : (
                <Space direction="vertical">
                  <Button icon={<Eye size={16} />} onClick={() => void run<{ blockers: string[]; pendingOnAdoptedFiles: unknown[] }>('scope.transfer.data.plan', { transferId: latest.id })
                    .then(setDataPlan, failure => message.error(errorMessage(failure)))}>Check</Button>
                  {dataPlan ? (dataPlan.blockers.length
                    ? <Alert type="warning" showIcon message={dataPlan.blockers.join(' ')} />
                    : <Button danger loading={busy === 'scope.transfer.data.adopt'} onClick={() => void step('scope.transfer.data.adopt', { transferId: latest.id },
                      { title: 'Adopt the old bot\'s plugin data?', content: 'The new bot\'s current plugin files are kept as a backup. Both bots must stay stopped until you start the new one again.' })}>Adopt plugin data</Button>) : null}
                </Space>
              ) },
            { title: 'Interim copy (if one was made)', status: latest.steps.copy ? 'finish' : 'wait', description: latest.steps.copy
              ? `Folded ${latest.steps.copy.copyScopeId}`
              : (
                <Space wrap>
                  <Select style={{ width: '100%', maxWidth: 340 }} placeholder="Copy of the community" {...(copyScopeId ? { value: copyScopeId } : {})} onChange={setCopyScopeId}
                    options={scopeOptions.filter(option => option.value !== overview?.scope.id)} showSearch optionFilterProp="label" />
                  <Button danger disabled={!copyScopeId} loading={busy === 'scope.transfer.copy.remove'}
                    onClick={() => void step('scope.transfer.copy.remove', { transferId: latest.id, copyScopeId, reason: 'interim copy folded into the moved community' },
                      { title: 'Fold the interim copy?', content: 'The copy is removed; the moved community keeps its own settings.' })}>Fold copy</Button>
                </Space>
              ) }
          ]} />
          <Button icon={<Undo2 size={16} />} danger style={{ marginTop: 16 }} loading={busy === 'scope.transfer.rollback'}
            onClick={() => void step('scope.transfer.rollback', { transferId: latest.id, reason: reason.trim() || 'operator undo' },
              { title: 'Undo this move?', content: 'The community moves back to its previous bot from the receipt.' })}>Undo move</Button>
    </>;
  }
}
