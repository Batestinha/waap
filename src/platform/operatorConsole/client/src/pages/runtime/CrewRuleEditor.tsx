import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, ComboBox, Space, LoadingIndicator } from '#ui';
import { api, errorMessage } from '../../api/client';
import { Section, SettingRow } from '../../components/modern';
import type { BotDirectory } from '../../../../botDirectory';
import type { changeCrewRule, joinPreview } from '../../../../../governance/crews/profileRules';

export type Directory = Awaited<ReturnType<BotDirectory['read']>>;
export type Account = Directory['accounts'][number];
export type JoinPreview = Awaited<ReturnType<typeof joinPreview>>;
type Preview = Awaited<ReturnType<typeof changeCrewRule>>;
export const surfaceNames = { bot: 'Bot-wide tasks', self: 'Message yourself', public_pm: 'Public private messages' };
export const directoryPath = '/api/v1/bots';
export const option = (item: { id: string; name: string }) => ({ label: item.name, value: item.id });
const directoryChanged = 'waap:directory-changed';
export async function postBot<T>(bodyJson: Record<string, unknown>) {
  const result = await api<T>(directoryPath, { method: 'POST', bodyJson });
  if (bodyJson.action !== 'joinPreview') window.dispatchEvent(new Event(directoryChanged));
  return result;
}

export function useBotLibrary(refresh: number) {
  const [data, setData] = useState<Directory>();
  const [error, fail] = useState('');
  const [tick, reload] = useState(0);
  useEffect(() => {
    const refresh = () => reload(n => n + 1);
    window.addEventListener(directoryChanged, refresh);
    return () => window.removeEventListener(directoryChanged, refresh);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void api<Directory>(directoryPath, { signal: controller.signal }).then(value => { setData(value); fail(''); })
      .catch(e => { if (!controller.signal.aborted) fail(errorMessage(e)); });
    return () => controller.abort();
  }, [tick, refresh]);
  // Repaint a visible countdown without polling WhatsApp or discarding a draft.
  const [, tickClock] = useState(0);
  const timed = data?.accounts.some(a => a.restrictions.some(n => n.active && n.endsAt && +new Date(n.endsAt) > Date.now()));
  useEffect(() => {
    if (!timed) return;
    const timer = window.setInterval(() => tickClock(n => n + 1), 30000);
    return () => window.clearInterval(timer);
  }, [timed]);
  return { data, error, reload: () => reload(n => n + 1) };
}

type RuleProps = { crewId: string; surface: keyof typeof surfaceNames | 'chat' | 'person'; targetId?: string; onChange: () => void };
export function ConversationRule(props: RuleProps) {
  const state = useBotLibrary(0);
  if (!state.data) return state.error ? <Alert tone="error" title={state.error} /> : <LoadingIndicator />;
  return <CrewRuleEditor {...props} data={state.data} onChange={() => { state.reload(); props.onChange(); }} />;
}

export function CrewRuleEditor(props: RuleProps & { data: Directory }) {
  const { crewId, surface, targetId = '', data } = props;
  const current = data.rules.find(r => r.crewId === crewId && r.surface === surface && r.targetId === targetId);
  return <RuleForm key={JSON.stringify([crewId, surface, targetId, current])} {...props}
    initial={current?.profileIds ?? []} permissions={current?.ordinarySelfPlugins ?? []} />;
}

function RuleForm({ crewId, surface, targetId = '', data, onChange, initial, permissions }: RuleProps &
  { data: Directory; initial: string[]; permissions: string[] }) {
  const [profileIds, choose] = useState(initial);
  const [ordinary, allow] = useState(permissions);
  const [follow, setFollow] = useState<string[]>([]);
  const [preview, review] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const profile = data.profiles.find(p => p.id === profileIds[0]);
  const name = (id: string) => data.profiles.find(p => p.id === id)?.name ?? id;
  const toggle = (items: string[], id: string) => items.includes(id) ? items.filter(v => v !== id) : [...items, id];
  const submit = async (expected?: string, selected = follow) => {
    setBusy(true); fail('');
    try {
      const result = await postBot<Preview>({ action: 'rule', crewId, surface, targetId, profileIds,
        ordinarySelfPlugins: ordinary, follow: selected, expected });
      if (expected) { review(undefined); setFollow([]); onChange(); }
      else review(result);
    } catch (e) { fail(errorMessage(e)); review(undefined); }
    finally { setBusy(false); }
  };
  return <Section title={surface === 'person' || surface === 'chat' ? 'Crew assignment' : surfaceNames[surface]}
    description={surface === 'public_pm' ? 'Applies to anyone writing first without another context. Opt-outs are preserved.'
      : 'Current and future eligible members follow this choice. Individual overrides stay in place.'}>
    <SettingRow label="Crew profile" help={initial.length ? 'Currently using ' + initial.map(name).join(', ') : 'No crew assignment'}>
      <Space direction="vertical" className="full-width">
        {surface === 'person' && profileIds.map(id => <Button key={id} disabled={busy} onClick={() => {
          choose(profileIds.filter(v => v !== id)); review(undefined); setFollow([]);
        }}>Remove {name(id)}</Button>)}
        <ComboBox className="full-width" aria-label="Crew profile" disabled={busy} searchable searchField="label"
          value={surface === 'person' ? '' : profileIds[0] ?? ''}
          options={[{ value: '', label: surface === 'person' ? 'Add private profile' : 'No crew assignment' },
            ...data.profiles.filter(p => surface !== 'person' || !profileIds.includes(p.id)).map(option)]}
          onChange={id => { choose(surface === 'person' ? (id ? [...profileIds, id] : profileIds) : id ? [id] : []);
            allow([]); setFollow([]); review(undefined); }} />
        {surface === 'self' && profile && data.plugins.filter(p => p.environments.includes('self') &&
          profile.pluginInstances.some(i => i.pluginId === p.pluginId)).map(p =>
          <Checkbox key={p.pluginId} checked={ordinary.includes(p.pluginId)} disabled={busy} onChange={() => {
            allow(toggle(ordinary, p.pluginId)); review(undefined);
          }}>Share ordinary notes with {p.name}</Checkbox>)}
      </Space>
    </SettingRow>
    {error && <Alert tone="error" title={error} />}
    {preview?.impact.map(row => <SettingRow key={row.bindingId} label={row.name}
      help={[row.status, row.current.map(name).join(', ')].filter(Boolean).join(' · ')}>
      {!!profileIds.length && (row.status === 'Individual override' || follow.includes(row.bindingId)) &&
        <Checkbox disabled={busy} checked={follow.includes(row.bindingId)} onChange={() => {
          const next = toggle(follow, row.bindingId); setFollow(next); void submit(undefined, next);
        }}>Follow crew</Checkbox>}
    </SettingRow>)}
    <Space wrap>
      <Button busy={busy} disabled={!initial.length && !profileIds.length} onClick={() => void submit()}>Review changes</Button>
      {preview && <Button variant="primary" disabled={busy} onClick={() => void submit(preview.revision)}>Apply to crew</Button>}
    </Space>
  </Section>;
}
