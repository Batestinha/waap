import { useEffect, useState } from 'react';
import { Alert, Button, Input, Popconfirm, Select, Skeleton, Space, Switch } from '@m3/ui';
import { api, errorMessage } from '../../api/client';
import { Section, SettingRow } from '../../components/modern';
import type { BotDirectory } from '../../../../botDirectory';

type Directory = Awaited<ReturnType<BotDirectory['read']>>;
const labels = { bot: 'Bot-wide tasks', self: 'Message yourself', public_pm: 'Public private messages' };
const path = '/api/v1/bots';
const option = (item: { id: string; name: string }) => ({ label: item.name, value: item.id });

export function BotDirectoryPage() {
  const [data, setData] = useState<Directory>();
  const [selected, select] = useState('');
  const [draft, setDraft] = useState('');
  const [profile, setProfile] = useState('');
  const [copyFrom, setCopyFrom] = useState('');
  const [replacement, setReplacement] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<Directory>(path, { signal: controller.signal }).then(setData)
      .catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, []);
  async function change(bodyJson: Record<string, unknown>) {
    setError(''); setNotice(''); setBusy(true);
    try {
      const result = await api<{ id?: string; reply?: string }>(path, { method: 'POST', bodyJson });
      const updated = await api<Directory>(path);
      setData(updated);
      if (bodyJson.action === 'create' && result.id) { select(result.id); setDraft(''); setReplacement(''); }
      if (bodyJson.action === 'profile') { setProfile(''); setCopyFrom(''); }
      if (bodyJson.action === 'account') setReplacement('');
      setNotice(result.reply || (bodyJson.action === 'run' ? 'Task completed' : 'Saved'));
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  if (!data) return error ? <Alert type="error" message={error} /> : <Skeleton active />;
  const bot = data.bots.find(b => b.id === selected) ?? data.bots[0];
  const access = data.access?.find(item => item.botId === bot?.id);
  const accessEdit = { action:'accountAccess', botId:bot?.id, revision:bot?.revision, pluginId:access?.pluginId, mode:access?.mode };
  const account = data.accounts.find(a => a.id === bot?.whatsAppAccountId);
  const target = data.accounts.find(a => a.id === replacement);
  const edit = { action: 'edit', botId: bot?.id, revision: bot?.revision, name: bot?.name };
  return <div className="m-page">
    {error && <Alert type="error" message={error} />}
    {notice && <span role="status">{notice}</span>}
    {data.pendingVoices > 0 && <Alert type="info" message={data.pendingVoices + ' legacy voices are held for migration review.'} />}
    <Section title="Bots" description="A bot keeps its settings when its number changes. You can start without WhatsApp.">
      <SettingRow label="New bot"><Space.Compact className="full-width"><Input aria-label="New bot name" maxLength={100} value={draft}
        onChange={event => setDraft(event.target.value)} />
        <Button disabled={busy || !draft.trim()} onClick={() => change({ action: 'create', name: draft })}>Create bot</Button>
      </Space.Compact></SettingRow>
      {bot && <>
        <SettingRow label="Bot"><Select aria-label="Bot" showSearch optionFilterProp="label" className="full-width" disabled={busy}
          value={bot.id} options={data.bots.map(option)} onChange={id => { select(id); setReplacement(''); }} /></SettingRow>
        {access && <>
          <SettingRow label="Website account access" help="Independent registration requires a grant and a verified contact. Disabling stops service immediately and can prevent website sign-in.">
            <Select aria-label="Website account access" disabled={busy} value={access.mode} onChange={mode => change({...accessEdit,mode})}
              options={[{value:'inherit',label:'Enabled scopes only'},{value:'enabled',label:'Also allow independent access'},{value:'disabled',label:'Disabled'}]} />
          </SettingRow>
          <SettingRow label="Registration grants" help="Enter an existing identity ID. This does not open private chat.">
            <Space wrap>
              <Input.Search key={bot.id + bot.revision} aria-label="Identity ID" disabled={busy || access.mode !== 'enabled'}
                enterButton="Grant" onSearch={value => { if (value.trim()) void change({...accessEdit,grant:value.trim()}); }} />
              {access.grants.map(id => <Button key={id} disabled={busy} onClick={() => change({...accessEdit,revoke:id})}>Revoke {id}</Button>)}
            </Space>
          </SettingRow>
        </>}
        <SettingRow label="Name"><Input key={bot.id + bot.name} aria-label="Name" defaultValue={bot.name} maxLength={100}
          onBlur={event => { if (event.target.value.trim() !== bot.name) void change({ ...edit, name: event.target.value }); }} /></SettingRow>
        <SettingRow label="Picture" help="JPEG, PNG or WebP up to 375 KB">
          {bot.avatar && <><img src={bot.avatar} width={48} height={48} alt={bot.name} />
            <Button disabled={busy} onClick={() => change({ ...edit, avatar: null })}>Remove picture</Button></>}
          <input type="file" aria-label="Picture" accept="image/jpeg,image/png,image/webp" disabled={busy}
            onChange={event => {
              const file = event.target.files?.[0];
              if (!file) return;
              if (file.size > 375000) { setError('Choose a picture up to 375 KB.'); return; }
              const reader = new FileReader();
              reader.onload = () => void change({ ...edit, avatar: reader.result });
              reader.readAsDataURL(file);
            }} />
        </SettingRow>
        <SettingRow label={account?.name ?? 'No WhatsApp account'} help="Stop both senders first. Review the name and picture in WhatsApp and apply any differences there.">
          <Select aria-label="Replacement account" placeholder="Choose a linked account" className="full-width" showSearch optionFilterProp="label"
            value={replacement || undefined} onChange={setReplacement} disabled={busy}
            options={data.accounts.filter(a => a.ready && !data.bots.some(b => b.whatsAppAccountId === a.id)).map(option)} />
          {target && <Popconfirm title={'Use ' + target.name + ' for ' + bot.name + '?'}
            onConfirm={() => change({ action: 'account', botId: bot.id, revision: bot.revision, accountId: target.id, confirm: true })}>
            <Button disabled={busy}>Link account</Button>
          </Popconfirm>}
        </SettingRow>
      </>}
    </Section>
    <Section title="Profiles" description="Shared changes apply everywhere. Copy a profile to make independent changes.">
      <SettingRow label="New profile">
        <Select aria-label="Copy from" className="full-width" showSearch optionFilterProp="label" value={copyFrom} onChange={setCopyFrom}
          options={[{ value: '', label: 'Start empty' }, ...data.profiles.map(option)]} />
        <Space.Compact className="full-width"><Input aria-label="New profile name" maxLength={100} value={profile} onChange={e => setProfile(e.target.value)} />
          <Button disabled={busy || !profile.trim()} onClick={() => change({ action: 'profile', name: profile, ...(copyFrom && { copyFrom }) })}>
            {copyFrom ? 'Copy' : 'Create'}
          </Button></Space.Compact>
      </SettingRow>
      {bot && Object.entries(labels).map(([surface, label]) => {
        const route = bot.routes.find(r => r.surface === surface);
        const use = data.profiles.find(p => p.id === route?.profileId);
        const assign = (profileId: string | null, ordinarySelfPlugins: string[] = []) =>
          change({ action: 'route', botId: bot.id, profileId, surface, ordinarySelfPlugins });
        return <Section key={surface} title={label} description={surface === 'public_pm'
          ? 'Enabling this lets anyone who writes first reach the selected profile unless excluded.' : undefined}>
          <SettingRow label="Profile" help={use && [use._count.routes, 'bot routes,', use._count.chats, 'chats and', use._count.privateChats, 'private assignments'].join(' ')}>
            <Select className="full-width" aria-label={label} value={route?.profileId ?? ''} disabled={busy} showSearch optionFilterProp="label"
              onChange={id => assign(id || null)} options={[{ value: '', label: 'Off' }, ...data.profiles.map(option)]} />
          </SettingRow>
          {use && route && data.plugins.filter(p => p.environments.some(env => surface === 'bot' ? ['console','integration','background'].includes(env)
            : env === (surface === 'self' ? 'self' : 'private'))).map(({ name, pluginId, environments }) => {
            const enabled = use.pluginInstances.some(p => p.pluginId === pluginId);
            const ordinary = route.ordinarySelfPlugins.includes(pluginId);
            return <SettingRow key={pluginId} label={name}>
              <Switch checked={enabled} disabled={busy} aria-label={name} onChange={value => change({ action: 'enable', profileId: use.id, pluginId, enabled: value })} />
              {enabled && surface === 'self' && <SettingRow label="Share ordinary notes">
                <Switch checked={ordinary} disabled={busy} aria-label={'Share ordinary notes with ' + name}
                  onChange={value => assign(use.id, value ? [...route.ordinarySelfPlugins, pluginId] : route.ordinarySelfPlugins.filter(id => id !== pluginId))} />
              </SettingRow>}
              {enabled && surface === 'bot' && environments.includes('console') &&
                <Button disabled={busy} onClick={() => change({ action: 'run', botId: bot.id, pluginId })}>Run</Button>}
            </SettingRow>;
          })}
        </Section>;
      })}
    </Section>
  </div>;
}
