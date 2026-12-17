import { useFeedback, Alert, Button, Empty, List, Popconfirm, Space, Switch, Tag, BodyText, ListRow } from "#ui";
import { ConversationRule } from '../runtime/CrewRuleEditor';
import { ProfilePicker } from '../../components/ProfilePicker';
import { useCallback, useEffect, useState, type ReactElement } from 'react';

import { Trash2 } from "#ui/icons";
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
type Overview = { chatId: string; identityId: string | null; crewId: string | null; bots: Bot[] };

const ACTION = (id: string) => `/api/v1/operator-console/actions/${id}`;
async function run<T>(id: string, body: Record<string, unknown>): Promise<T> {
  return (await api<{ result: T }>(ACTION(id), { method: 'POST', bodyJson: body })).result;
}
const SOURCE: Record<Context['source'], string> = { GROUP: 'From a group', COMMUNITY: 'From a community', PRIVATE: 'Private only' };

export function CrewPersonProfiles(props: {
  chatId: string;
  runtimeBindingId: string;
  profiles: Array<{ value: string; label: string; kind?: string }>;
}): ReactElement | null {
  const { message } = useFeedback();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [adding, setAdding] = useState<Record<string, string | undefined>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setOverview(await run<Overview>('person.crew.overview', { bindingId: props.runtimeBindingId, chatId: props.chatId })); }
    catch (failure) { void message.error(errorMessage(failure)); }
  }, [message, props.chatId, props.runtimeBindingId]);
  useEffect(() => { void load(); }, [load]);
  if (!overview) return null;
  if (!overview.identityId) return <Empty compact description="This chat is not with a known person yet." />;

  const change = async (bot: Bot, body: Record<string, unknown>, done: string) => {
    setBusy(`${bot.bindingId}:${String(body.kind)}`);
    try { await run('person.crew.profiles', { bindingId: bot.bindingId, chatId: props.chatId, change: body }); void message.success(done); await load(); }
    catch (failure) { void message.error(errorMessage(failure)); }
    finally { setBusy(null); }
  };
  const library = props.profiles.filter(profile => profile.kind !== 'GLOBAL');

  return <Space direction="vertical" size="middle" className="full-width crew-person-profiles">
    {overview.crewId && <ConversationRule crewId={overview.crewId} surface="person" targetId={overview.identityId} onChange={() => { void load(); }} />}

    {overview.bots.map(bot => {
      const added = new Set(bot.privateProfiles.map(profile => profile.id));
      const options = library.filter(profile => !added.has(profile.value));
      return <div key={bot.bindingId} className="crew-person-bot">
        <Space wrap align="center" className="full-width" style={{ justifyContent: 'space-between' }}>
          <Space wrap><BodyText strong>{bot.name}</BodyText></Space>
          <Space>
            <Switch size="small" checked={!bot.standsAside} loading={busy === `${bot.bindingId}:stand-aside` || busy === `${bot.bindingId}:resume`}
              aria-label={`${bot.name} acts in this private chat`}
              onChange={on => void change(bot, { kind: on ? 'resume' : 'stand-aside' }, on ? `${bot.name} acts here again.` : `${bot.name} no longer acts here.`)} />
            <BodyText>Acts here</BodyText>
          </Space>
        </Space>
        {bot.standsAside ? <BodyText type="secondary">{bot.name} does nothing in this private chat, whatever the person's groups.</BodyText>
          : <List size="small" dataSource={bot.contexts} locale={{ emptyText: 'No profile with this person: today\'s behaviour.' }}
            renderItem={context => <ListRow actions={context.source === 'PRIVATE' ? [
              <Popconfirm key="remove" title="Take this private-only profile away?" okText="Remove" okButtonProps={{ destructive: true }}
                onConfirm={() => void change(bot, { kind: 'remove', botProfileId: context.botProfileId }, 'Private-only profile removed.')}>
                <Button size="small" destructive icon={<Trash2 size={14} />} aria-label="Remove" />
              </Popconfirm>] : []}>
              <Space wrap><Tag>{SOURCE[context.source]}</Tag>{context.label}
                {context.source === 'PRIVATE' && <Tag>{bot.privateProfiles.find(p => p.id === context.botProfileId)?.origin === 'CREW'
                  ? 'Inherited from crew' : 'Individual override'}</Tag>}</Space>
            </ListRow>} />}

        {!bot.standsAside && bot.overlaps?.length ? <div className="crew-overlaps">
          <Space wrap className="full-width" style={{ justifyContent: 'space-between' }}>
            <BodyText strong>When profiles overlap</BodyText>
            {bot.overlaps.some(overlap => overlap.choice) ? <Button size="small" busy={busy === `${bot.bindingId}:forget-choices`}
              onClick={() => void change(bot, { kind: 'forget-choices' }, `${bot.name} will ask again.`)}>Forget the answers</Button> : null}
          </Space>
          <List size="small" dataSource={bot.overlaps} renderItem={overlap => <ListRow>
            <Space direction="vertical" size={0}>
              <BodyText strong>{pluginName(overlap.pluginId)}</BodyText>
              <div className="crew-tags">{overlap.contexts.map(label => <Tag key={label} {...(overlap.choice?.label === label ? { color: 'green' } : {})}>{label}</Tag>)}</div>
              <BodyText type="secondary">{overlap.choice
                ? `Uses ${overlap.choice.label}: the person picked it, kept until ${new Date(overlap.choice.expiresAt).toLocaleTimeString(undefined, { timeStyle: 'short' })} unless used again`
                : 'The plugin decides when it already knows (a reply to its message, a conversation in progress); otherwise the bot asks once.'}</BodyText>
            </Space>
          </ListRow>} />
        </div> : null}
        {!bot.standsAside ? <Space wrap>
          <ProfilePicker aria-label={`Add a private-only profile for ${bot.name}`} size="small" className="crew-select" placeholder="Add a private-only profile" options={options}
            {...(adding[bot.bindingId] ? { value: adding[bot.bindingId]! } : {})} onChange={(value: string) => setAdding(current => ({ ...current, [bot.bindingId]: value }))} />
          <Button size="small" disabled={!adding[bot.bindingId]} busy={busy === `${bot.bindingId}:add`}
            onClick={() => void change(bot, { kind: 'add', botProfileId: adding[bot.bindingId] }, 'Private-only profile added.')
              .then(() => setAdding(current => ({ ...current, [bot.bindingId]: undefined })))}>Add</Button>
        </Space> : null}
      </div>;
    })}
    <BodyText type="secondary">When more than one of these could answer the same thing, the bot asks the person once which one they mean and remembers it for 30 minutes.</BodyText>
  </Space>;
}
