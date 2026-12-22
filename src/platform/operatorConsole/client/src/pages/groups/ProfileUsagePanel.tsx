import { Link } from 'react-router-dom';
import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Empty, RecordList, Space, LoadingIndicator, Tag, BodyText, ListRow, SearchField } from '#ui';
import { api, errorMessage } from '../../api/client';
import { CollectionPreview } from '../../components/CollectionPreview';

/**
 * Bot Profiles v2 (user 12-09): profiles are a shared library. This shows every crew and bot that uses one, and where:
 * the groups it is used in and how many people have it as a private-only profile (console overhaul 12-10, "Used in").
 */
type Bot = { bindingId: string; name: string; crewId: string; standing: 'employer' | 'worker' | 'solo'; privatePeople: number; routes?: Array<{ surface: string; inherited: boolean }>;
  chats: Array<{ chatId: string; displayName: string; direct: boolean; derived: boolean; acts: boolean }> };
export type ProfileUsage = { crewRules?: number; botProfileId: string; bots: Bot[] };

export function useProfileUsage(botProfileId: string): { usage: ProfileUsage | null; error: string | null } {
  const [usage, setUsage] = useState<ProfileUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setUsage(null); setError(null);
    api<{ result: ProfileUsage }>('/api/v1/operator-console/actions/profile.usage', { method: 'POST', bodyJson: { botProfileId } })
      .then(response => { if (live) setUsage(response.result); })
      .catch((failure: unknown) => { if (live) setError(errorMessage(failure)); });
    return () => { live = false; };
  }, [botProfileId]);
  return { usage, error };
}

export function ProfileUsagePanel(props: { botProfileId: string }): ReactElement {
  const { usage, error } = useProfileUsage(props.botProfileId);
  const [query, setQuery] = useState('');
  if (error) return <Alert tone="error" withIcon title={error} />;
  if (!usage) return <LoadingIndicator />;
  if (!usage.bots.length && !usage.crewRules) return <Empty compact description="No bot uses this profile yet." />;
  const needle = query.trim().toLocaleLowerCase();
  const crews = [...new Set(usage.bots.map(bot => bot.crewId))].map(crewId => {
    const members = usage.bots.filter(bot => bot.crewId === crewId);
    const employer = members.find(bot => bot.standing === 'employer');
    const title = members[0]!.standing === 'solo' ? `${members[0]!.name} (works alone)` : `${employer?.name ?? 'A'}'s crew`;
    const bots = members.map(bot => ({
      bot,
      chats: needle ? bot.chats.filter(chat => [chat.displayName, chat.chatId]
        .some(value => value.toLocaleLowerCase().includes(needle))) : bot.chats
    })).filter(({ chats }) => !needle || chats.length > 0);
    return { crewId, title, bots };
  }).filter(crew => crew.bots.length > 0);
  return <Space direction="vertical" size="middle" className="full-width">
    {!!usage.crewRules && <Alert tone="info" title={`Used in ${usage.crewRules} crew assignments, including future eligible members.`} />}
    {usage.bots.reduce((total, bot) => total + bot.chats.length, 0) > 8 || query ? <SearchField allowClear
      aria-label="Search chats using this profile" placeholder="Search chats by name or ID"
      value={query} onChange={event => setQuery(event.target.value)} /> : null}
    {!crews.length ? <Empty compact description="No matching chats" /> : null}
    {crews.map(({ crewId, title, bots }) => (
      <div key={crewId} className="profile-usage-crew">
        <BodyText strong>{title}</BodyText>
        {bots.map(({ bot, chats }) => <div key={bot.bindingId} className="profile-usage-bot">
          <Space wrap size={4}>
            <BodyText>{bot.name}</BodyText>
            {bot.routes?.map(route => <Tag key={route.surface}>{route.surface === 'self' ? 'Message yourself' : route.surface === 'bot' ? 'Bot-wide tasks' : 'Public PMs'}{route.inherited ? ' · inherited' : ''}</Tag>)}
            {bot.standing !== 'solo' ? <Tag {...(bot.standing === 'employer' ? { color: 'blue' } : {})}>{bot.standing === 'employer' ? 'Employer' : 'Worker'}</Tag> : null}
            <BodyText type="secondary">{bot.chats.length} {bot.chats.length === 1 ? 'group' : 'groups'}
              {bot.privatePeople ? ` · private-only for ${bot.privatePeople} ${bot.privatePeople === 1 ? 'person' : 'people'}` : ''}</BodyText>
          </Space>
          <CollectionPreview key={needle} rows={chats} label={`chats for ${bot.name}`} previewSize={4}>
            {rows => <RecordList size="small" records={rows} getRowKey="chatId" renderRow={chat => <ListRow>
              <Space wrap><Link to={'/units?' + new URLSearchParams({ runtimeBindingId: bot.bindingId, as: bot.bindingId, chatId: chat.chatId, panel: 'settings', info: 'bots' })}>{chat.displayName}</Link>
                {chat.derived && !chat.direct ? <Tag color="purple">Follows the community</Tag> : null}
                {!chat.acts ? <Tag>Not acting</Tag> : null}
              </Space>
            </ListRow>} />}
          </CollectionPreview>
        </div>)}
      </div>
    ))}
  </Space>;
}
