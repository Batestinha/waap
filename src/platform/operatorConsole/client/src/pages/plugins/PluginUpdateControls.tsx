import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Card, ConfirmationDialog, Space, Switch, BodyText } from '#ui';
import type { PluginUpdatePolicy, PluginUpdateResult, ReviewedPluginUpdate } from '../../../../types';
import type { RoutedPageProps } from '../../app/routes';
import { api, ApiError, errorMessage } from '../../api/client';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { stringValue, type JsonRecord } from '../../components/value';

import { StringListInput } from '../../components/SchemaForm';

type Change = { enabled: boolean } | { pluginId: string; exempt: boolean };

export function PluginUpdateControls(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'> & {
  liveReload?: boolean; plugins: JsonRecord[]; onUpdated: () => void; policyPath: string; updateAllPath: string
}): ReactElement {
  const policy = usePageData<PluginUpdatePolicy>(props.policyPath, props.refreshKey, props.onAuthLost);
  const [pending, setPending] = useState<'policy' | 'update' | null>(null);
  const reviewTrigger = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<ReviewedPluginUpdate[]>();
  const [error, setError] = useState('');
  const running = policy.data?.running === true;
  const previousRun = useRef(false);
  useEffect(() => {
    if (running) {
      previousRun.current = true;
      const timer = setInterval(policy.reload, 3000);
      return () => clearInterval(timer);
    }
    if (previousRun.current) {
      previousRun.current = false;
      props.onUpdated();
    }
  }, [running, policy.reload, props.onUpdated]);
  const installed = props.plugins.filter(p => p.installed && !p.removalPending &&
    stringValue(p.installedSourceKind).toUpperCase() !== 'BUNDLED' && !p.supersededBy);
  const names = new Map(installed.map(p => [stringValue(p.pluginId), stringValue(p.name, stringValue(p.pluginId))]));
  const count = installed.filter(p => p.updateAvailable && p.latestCompatibleVersion).length;
  async function change(...edits: Change[]) {
    setPending('policy'); setError('');
    try { for (const body of edits) await api(props.policyPath, { method: 'POST', bodyJson: body }); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { policy.reload(); setPending(null); }
  }
  async function preview() {
    setPending('update'); setError('');
    try {
      setReview(await api<ReviewedPluginUpdate[]>(props.updateAllPath, { cache: 'no-store' }));
    } catch (error) { setError(errorMessage(error)); }
    finally { setPending(null); }
  }
  async function updateAll() {
    if (!review?.length || pending || running) return;
    setPending('update'); setError('');
    try {
      await api<{ started: true }>(props.updateAllPath, { method: 'POST', bodyJson: { expectedUpdates: review } });
      setReview(undefined);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        try {
          setReview(await api<ReviewedPluginUpdate[]>(props.updateAllPath, { cache: 'no-store' }));
        } catch (readError) {
          setReview(undefined); setError(errorMessage(readError)); return;
        }
      }
      setError(errorMessage(error));
    } finally { policy.reload(); props.onUpdated(); setPending(null); }
  }
  return <Card><AsyncBoundary state={policy}>{data => <Space direction="vertical" className="full-width" size="middle">
    <Space wrap><Button ref={reviewTrigger} variant="primary" busy={pending === 'update' || running} disabled={!count || pending !== null || running}
      onClick={() => void preview()}>Review updates{count ? ` (${count})` : ''}</Button>
      <BodyText type="secondary">Manual updates include exempt plugins.</BodyText>
    </Space>
    <details className="pref-expander plugin-auto-updates">
      <summary>Automatic Updates · {data.enabled ? 'On' : 'Off'}</summary>
      <div className="plugin-auto-policy">
        <BodyText type="secondary">Check hourly for compatible releases across all bot accounts.</BodyText>
        <Switch aria-label="Automatic plugin updates" checked={data.enabled} disabled={pending !== null}
          onChange={enabled => void change({ enabled })} />
      </div>
      <div>
        <label htmlFor="plugin-update-exemptions">Exclude from automatic updates</label>
        <StringListInput ariaLabel="Exclude from automatic updates" id="plugin-update-exemptions" optionsOnly allowClear={false}
          placeholder="Select plugins" disabled={pending !== null} value={data.exemptPluginIds}
          options={Array.from(new Set([...names.keys(), ...data.exemptPluginIds])).map(value => ({ value, label: names.get(value) ?? value }))}
          onChange={next => void change(
            ...next.filter(id => !data.exemptPluginIds.includes(id)).map(pluginId => ({ pluginId, exempt: true })),
            ...data.exemptPluginIds.filter(id => !next.includes(id)).map(pluginId => ({ pluginId, exempt: false }))
          )} />
      </div>
    </details>
    <ConfirmationDialog finalFocus={reviewTrigger} cancelButton={{ disabled: pending === 'update' }} closable={!pending}
      confirm={{ label: `Update all (${review?.length ?? 0})`, onPress: updateAll, busy: pending === 'update', disabled: !review?.length || running, destructive: true }} open={Boolean(review)} title="Update plugins across all accounts?"
      onDismiss={() => { if (!pending) { setReview(undefined); setError(''); } }}>
      <p>{props.liveReload ? 'Plugin requests may wait briefly while WhatsApp stays connected.' : 'Updates may restart bots and interrupt delivery.'} This includes plugins excluded from automatic updates.</p>
      {!review?.length && <p>No compatible updates are currently available.</p>}
      <ul>{review?.map(row => <li key={row.pluginId}><strong>{row.name}</strong> · {row.from} → {row.to}
        {row.exempt ? ' · Excluded from automatic updates' : ''}</li>)}</ul>
      {error && <Alert tone="error" title={error} />}
    </ConfirmationDialog>
    {error && !review ? <Alert tone="error" withIcon title={error} /> : null}
    {data.lastRun ? <UpdateResult run={data.lastRun} names={names} /> : null}
  </Space>}</AsyncBoundary></Card>;
}

function UpdateResult({ run, names }: { run: PluginUpdateResult; names: Map<string, string> }): ReactElement {
  const updated = run.items.filter(item => item.status === 'updated').length;
  const skipped = run.items.filter(item => item.status === 'skipped').length;
  const failed = run.items.length - updated - skipped;
  return <Alert withIcon tone={failed || run.error ? 'warning' : 'info'} title={`Last ${run.mode} update · ${new Date(run.finishedAt).toLocaleString()}`}
    detail={<>{run.error ? <div>{run.error}</div> : null}<span>{updated} updated · {skipped} skipped · {failed} failed</span>
      {run.items.some(item => item.reason) ? <ul>{run.items.filter(item => item.reason).map(item =>
        <li key={item.pluginId}>{names.get(item.pluginId) ?? item.pluginId} · {item.reason}</li>)}</ul> : null}</>} />;
}
