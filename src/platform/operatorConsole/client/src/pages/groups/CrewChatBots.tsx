import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Alert, App, Select, Space, Switch, Tag, Typography } from 'antd';
import { api, errorMessage } from '../../api/client';
import { pluginName } from '../crew/crewModel';

/**
 * Bot Profiles v2 (user 12-09): a group is managed per crew. Every bot of the selected bot's crew, the profile it uses
 * in this group (its own choice; the crew's starting default is only where it started), and whether it acts here.
 */
type Bot = { bindingId: string; name: string; standing: 'employer' | 'worker' | 'solo'; enrollmentStatus: string | null; standsAside: boolean;
  profile: { id: string; name: string; direct: boolean; derived: boolean } | null; acts: boolean; enabledPluginIds: string[] };
type Overview = { chatId: string; profilesV2: boolean; crewId: string | null; unit: { id: string; kind: string; name: string; origin: string } | null;
  distribution: 'crewOrder' | 'synergetic'; chatDistribution: 'crewOrder' | 'synergetic' | null; bots: Bot[]; sharedPluginIds: string[] };

const ACTION = (id: string) => `/api/v1/operator-console/actions/${id}`;
async function run<T>(id: string, body: Record<string, unknown>): Promise<T> {
  return (await api<{ result: T }>(ACTION(id), { method: 'POST', bodyJson: body })).result;
}
const STANDING: Record<Bot['standing'], string> = { employer: 'Employer', worker: 'Worker', solo: 'Bot' };

export function CrewChatBots(props: {
  chatId: string;
  displayName: string;
  runtimeBindingId: string;
  profiles: Array<{ value: string; label: string }>;
  onChanged: () => void;
}): ReactElement | null {
  const { message } = App.useApp();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setOverview(await run<Overview>('chat.crew.overview', { bindingId: props.runtimeBindingId, chatId: props.chatId })); }
    catch (failure) { void message.error(errorMessage(failure)); }
  }, [message, props.chatId, props.runtimeBindingId]);
  useEffect(() => { void load(); }, [load]);
  if (!overview || overview.bots.length < 2 && !overview.profilesV2) return null;

  const act = async (key: string, work: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try { await work(); void message.success(done); await load(); props.onChanged(); }
    catch (failure) { void message.error(errorMessage(failure)); }
    finally { setBusy(null); }
  };
  /** One profile per bot and group: attach the new one, then take the old direct choice away. */
  const choose = (bot: Bot, profileId: string) => act(`profile:${bot.bindingId}`, async () => {
    const chat = encodeURIComponent(props.chatId);
    await api(`/api/v1/groups/${chat}/scopes/${encodeURIComponent(profileId)}`, { method: 'POST',
      bodyJson: { runtimeBindingId: bot.bindingId, displayName: props.displayName || props.chatId } });
    if (bot.profile?.direct && bot.profile.id !== profileId) {
      await api(`/api/v1/groups/${chat}/scopes/${encodeURIComponent(bot.profile.id)}?${new URLSearchParams({ runtimeBindingId: bot.bindingId })}`, { method: 'DELETE' });
    }
  }, `${bot.name} uses the new profile here.`);
  const follow = (bot: Bot) => act(`profile:${bot.bindingId}`, () => api(
    `/api/v1/groups/${encodeURIComponent(props.chatId)}/scopes/${encodeURIComponent(bot.profile!.id)}?${new URLSearchParams({ runtimeBindingId: bot.bindingId })}`,
    { method: 'DELETE' }), `${bot.name} follows the community here.`);
  const standAside = (bot: Bot, standsAside: boolean) => act(`aside:${bot.bindingId}`,
    () => run('chat.crew.stand-aside', { bindingId: bot.bindingId, chatId: props.chatId, standsAside }),
    standsAside ? `${bot.name} no longer acts here.` : `${bot.name} acts here again.`);

  return <Space direction="vertical" size="small" className="full-width crew-chat-bots">
    <Typography.Text strong>{overview.crewId ? 'Crew bots in this group' : 'This bot in this group'}</Typography.Text>
    {!overview.profilesV2 ? <Typography.Text type="secondary">Bot Profiles is off: this shows what each bot will use once it is switched on (Bot crews page).</Typography.Text> : null}
    {overview.unit ? <Typography.Text type="secondary">
      {overview.unit.kind === 'COMMUNITY'
        ? `Part of the community ${overview.unit.name}${overview.unit.origin === 'ROOT' ? ' (its main group)' : ''}: its data, members and roles are the community's.`
        : `A group of its own: its data, members and roles are this group's.`}
    </Typography.Text> : null}
    <div className="crew-chat-bot-list">
      {overview.bots.map(bot => <div key={bot.bindingId} className="crew-chat-bot">
        <div className="crew-chat-bot-head">
          <Space wrap size={4}><Typography.Text strong>{bot.name}</Typography.Text><Tag {...(bot.standing === 'employer' ? { color: 'blue' } : {})}>{STANDING[bot.standing]}</Tag></Space>
          {bot.enrollmentStatus === null ? null : <Space size={6}>
            <Switch size="small" checked={!bot.standsAside} loading={busy === `aside:${bot.bindingId}`} aria-label={`${bot.name} acts here`}
              onChange={on => void standAside(bot, !on)} />
            <Typography.Text>Acts here</Typography.Text>
          </Space>}
        </div>
        {bot.enrollmentStatus === null ? <Typography.Text type="secondary">Not in this group</Typography.Text>
          : bot.standsAside ? <Typography.Text type="secondary">{bot.name} does nothing in this group.</Typography.Text>
          : <>
            <Select size="small" className="full-width" showSearch optionFilterProp="label" placeholder="Choose a profile" options={props.profiles}
              {...(bot.profile ? { value: bot.profile.id } : {})} loading={busy === `profile:${bot.bindingId}`} aria-label={`Profile ${bot.name} uses here`}
              onChange={(value: string) => void choose(bot, value)} />
            <Space wrap size={4}>
              {bot.profile?.derived && !bot.profile.direct ? <Tag color="purple">Follows the community</Tag> : null}
              {bot.profile?.derived && bot.profile.direct ? <Typography.Link onClick={() => void follow(bot)}>Follow the community instead</Typography.Link> : null}
              {bot.enrollmentStatus !== 'ENROLLED' ? <Typography.Text type="secondary">Not managed yet</Typography.Text>
                : !bot.profile ? <Typography.Text type="secondary">No profile: no plugins run here</Typography.Text> : null}
            </Space>
          </>}
      </div>)}
    </div>
    {overview.crewId && overview.bots.filter(bot => bot.acts).length > 1 ? <div className="crew-chat-answers-choice">
      <Typography.Text strong>Who answers here</Typography.Text>
      <Select<string> size="small" className="full-width" value={overview.chatDistribution ?? 'crew'} loading={busy === 'distribution'} aria-label="Who answers here"
        options={[{ value: 'crew', label: `As the crew: ${overview.distribution === 'synergetic' ? 'synergetic' : 'crew order'}` },
          { value: 'crewOrder', label: 'Crew order: the employer first' }, { value: 'synergetic', label: 'Synergetic: whoever can answer soonest' }]}
        onChange={value => void act('distribution', () => run('crew.distribution.set', { crewId: overview.crewId, chatId: props.chatId, mode: value === 'crew' ? null : value }),
          value === 'crew' ? 'This group follows the crew\'s setting.' : 'Set for this group.')} />
    </div> : null}
    {overview.sharedPluginIds.length ? <Alert type="info" showIcon
      message={`${overview.sharedPluginIds.length} ${overview.sharedPluginIds.length === 1 ? 'plugin runs' : 'plugins run'} in more than one crew bot here`}
      description={`${overview.sharedPluginIds.map(pluginName).join(', ')}: each piece of work is done once, by ${(overview.chatDistribution ?? overview.distribution) === 'synergetic'
        ? 'the bot that can do it soonest' : 'the first bot in crew order that can'}.`} /> : null}
  </Space>;
}
