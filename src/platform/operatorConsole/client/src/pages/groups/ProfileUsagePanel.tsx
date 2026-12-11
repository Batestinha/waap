import { Link } from 'react-router-dom';
import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Empty, List, Space, Spin, Tag, Typography } from 'antd';
import { api, errorMessage } from '../../api/client';

/**
 * Bot Profiles v2 (user 12-09): profiles are a shared library. This shows every crew and bot that uses one, and where:
 * the groups it is used in and how many people have it as a private-only profile (console overhaul 12-10, "Used in").
 */
type Bot = { bindingId: string; name: string; crewId: string; standing: 'employer' | 'worker' | 'solo'; privatePeople: number;
  chats: Array<{ chatId: string; displayName: string; direct: boolean; derived: boolean; acts: boolean }> };
export type ProfileUsage = { botProfileId: string; bots: Bot[] };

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
  if (error) return <Alert type="error" showIcon message={error} />;
  if (!usage) return <Spin />;
  if (!usage.bots.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No bot uses this profile yet." />;
  const crews = [...new Set(usage.bots.map(bot => bot.crewId))].map(crewId => usage.bots.filter(bot => bot.crewId === crewId));
  return <Space direction="vertical" size="middle" className="full-width">
    {crews.map(bots => {
      const employer = bots.find(bot => bot.standing === 'employer');
      const title = bots[0]!.standing === 'solo' ? `${bots[0]!.name} (works alone)` : `${employer?.name ?? 'A'}'s crew`;
      return <div key={bots[0]!.crewId} className="profile-usage-crew">
        <Typography.Text strong>{title}</Typography.Text>
        {bots.map(bot => <div key={bot.bindingId} className="profile-usage-bot">
          <Space wrap size={4}>
            <Typography.Text>{bot.name}</Typography.Text>
            {bot.standing !== 'solo' ? <Tag {...(bot.standing === 'employer' ? { color: 'blue' } : {})}>{bot.standing === 'employer' ? 'Employer' : 'Worker'}</Tag> : null}
            <Typography.Text type="secondary">{bot.chats.length} {bot.chats.length === 1 ? 'group' : 'groups'}
              {bot.privatePeople ? ` · private-only for ${bot.privatePeople} ${bot.privatePeople === 1 ? 'person' : 'people'}` : ''}</Typography.Text>
          </Space>
          <List size="small" dataSource={bot.chats} renderItem={chat => <List.Item>
            <Space wrap><Link to={'/chats?' + new URLSearchParams({ runtimeBindingId: bot.bindingId, as: bot.bindingId, chatId: chat.chatId, panel: 'settings', info: 'bots' })}>{chat.displayName}</Link>
              {chat.derived && !chat.direct ? <Tag color="purple">Follows the community</Tag> : null}
              {!chat.acts ? <Tag>Not acting</Tag> : null}
            </Space>
          </List.Item>} />
        </div>)}
      </div>;
    })}
  </Space>;
}
