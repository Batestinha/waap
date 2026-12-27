import { accountPictureLimit } from '../../components/encodeProfilePicture';
import { PicturePicker } from '../../components/PicturePicker';
import { useState } from 'react';
import { Alert, Button, Input, ConfirmAction, ComboBox, Space, Switch } from '#ui';
import { Link } from 'react-router-dom';
import { Play, Square } from '../../components/ActionSymbols';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { Section, SettingRow } from '../../components/modern';
import { option, postBot, surfaceNames, type Account, type Directory } from './botLibrary';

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
    {error && <Alert tone="error" title={error} />}
    {notice && <span role="status">{notice}</span>}
    <Section title={bot.name} description={availability(account)}>
      <Space wrap>
        <Link to={withQueryParams(accountPath, { account: bot.whatsAppAccountId, runtimeBindingId: account?.bindingId, tab: 'overview' })}>Accounts &amp; Devices</Link>
        {account?.envFile && <ConfirmAction confirm={{ onPress: lifecycle }} title={(account.running ? 'Stop ' : 'Start ') + bot.name + '?'}>
          <Button disabled={busy} icon={account.running ? <Square size={15} /> : <Play size={15} />}>{account.running ? 'Stop' : 'Start'}</Button>
        </ConfirmAction>}
      </Space>
        {bot.syncStatus === 'pending' && <Alert tone="info" title="WhatsApp profile update pending" />}
        {bot.syncStatus === 'failed' && <Alert tone="warning" title="WhatsApp profile update failed"
          action={<Button disabled={busy} onClick={() => void change(edit)}>Retry</Button>} />}
        <SettingRow label="Name" help="This name is applied to the linked WhatsApp account."><Input key={bot.id + bot.name} aria-label="Name" defaultValue={bot.name} maxLength={100}
          onBlur={event => { if (event.target.value.trim() !== bot.name) void change({ ...edit, name: event.target.value }); }} /></SettingRow>
        <SettingRow label="Picture" help="Choose a JPEG, PNG or WebP. WAAP automatically sizes it for WhatsApp.">
          {bot.avatar && <><img src={bot.avatar} width={48} height={48} alt={bot.name} />
            <Button disabled={busy} onClick={() => change({ ...edit, avatar: null })}>Remove picture</Button></>}
          <PicturePicker key={bot.id} disabled={busy} maxBase64={accountPictureLimit}
            onApply={({ url }) => void change({ ...edit, avatar: url })} />
        </SettingRow>
        <SettingRow label={account?.name ?? 'Account unavailable'} help="Stop both senders and transfer any managed communities first. The bot’s name and picture will carry over when the new account connects.">
          <ComboBox aria-label="Replacement account" placeholder="Choose a linked account" className="full-width" searchable searchField="label"
            value={replacement || undefined} onChange={setReplacement} disabled={busy}
            options={data.accounts.filter(a => a.ready && !data.bots.some(b => b.whatsAppAccountId === a.id)).map(option)} />
          {target && <ConfirmAction confirm={{ onPress: () => change({ action: 'account', botId: bot.id, revision: bot.revision, accountId: target.id, confirm: true }) }} title={'Use ' + target.name + ' for ' + bot.name + '?'}
            detail="The previous account will be retired. Restore it in Accounts & Devices to use it again. Unit responsibility stays with the bot.">
            <Button disabled={busy}>Replace account</Button>
          </ConfirmAction>}
        </SettingRow>
    </Section>
      {Object.entries(surfaceNames).map(([surface, label]) => {
        const route = bot.routes.find(r => r.surface === surface);
        const use = data.profiles.find(p => p.id === route?.profileId);
        const assign = (profileId: string | null, ordinarySelfPlugins: string[] = []) =>
          change({ action: 'selfChat', botId: bot.id, profileId, ordinarySelfPlugins });
        return <Section key={surface} title={label}>
          {surface === 'self' && <SettingRow label="Enable self-chat for this bot unit">
            <Switch checked={!!route} disabled={busy || !bot.routes.some(r => r.surface === 'bot')}
              onChange={value => assign(value ? bot.routes.find(r => r.surface === 'bot')!.profileId : null)} />
          </SettingRow>}
          {use && <Link to={withQueryParams(profilesPath, { profileId: use.id })}>Open bot unit · {use.name}</Link>}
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
