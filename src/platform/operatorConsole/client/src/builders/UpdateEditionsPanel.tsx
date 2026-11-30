import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Popconfirm, Select, Space, Switch, Tag, Typography } from 'antd';
import { api, errorMessage, withQueryParams } from '../api/client';
import { BuilderTokenTemplateInput } from '../components/GuidedBuilder';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

interface EditionPreview {
  revision: number;
  audience: number;
  body: string;
  suggestion: string;
  previewTemplate: string;
  latest: { edition: number; published_at: string; body: string } | null;
}

type MemberStatus = 'seeded' | 'existing' | 'onboarded';
interface MembersState {
  enabled: boolean;
  counts: Record<MemberStatus, number>;
  pace: { batch: number; minutes: number; from: string; until: string };
  catchUp: { status: 'idle' | 'running' | 'stopped' | 'finished'; startedAt: string | null; finishedAt: string | null;
    sent: number; skipped: number; left: number; candidates: number; hours: number;
    /** Onboarding 0.3.6+: the start returns at once and the messages are prepared in the background. */
    preparing?: { done: number; total: number } | undefined };
  members: Array<{ identityId: string; name: string; status: MemberStatus; onboardedAt: string | null; late: boolean }>;
  membersTruncated: boolean;
}

export function UpdateEditionsPanel(props: OperatorControlBuilderProps) {
  const { control, config, context, onConfigSaved } = props;
  const scopeId = String(context.scopeId ?? '');
  const endpointFor = (url: string | undefined) => scopeId && url ? withQueryParams(url.replace(':scopeId', encodeURIComponent(scopeId)),
    { runtimeBindingId: String(context.runtimeBindingId ?? '') }) : '';
  const endpoints = control.descriptor.ui.builderEndpoints;
  const endpoint = endpointFor(endpoints?.state);
  // Declared by Onboarding & Updates 0.3.2 and later.
  const membersEndpoint = endpointFor(endpoints?.members);
  // Since 0.3.5 reads and changes are separate operations on the shared plugin route; older versions use one URL for both.
  const editEndpoint = endpointFor(endpoints?.edit) || endpoint;
  const membersEditEndpoint = endpointFor(endpoints?.membersEdit) || membersEndpoint;
  return <Space direction="vertical" className="full-width">
    <Space><Switch aria-label={control.descriptor.label} checked={config.enabled === true}
      onChange={enabled => void onConfigSaved({ ...config, enabled }, undefined, { changedConfigPaths: ['enabled'] })} />
      {control.descriptor.label}</Space>
    {membersEndpoint && config.enabled === true && <OnboardingMembers key={membersEndpoint} endpoint={membersEndpoint} editEndpoint={membersEditEndpoint} />}
    {endpoint && config.enabled === true && <EditionEditor key={endpoint} endpoint={endpoint} editEndpoint={editEndpoint} />}
  </Space>;
}

const statusLabel: Record<MemberStatus, string> = { onboarded: 'Welcomed', seeded: 'Here before onboarding', existing: 'Here before onboarding' };
const plural = (count: number, one: string, many = one + 's') => `${count} ${count === 1 ? one : many}`;
/** The late welcome's sending time: a small send is "under an hour", never "about 0 hours". */
const sendingTime = (hours: number) => hours < 1 ? 'under an hour' : `about ${hours === 1 ? '1 hour' : `${hours} hours`}`;
const day = (iso: string | null) => iso ? iso.slice(0, 16).replace('T', ' ') : '';
/** A members read costs one live roster read (about 4.5 s), so progress is re-read at most every 10 s. */
const PREPARING_REFRESH_MS = 10_000;

function OnboardingMembers({ endpoint, editEndpoint }: { endpoint: string; editEndpoint: string }) {
  const { message } = App.useApp();
  const [state, setState] = useState<MembersState>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [member, setMember] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    void api<MembersState>(endpoint, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) { setState(data); setError(''); }
    }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => controller.abort();
  }, [endpoint, refresh]);
  // While the messages are prepared (about 2.5 s a person), re-read now and then so the progress moves.
  const preparing = state?.catchUp.preparing;
  const preparingProgress = preparing ? `${preparing.done}/${preparing.total}` : '';
  useEffect(() => {
    if (!preparingProgress) return;
    const timer = setTimeout(() => setRefresh(n => n + 1), PREPARING_REFRESH_MS);
    return () => clearTimeout(timer);
  }, [preparingProgress, refresh]);
  const submit = async (bodyJson: Record<string, unknown>, done: (result: Record<string, unknown>) => string) => {
    if (busy) return;
    setBusy(true);
    try {
      const response = await api<{ result: Record<string, unknown>; state: MembersState }>(editEndpoint, { method: 'POST', bodyJson });
      setState(response.state); setError('');
      void message.success(done(response.result));
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  };
  const catchUp = state?.catchUp;
  const waiting = state ? state.counts.seeded + state.counts.existing : 0;
  const chosen = state?.members.find(entry => entry.identityId === member);
  return <Card title="Members" loading={!state && !error}
    extra={<Button size="small" onClick={() => setRefresh(n => n + 1)} disabled={busy}>Refresh</Button>}>
    <Space direction="vertical" className="full-width">
      {error && <Alert type="error" showIcon message={error} closable onClose={() => setError('')} />}
      {state && catchUp && <>
        <Typography.Text>{plural(state.counts.onboarded, 'person', 'people')} welcomed · {plural(waiting, 'person', 'people')} here before onboarding started</Typography.Text>
        <Typography.Text strong>Late welcome</Typography.Text>
        {catchUp.status === 'running' ? <>
          {catchUp.preparing
            ? <Typography.Text>Preparing the messages since {day(catchUp.startedAt)}: {catchUp.preparing.done} of {plural(catchUp.preparing.total, 'person', 'people')} ready.
              {' '}Sending starts when they are ready: {state.pace.batch} every {state.pace.minutes} minutes between {state.pace.from} and {state.pace.until}.</Typography.Text>
            : <Typography.Text>Sending since {day(catchUp.startedAt)}: {catchUp.sent} sent, {catchUp.skipped} skipped, {catchUp.left} left.
              {' '}{state.pace.batch} every {state.pace.minutes} minutes between {state.pace.from} and {state.pace.until}.</Typography.Text>}
          <Space><Popconfirm title="Stop the late welcome? People not reached yet can get it if you start it again." okText="Stop"
            onConfirm={() => submit({ operation: 'stopCatchUp' }, () => 'Late welcome stopped.')}>
            <Button danger disabled={busy}>Stop</Button>
          </Popconfirm></Space>
        </> : <>
          {catchUp.status !== 'idle' && <Typography.Text type="secondary">
            {catchUp.status === 'finished' ? 'Finished' : 'Stopped'} {day(catchUp.finishedAt)}: {catchUp.sent} sent, {catchUp.skipped} skipped.</Typography.Text>}
          {catchUp.candidates > 0 ? <>
            <Typography.Text>{plural(catchUp.candidates, 'person', 'people')} here never had the welcome. It goes to them privately, once each:
              {' '}{state.pace.batch} every {state.pace.minutes} minutes between {state.pace.from} and {state.pace.until}, {sendingTime(catchUp.hours)} of sending.</Typography.Text>
            <Space><Popconfirm title={`Send the late welcome to ${plural(catchUp.candidates, 'person', 'people')}?`} okText="Start"
              onConfirm={() => submit({ operation: 'startCatchUp', count: catchUp.candidates },
                result => `Late welcome started for ${plural(Number(result.prepared ?? result.preparing ?? catchUp.candidates), 'person', 'people')}.`)}>
              <Button type="primary" disabled={busy}>Start late welcome</Button>
            </Popconfirm></Space>
          </> : <Typography.Text type="secondary">Everyone here has had the welcome.</Typography.Text>}
        </>}
        <Typography.Text strong>Resend the welcome</Typography.Text>
        <Space wrap>
          <Select showSearch allowClear placeholder="Choose a member" style={{ minWidth: 260, maxWidth: '100%' }} value={member} onChange={setMember}
            optionFilterProp="label" disabled={busy}
            options={state.members.map(entry => ({ value: entry.identityId, label: entry.name,
              title: `${entry.name} · ${statusLabel[entry.status]}` }))}
            optionRender={option => {
              const entry = state.members.find(candidate => candidate.identityId === option.value);
              return <Space>{option.label}{entry && <Tag {...(entry.status === 'onboarded' ? { color: 'green' } : {})}>{statusLabel[entry.status]}</Tag>}</Space>;
            }} />
          <Popconfirm title={chosen ? `Send ${chosen.name} the welcome, rules and guide again, privately?` : ''} okText="Resend"
            disabled={!chosen} onConfirm={() => chosen && submit({ operation: 'resend', identityId: chosen.identityId },
              result => `Welcome resent to ${String(result.resent ?? chosen.name)}.`)}>
            <Button disabled={busy || !chosen}>Resend</Button>
          </Popconfirm>
        </Space>
        {state.membersTruncated && <Typography.Text type="secondary">Only the {state.members.length} most recent arrivals are listed.</Typography.Text>}
      </>}
    </Space>
  </Card>;
}

function EditionEditor({ endpoint, editEndpoint }: { endpoint: string; editEndpoint: string }) {
  const { message } = App.useApp();
  const [state, setState] = useState<EditionPreview>();
  const [body, setBody] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const accept = (data: EditionPreview) => {
    setState(data); setBody(data.body || data.suggestion); setError('');
  };
  useEffect(() => {
    const controller = new AbortController();
    void api<EditionPreview>(endpoint, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) accept(data);
    }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => controller.abort();
  }, [endpoint, refresh]);
  const submit = async (operation: 'save' | 'dismiss' | 'publish') => {
    if (!state || busy) return;
    setBusy(true);
    try {
      const result = await api<EditionPreview>(editEndpoint, { method: 'POST',
        bodyJson: { operation, revision: state.revision, audience: state.audience, ...(operation !== 'dismiss' ? { body } : {}) } });
      accept(result);
      void message.success(operation === 'publish' ? 'Edition published.' : operation === 'save' ? 'Draft saved.' : 'Draft dismissed.');
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  };
  return <Card title="Updates" loading={!state && !error}>
    <Space direction="vertical" className="full-width">
      {error && <Alert type="error" showIcon message={error} action={<Button onClick={() => setRefresh(n => n + 1)}>Reload draft</Button>} />}
      {state && <>
        {state.latest && <Typography.Text type="secondary">Latest edition {state.latest.edition} · {state.latest.published_at.slice(0, 10)}</Typography.Text>}
        {state.suggestion && state.suggestion !== body && <Alert type="info" message="Suggested changes" description={<span style={{ whiteSpace: 'pre-wrap' }}>{state.suggestion}</span>} />}
        <BuilderTokenTemplateInput label="Edition text" value={body} variables={[]} templateDialect="token-substitution-v1"
          placeholder="Write an update for members" multiline maxLength={3000} disabled={busy} onChange={setBody} />
        <Typography.Text strong>Member preview</Typography.Text>
        <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>{state.previewTemplate.replace('{body}', () => body)}</Typography.Paragraph>
        <Typography.Text>{state.audience} eligible private subscribers</Typography.Text>
        <Space wrap>
          <Button onClick={() => void submit('save')} disabled={busy || body.trim() === state.body}>Save draft</Button>
          <Popconfirm title="Dismiss this draft and its suggestions?" onConfirm={() => submit('dismiss')}>
            <Button disabled={busy || !(body || state.suggestion || state.body)}>Dismiss</Button>
          </Popconfirm>
          <Popconfirm title={`Publish this edition for members and queue ${state.audience} private deliveries?`}
            onConfirm={() => submit('publish')} okText="Publish">
            <Button type="primary" disabled={busy || !body.trim()}>Publish</Button>
          </Popconfirm>
        </Space>
      </>}
    </Space>
  </Card>;
}
