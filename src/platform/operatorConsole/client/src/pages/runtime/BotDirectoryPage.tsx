import { useState } from 'react';
import { Alert, Button, Input, Popconfirm, Select, Space, Switch } from '@m3/ui';
import { Link } from 'react-router-dom';
import { Play, Square } from 'lucide-react';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { Section, SettingRow } from '../../components/modern';
import { option, postBot, surfaceNames, type Account, type Directory } from './CrewRuleEditor';

export function activeNotices(account?: Account) {
  return account?.restrictions.filter(r => r.active && (!r.endsAt || +new Date(r.endsAt) > Date.now())) ?? [];
}

export function noticeText(row: Account['restrictions'][number]) {
  const title = ({ linked: 'WhatsApp restricted · automation paused', warning: 'WhatsApp warning',
    ban: 'Banned · check review options in WhatsApp', temporary: 'Temporarily banned',
    reachout: 'WhatsApp outreach restriction', 'first-contact': 'WAAP first-contact pause', cooldown: 'WAAP cooldown' } as Record<string, string>)[row.kind];
  const minutes = row.endsAt ? Math.max(0, Math.ceil((+new Date(row.endsAt) - Date.now()) / 60000)) : 0;
  const remaining = minutes ? [Math.floor(minutes / 60) ? Math.floor(minutes / 60) + 'h' : '', minutes % 60 + 'm remaining']
    .filter(Boolean).join(' ') : '';
  return [title, remaining].filter(Boolean).join(' · ');
}

export function availability(account?: Account) {
  const connection = !account ? 'Account unavailable' : !account.running ? 'Stopped' :
    account.state === 'READY' ? 'Running' : account.state === 'STARTING' ? 'Starting' : 'Disconnected';
  const notices = activeNotices(account);
  const paused = notices.some(r => ['linked', 'temporary', 'ban'].includes(r.kind));
  return [paused && connection === 'Running' ? 'Connected' : connection, ...notices.map(noticeText)].join(' · ');
}

export function BotDetails({ data, bot, onChanged, profilesPath, accountPath }: {
  data: Directory; bot: Directory['bots'][number]; onChanged: () => void; profilesPath: string; accountPath: string
}) {
  const [replacement, setReplacement] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const account = data.accounts.find(a => a.id === bot.whatsAppAccountId);
  const target = data.accounts.find(a => a.id === replacement && a.ready);
  async function change(bodyJson: Record<string, unknown>) {
    setError(''); setNotice(''); setBusy(true);
    try {
      const result = await postBot<{ reply?: string }>(bodyJson);
      if (bodyJson.action === 'account') setReplacement('');
      setNotice(result.reply || (bodyJson.action === 'run' ? 'Task completed' : 'Saved'));
      onChanged();
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function lifecycle() {
    if (!account?.envFile) return;
    setBusy(true); setError('');
    try {
      await api('/api/v1/runtimes/' + encodeURIComponent(account.envFile) + (account.running ? '/stop' : '/start'),
        { method: 'POST', bodyJson: {} });
      onChanged();
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  const edit = { action: 'edit', botId: bot.id, revision: bot.revision, name: bot.name };
  return <div className="m-page">
    {error && <Alert type="error" message={error} />}
    {notice && <span role="status">{notice}</span>}
    <Section title={bot.name} description={availability(account)}>
      <Space wrap>
        <Link to={withQueryParams(accountPath, { account: bot.whatsAppAccountId, runtimeBindingId: account?.bindingId, tab: 'overview' })}>Accounts &amp; Devices</Link>
        {account?.envFile && <Popconfirm title={(account.running ? 'Stop ' : 'Start ') + bot.name + '?'} onConfirm={lifecycle}>
          <Button disabled={busy} icon={account.running ? <Square size={15} /> : <Play size={15} />}>{account.running ? 'Stop' : 'Start'}</Button>
        </Popconfirm>}
      </Space>
        {bot.syncStatus === 'pending' && <Alert type="info" message="WhatsApp profile update pending" />}
        {bot.syncStatus === 'failed' && <Alert type="warning" message="WhatsApp profile update failed"
          action={<Button disabled={busy} onClick={() => void change(edit)}>Retry</Button>} />}
        <SettingRow label="Name" help="This name is applied to the linked WhatsApp account."><Input key={bot.id + bot.name} aria-label="Name" defaultValue={bot.name} maxLength={100}
          onBlur={event => { if (event.target.value.trim() !== bot.name) void change({ ...edit, name: event.target.value }); }} /></SettingRow>
        <SettingRow label="Picture" help="JPEG, PNG or WebP up to 375 KB. The picture is applied to WhatsApp.">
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
        <SettingRow label={account?.name ?? 'Account unavailable'} help="Stop both senders and transfer any managed communities first. The bot’s name and picture will carry over when the new account connects.">
          <Select aria-label="Replacement account" placeholder="Choose a linked account" className="full-width" showSearch optionFilterProp="label"
            value={replacement || undefined} onChange={setReplacement} disabled={busy}
            options={data.accounts.filter(a => a.ready && !data.bots.some(b => b.whatsAppAccountId === a.id)).map(option)} />
          {target && <Popconfirm title={'Use ' + target.name + ' for ' + bot.name + '?'}
            description="The previous account will be retired. Restore it in Accounts & Devices to use it again. Crew rules will apply to eligible chats on the new account."
            onConfirm={() => change({ action: 'account', botId: bot.id, revision: bot.revision, accountId: target.id, confirm: true })}>
            <Button disabled={busy}>Replace account</Button>
          </Popconfirm>}
        </SettingRow>
    </Section>
      {Object.entries(surfaceNames).map(([surface, label]) => {
        const route = bot.routes.find(r => r.surface === surface);
        const use = data.profiles.find(p => p.id === route?.profileId);
        const assign = (profileId: string | null, ordinarySelfPlugins: string[] = []) =>
          change({ action: 'route', botId: bot.id, profileId, surface, ordinarySelfPlugins });
        return <Section key={surface} title={label} description={surface === 'public_pm'
          ? 'Enabling this lets anyone who writes first reach the selected profile unless excluded.' : undefined}>
          <SettingRow label="Profile" help={route?.inheritedCrewId ? 'Inherited from crew' : route ? 'Individual choice' : bot.assignmentOverrides?.some(o => o.surface === surface) ? 'Individual override · Off' : 'Off'}>
            <Select className="full-width" aria-label={label} value={route?.profileId ?? ''} disabled={busy} showSearch optionFilterProp="label"
              onChange={id => assign(id || null)} options={[{ value: '', label: 'Off' }, ...data.profiles.map(option)]} />
          </SettingRow>
          {use && <Link to={withQueryParams(profilesPath, { scopeId: use.id })}>Edit shared profile</Link>}
          {use && route && data.plugins.filter(p => p.environments.some(env => surface === 'bot' ? ['console','integration','background'].includes(env)
            : env === (surface === 'self' ? 'self' : 'private'))).map(({ name, pluginId, environments }) => {
            if (!use.pluginInstances.some(p => p.pluginId === pluginId)) return null;
            const ordinary = route.ordinarySelfPlugins.includes(pluginId);
            return <SettingRow key={pluginId} label={name}>

              {surface === 'self' && <SettingRow label="Share ordinary notes">
                <Switch checked={ordinary} disabled={busy} aria-label={'Share ordinary notes with ' + name}
                  onChange={value => assign(use.id, value ? [...route.ordinarySelfPlugins, pluginId] : route.ordinarySelfPlugins.filter(id => id !== pluginId))} />
              </SettingRow>}
              {surface === 'bot' && environments.includes('console') &&
                <Button disabled={busy} onClick={() => change({ action: 'run', botId: bot.id, pluginId })}>Run</Button>}
            </SettingRow>;
          })}
        </Section>;
      })}
  </div>;
}
