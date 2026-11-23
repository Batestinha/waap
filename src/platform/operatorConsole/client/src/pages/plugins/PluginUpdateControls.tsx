import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Card, Space, Switch, Typography } from 'antd';
import type { PluginUpdatePolicy, PluginUpdateResult } from '../../../../pluginUpdates';
import type { RoutedPageProps } from '../../app/routes';
import { api, errorMessage } from '../../api/client';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { stringValue, type JsonRecord } from '../../components/value';

import { StringListInput } from '../../components/SchemaForm';

type Change = { enabled: boolean } | { pluginId: string; exempt: boolean };

export function PluginUpdateControls(props: Pick<RoutedPageProps, 'refreshKey' | 'onAuthLost'> & {
  plugins: JsonRecord[]; onUpdated: () => void; policyPath: string; updateAllPath: string
}): ReactElement {
  const policy = usePageData<PluginUpdatePolicy>(props.policyPath, props.refreshKey, props.onAuthLost);
  const [pending, setPending] = useState<'policy' | 'update' | null>(null);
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
  const count = installed.filter(p => p.updateAvailable).length;
  async function change(...edits: Change[]) {
    setPending('policy'); setError('');
    try { for (const body of edits) await api(props.policyPath, { method: 'POST', bodyJson: body }); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { policy.reload(); setPending(null); }
  }
  async function updateAll() {
    setPending('update'); setError('');
    try { await api<{ started: true }>(props.updateAllPath, { method: 'POST', bodyJson: {} }); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { policy.reload(); props.onUpdated(); setPending(null); }
  }
  return <Card><AsyncBoundary state={policy}>{data => <Space direction="vertical" className="full-width" size="middle">
    <Space wrap>
      <Switch aria-label="Automatic plugin updates" checked={data.enabled} disabled={pending !== null}
        onChange={enabled => void change({ enabled })} />
      <Typography.Text strong>Automatic updates</Typography.Text>
      <Typography.Text type="secondary">Check hourly for compatible releases across all bot accounts.</Typography.Text>
    </Space>
    <div>
      <label htmlFor="plugin-update-exemptions">Exclude from automatic updates</label>
      <StringListInput id="plugin-update-exemptions" mode="multiple" allowClear={false}
        placeholder="Select plugins" disabled={pending !== null} value={data.exemptPluginIds}
        options={Array.from(new Set([...names.keys(), ...data.exemptPluginIds])).map(value => ({ value, label: names.get(value) ?? value }))}
        onChange={next => void change(
          ...next.filter(id => !data.exemptPluginIds.includes(id)).map(pluginId => ({ pluginId, exempt: true })),
          ...data.exemptPluginIds.filter(id => !next.includes(id)).map(pluginId => ({ pluginId, exempt: false }))
        )} />
    </div>
    <Space wrap><Button type="primary" loading={pending === 'update' || running} disabled={!count || pending !== null || running}
      onClick={() => void updateAll()}>Update all{count ? ` (${count})` : ''}</Button>
      <Typography.Text type="secondary">Manual updates include exempt plugins.</Typography.Text>
    </Space>
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {data.lastRun ? <UpdateResult run={data.lastRun} names={names} /> : null}
  </Space>}</AsyncBoundary></Card>;
}

function UpdateResult({ run, names }: { run: PluginUpdateResult; names: Map<string, string> }): ReactElement {
  const updated = run.items.filter(item => item.status === 'updated').length;
  const skipped = run.items.filter(item => item.status === 'skipped').length;
  const failed = run.items.length - updated - skipped;
  return <Alert showIcon type={failed || run.error ? 'warning' : 'info'} message={`Last ${run.mode} update · ${new Date(run.finishedAt).toLocaleString()}`}
    description={<>{run.error ? <div>{run.error}</div> : null}<span>{updated} updated · {skipped} skipped · {failed} failed</span>
      {run.items.some(item => item.reason) ? <ul>{run.items.filter(item => item.reason).map(item =>
        <li key={item.pluginId}>{names.get(item.pluginId) ?? item.pluginId} · {item.reason}</li>)}</ul> : null}</>} />;
}
