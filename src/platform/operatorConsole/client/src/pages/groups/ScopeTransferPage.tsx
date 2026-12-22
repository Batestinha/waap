import {
  useFeedback, Alert, Button, Card, Accordion, Descriptions, Empty, RecordList, ComboBox, Space, Steps, Tag, BodyText,
  BodyParagraph, ListRow, TextArea, CheckboxGroup,
} from "#ui";
import { ActionIcon } from '../../components/ActionIcon';
import { useMemo, useState, type ReactElement } from 'react';

import { ArrowRightLeft, Eye, Undo2 } from '../../components/ActionSymbols';
import type { RoutedPageProps } from '../../app/routes';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { useDirectoryRead, useOptionalPageData } from '../../app/hooks';

/**
 * "Move community to another bot": the scope account transfer (#186) as one resumable page.
 * Every step is an operator-console action (durable ones are dangerous and confirmed); the page
 * only arranges them and shows where a move stands, so the CLI and the page do the same thing.
 */
type Binding = { id: string; displayName: string | null; account?: { displayName: string | null; phoneNumber: string | null } | null;
  desiredRunning?: boolean; autoRecoverEnabled?: boolean };
type Plan = {
  fingerprint: string; blockers: string[]; notes: string[]; enabledPlugins: string[];
  groups: Array<{ chatId: string; displayName?: string | null; status?: string | null; targetGroupId?: string }>;
  rekeyed: Record<string, number>; dropped: Record<string, number>; leftOnSource: Record<string, number>;
};
type Transfer = { id: string; status: string; fromBindingId: string; toBindingId: string; actor: string; reason: string; createdAt: string;
  steps: { jobs?: { at: string; moved: number; dropped: unknown[] }; data?: { at: string; backupDir: string; copied: number }; copy?: { at: string; copyUnitId: string } } };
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

/** "official.some-plugin:job.dailyDigest" → "Some plugin · job daily digest": readable on a phone. */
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

export function ScopeTransferPage(props: RoutedPageProps & { fixedUnit?: { id: string; name: string } }): ReactElement {
  const { dialogs, toast } = useFeedback();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const scopes = useOptionalPageData<Array<{ id: string; name: string }>>(
    !props.fixedUnit && runtimeBindingId ? withQueryParams('/api/v1/operator-console/transfer-units', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const [unitId, setUnitId] = useState<string | undefined>(() => props.fixedUnit?.id ?? new URLSearchParams(window.location.search).get('unitId') ?? undefined);
  // Bot crews → Take over links here with the community and the worker already chosen.
  const [toBindingId, setToBindingId] = useState<string | undefined>(() => new URLSearchParams(window.location.search).get('toBindingId') ?? undefined);
  const { data: overview, error, reload: load } = useDirectoryRead<Overview>('scope.transfer.overview',
    unitId ? { unitId, ...(toBindingId ? { toBindingId } : {}) } : null, props.refreshKey, props.onAuthLost);
  const [busy, setBusy] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [drop, setDrop] = useState<string[]>([]);
  const step = async (id: string, body: Record<string, unknown>, confirm?: { title: string; content: string }) => {
    const go = async () => {
      setBusy(id);
      try {
        await run(id, { ...body, ...(confirm ? { confirm: true } : {}) });
        toast.success('Done');
        await load();
      } catch (failure) { toast.error(errorMessage(failure)); } finally { setBusy(null); }
    };
    if (!confirm) return go();
    dialogs.confirm({ title: confirm.title, content: confirm.content, confirm: { destructive: true, onPress: go },});
  };

  const scopeOptions = useMemo(() => (scopes.data ?? []).map(scope => ({ value: scope.id, label: scope.name })), [scopes]);
  const plan = overview?.plan ?? null;
  const latest = overview?.transfers.find(transfer => transfer.status === 'applied');
  const bindingById = (id: string) => [...(overview?.ownerBindings ?? []), ...(overview?.candidates ?? [])].find(binding => binding.id === id);

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Transfer a community or group">
        <Space direction="vertical" className="full-width">
          <BodyParagraph type="secondary">
            Choose the account that will serve these chats. Review group assignments and any queued jobs before applying.
          </BodyParagraph>
          <Space wrap>
            {props.fixedUnit ? <strong>{props.fixedUnit.name}</strong> : <ComboBox style={{ width: '100%', maxWidth: 340 }} aria-label="Community or group" placeholder="Community or group" options={scopeOptions} {...(unitId ? { value: unitId } : {})}
              onChange={value => { setUnitId(value); setToBindingId(undefined); }} searchable searchField="label" />}
            <label className="field-with-label">Destination bot
            <ComboBox searchable searchField="label" aria-label="Destination bot" style={{ width: '100%', maxWidth: 340 }} placeholder="Move to bot" {...(toBindingId ? { value: toBindingId } : {})} disabled={!overview}
              options={(overview?.candidates ?? []).map(binding => ({ value: binding.id, label: label(binding) }))} onChange={setToBindingId} /></label>
            <Button icon={<ActionIcon name="refresh" />} onClick={() => void load()} disabled={!unitId}>Refresh</Button>
          </Space>
          {error ? <Alert tone="error" withIcon title={error} /> : null}
          {overview ? <BodyText>Now on: {overview.ownerBindings.map(label).join(', ') || '—'}</BodyText> : null}
        </Space>
      </Card>

      {plan ? (
        <Card title={<Space><Eye size={16} />Plan</Space>}>
          <Space direction="vertical" className="full-width">
            {plan.blockers.length
              ? <Alert tone="error" withIcon title="Blocked" detail={<RecordList size="small" records={plan.blockers} renderRow={item => <ListRow>{item}</ListRow>} />} />
              : <Alert tone="success" withIcon title="Ready to move" />}
            <Descriptions size="small" column={{ xs: 1, md: 2 }} items={[
              { key: 'groups', label: 'Groups', children: `${plan.groups.length} (${plan.groups.filter(group => !group.targetGroupId).length} new on the target bot)` },
              { key: 'plugins', label: 'Enabled on source profiles', children: <Space wrap>{plan.enabledPlugins.map(id => <Tag key={id}>{id}</Tag>)}</Space> },
              { key: 'rekeyed', label: 'Moved records', children: Object.entries(plan.rekeyed).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ') || '—' },
              { key: 'left', label: 'Stays on the old bot', children: Object.entries(plan.leftOnSource).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ') || '—' },
              { key: 'jobs', label: 'Queued jobs on the old bot', children: overview?.queuedJobs ? `${overview.queuedJobs.movable} (${overview.queuedJobs.active} running)` : '—' }
            ]} />
            {plan.notes.length ? <Alert tone="info" withIcon title="Before you move" detail={<RecordList size="small" records={plan.notes} renderRow={item => <ListRow>{item}</ListRow>} />} /> : null}
            <TextArea rows={2} placeholder="Reason (kept in the move receipt and audit log)" value={reason} onChange={event => setReason(event.target.value)} />
            <Button variant="primary" destructive icon={<ArrowRightLeft size={16} />} busy={busy === 'scope.transfer.apply'}
              disabled={Boolean(plan.blockers.length) || !reason.trim()}
              onClick={() => void step('scope.transfer.apply', { unitId, toBindingId, fingerprint: plan.fingerprint, reason: reason.trim() },
                { title: `Move ${overview?.scope.name} to ${label(bindingById(toBindingId ?? ''))}?`, content: 'The selected account takes responsibility for these chats. You can review queued jobs after the transfer.' })}>
              Transfer responsibility
            </Button>
          </Space>
        </Card>
      ) : null}

      {latest && (latest.steps.jobs || plan) ? (
        // A finished move (its queued jobs handled), or an older move while a new one is planned, is history: one line,
        // with its steps only when opened (61's review 12-01).
        <Accordion sections={[{ key: 'history', label: `Moved ${new Date(latest.createdAt).toLocaleString()} · ${nameOf(bindingById(latest.fromBindingId))} → ${nameOf(bindingById(latest.toBindingId))}${latest.steps.jobs ? '' : ' · queued jobs not handled yet'}`,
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
                    <CheckboxGroup value={drop} onChange={values => setDrop(values as string[])}
                      options={Object.entries(overview.queuedJobs.byType).map(([type, count]) => ({ value: type, label: `Drop: ${jobLabel(type)} (${count})` }))} />
                  ) : <BodyText type="secondary">No queued jobs on the old bot.</BodyText>}
                  <Button busy={busy === 'scope.transfer.jobs.move'} onClick={() => void step('scope.transfer.jobs.move', { transferId: latest.id, drop },
                    { title: 'Move the queued jobs?', content: drop.length ? `Dropped instead: ${drop.map(jobLabel).join(', ')}` : 'All of them move, keeping their timing.' })}>Move queued jobs</Button>
                </Space>
              ) },
          ]} />
          <Button icon={<Undo2 size={16} />} destructive style={{ marginTop: 16 }} busy={busy === 'scope.transfer.rollback'}
            onClick={() => void step('scope.transfer.rollback', { transferId: latest.id, reason: reason.trim() || 'operator undo' },
              { title: 'Undo this move?', content: 'The community moves back to its previous bot from the receipt.' })}>Undo move</Button>
    </>;
  }
}
