import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Alert, App, Button, Empty, List, Popconfirm, Select, Space, Switch, Tag, Typography } from 'antd';
import { Trash2 } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { pluginName } from '../crew/crewModel';

/**
 * Bot Profiles v2 (user 12-09): a person holds any number of profiles with each bot: one from each group they are in,
 * every profile of each community they belong to, and private-only ones. When several could answer the same thing, the
 * bot asks the person once which one they mean and remembers it.
 */
type Context = { key: string; source: 'GROUP' | 'COMMUNITY' | 'PRIVATE'; unitId: string; botProfileId: string; label: string };
type Bot = { bindingId: string; name: string; standing: 'employer' | 'worker' | 'solo'; standsAside: boolean;
  privateProfiles: Array<{ id: string; name: string; origin: string }>; contexts: Context[];
  overlaps?: Array<{ pluginId: string; contexts: string[]; choice: { label: string; expiresAt: string } | null }> };
type Overview = { chatId: string; identityId: string | null; profilesV2: boolean; crewId: string | null; bots: Bot[] };

const ACTION = (id: string) => `/api/v1/operator-console/actions/${id}`;
async function run<T>(id: string, body: Record<string, unknown>): Promise<T> {
  return (await api<{ result: T }>(ACTION(id), { method: 'POST', bodyJson: body })).result;
}
const SOURCE: Record<Context['source'], string> = { GROUP: 'From a group', COMMUNITY: 'From a community', PRIVATE: 'Private only' };
const STANDING: Record<Bot['standing'], string> = { employer: 'Employer', worker: 'Worker', solo: 'Bot' };

export function CrewPersonProfiles(props: {
  chatId: string;
  runtimeBindingId: string;
  profiles: Array<{ value: string; label: string; kind?: string }>;
}): ReactElement | null {
  const { message } = App.useApp();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [adding, setAdding] = useState<Record<string, string | undefined>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setOverview(await run<Overview>('person.crew.overview', { bindingId: props.runtimeBindingId, chatId: props.chatId })); }
    catch (failure) { void message.error(errorMessage(failure)); }
  }, [message, props.chatId, props.runtimeBindingId]);
  useEffect(() => { void load(); }, [load]);
  if (!overview) return null;
  if (!overview.identityId) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="This chat is not with a known person yet." />;

  const change = async (bot: Bot, body: Record<string, unknown>, done: string) => {
    setBusy(`${bot.bindingId}:${String(body.kind)}`);
    try { await run('person.crew.profiles', { bindingId: bot.bindingId, chatId: props.chatId, change: body }); void message.success(done); await load(); }
    catch (failure) { void message.error(errorMessage(failure)); }
    finally { setBusy(null); }
  };
  const library = props.profiles.filter(profile => profile.kind !== 'GLOBAL');

  return <Space direction="vertical" size="middle" className="full-width crew-person-profiles">
    {!overview.profilesV2 ? <Alert type="info" showIcon message="Bot Profiles is off"
      description="Private chats keep today's behaviour until it is switched on (Bot crews page). Private-only profiles set here take effect then." /> : null}
    {overview.bots.map(bot => {
      const added = new Set(bot.privateProfiles.map(profile => profile.id));
      const options = library.filter(profile => !added.has(profile.value));
      return <div key={bot.bindingId} className="crew-person-bot">
        <Space wrap align="center" className="full-width" style={{ justifyContent: 'space-between' }}>
          <Space wrap><Typography.Text strong>{bot.name}</Typography.Text><Tag {...(bot.standing === 'employer' ? { color: 'blue' } : {})}>{STANDING[bot.standing]}</Tag></Space>
          <Space>
            <Switch size="small" checked={!bot.standsAside} loading={busy === `${bot.bindingId}:stand-aside` || busy === `${bot.bindingId}:resume`}
              aria-label={`${bot.name} acts in this private chat`}
              onChange={on => void change(bot, { kind: on ? 'resume' : 'stand-aside' }, on ? `${bot.name} acts here again.` : `${bot.name} no longer acts here.`)} />
            <Typography.Text>Acts here</Typography.Text>
          </Space>
        </Space>
        {bot.standsAside ? <Typography.Text type="secondary">{bot.name} does nothing in this private chat, whatever the person's groups.</Typography.Text>
          : <List size="small" dataSource={bot.contexts} locale={{ emptyText: overview.profilesV2 ? 'No profile with this person: today\'s behaviour.' : 'Shown once Bot Profiles is on.' }}
            renderItem={context => <List.Item actions={context.source === 'PRIVATE' ? [
              <Popconfirm key="remove" title="Take this private-only profile away?" okText="Remove" okButtonProps={{ danger: true }}
                onConfirm={() => void change(bot, { kind: 'remove', botProfileId: context.botProfileId }, 'Private-only profile removed.')}>
                <Button size="small" danger icon={<Trash2 size={14} />} aria-label="Remove" />
              </Popconfirm>] : []}>
              <Space wrap><Tag>{SOURCE[context.source]}</Tag>{context.label}</Space>
            </List.Item>} />}
        {!overview.profilesV2 && bot.privateProfiles.length ? <div className="crew-tags">
          {bot.privateProfiles.map(profile => <Tag key={profile.id} closable onClose={event => { event.preventDefault();
            void change(bot, { kind: 'remove', botProfileId: profile.id }, 'Private-only profile removed.'); }}>{profile.name}</Tag>)}
        </div> : null}
        {!bot.standsAside && bot.overlaps?.length ? <div className="crew-overlaps">
          <Space wrap className="full-width" style={{ justifyContent: 'space-between' }}>
            <Typography.Text strong>When profiles overlap</Typography.Text>
            {bot.overlaps.some(overlap => overlap.choice) ? <Button size="small" loading={busy === `${bot.bindingId}:forget-choices`}
              onClick={() => void change(bot, { kind: 'forget-choices' }, `${bot.name} will ask again.`)}>Forget the answers</Button> : null}
          </Space>
          <List size="small" dataSource={bot.overlaps} renderItem={overlap => <List.Item>
            <Space direction="vertical" size={0}>
              <Typography.Text strong>{pluginName(overlap.pluginId)}</Typography.Text>
              <div className="crew-tags">{overlap.contexts.map(label => <Tag key={label} {...(overlap.choice?.label === label ? { color: 'green' } : {})}>{label}</Tag>)}</div>
              <Typography.Text type="secondary">{overlap.choice
                ? `Uses ${overlap.choice.label}: the person picked it, kept until ${new Date(overlap.choice.expiresAt).toLocaleTimeString(undefined, { timeStyle: 'short' })} unless used again`
                : 'The plugin decides when it already knows (a reply to its message, a conversation in progress); otherwise the bot asks once.'}</Typography.Text>
            </Space>
          </List.Item>} />
        </div> : null}
        {!bot.standsAside ? <Space wrap>
          <Select size="small" className="crew-select" showSearch optionFilterProp="label" placeholder="Add a private-only profile" options={options}
            {...(adding[bot.bindingId] ? { value: adding[bot.bindingId]! } : {})} onChange={(value: string) => setAdding(current => ({ ...current, [bot.bindingId]: value }))} />
          <Button size="small" disabled={!adding[bot.bindingId]} loading={busy === `${bot.bindingId}:add`}
            onClick={() => void change(bot, { kind: 'add', botProfileId: adding[bot.bindingId] }, 'Private-only profile added.')
              .then(() => setAdding(current => ({ ...current, [bot.bindingId]: undefined })))}>Add</Button>
        </Space> : null}
      </div>;
    })}
    <Typography.Text type="secondary">When more than one of these could answer the same thing, the bot asks the person once which one they mean and remembers it for 30 minutes.</Typography.Text>
  </Space>;
}
